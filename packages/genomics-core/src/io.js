import { Inflate } from 'fflate';

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 256 * 1024;
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

const BGZF_MAX_BLOCK_BYTES = 65536;
const MAX_GZIP_HEADER_BYTES = 65536;
const MAX_DEFLATE_SLICE_BYTES = 8192;
const TRUNCATE_SENTINEL = Symbol('genomics_truncate_limit');

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function crc32Update(crc, bytes) {
  let c = crc >>> 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

function crc32Bytes(bytes) {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

function readUint16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32LE(bytes, offset) {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)
  ) >>> 0;
}

function concatBytes(a, b) {
  if (!a || a.byteLength === 0) return b;
  if (!b || b.byteLength === 0) return a;
  const merged = new Uint8Array(a.byteLength + b.byteLength);
  merged.set(a, 0);
  merged.set(b, a.byteLength);
  return merged;
}

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function assertPositiveSafeInteger(name, value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer, received ${value}`);
  }
}

function formatByteLimit(bytes) {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB`;
  }
  return `${bytes} bytes`;
}

export function makeBudgetExceededError(maxDecompressedBytes) {
  return new GenomicsLimitError(
    `File is larger than ${formatByteLimit(maxDecompressedBytes)} unpacked; filter or subset the input before loading.`,
  );
}

export class GenomicsLimitError extends Error {
  constructor(message, code = 'LIMIT_EXCEEDED') {
    super(message);
    this.name = 'GenomicsLimitError';
    this.code = code;
  }
}

export class GenomicsFormatError extends Error {
  constructor(message, code = 'INVALID_FORMAT') {
    super(message);
    this.name = 'GenomicsFormatError';
    this.code = code;
  }
}

/** True when bytes start with the RFC 1952 gzip magic header (0x1f 0x8b). */
export function isGzipBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** True when bytes start with an HTSlib BGZF block (gzip + FEXTRA with subfield BC). */
export function isBgzfHeader(bytes) {
  const header = parseGzipHeader(bytes, false);
  return Boolean(header && header.isBgzf);
}

/**
 * Parse an RFC 1952 gzip header at offset 0 of `bytes`.
 * Returns `null` when more bytes are required (unless `isFinal` is true, in which case throws).
 */
function parseGzipHeader(bytes, isFinal) {
  if (bytes.byteLength < 10) {
    if (isFinal) throw new GenomicsFormatError('Truncated gzip header', 'TRUNCATED_GZIP');
    return null;
  }
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new GenomicsFormatError('Invalid gzip magic bytes', 'INVALID_GZIP');
  }
  if (bytes[2] !== 8) {
    throw new GenomicsFormatError(`Unsupported gzip compression method (${bytes[2]})`, 'INVALID_GZIP');
  }
  const flg = bytes[3];
  if ((flg & 0xe0) !== 0) {
    throw new GenomicsFormatError('Invalid gzip reserved header flags', 'INVALID_GZIP');
  }

  let pos = 10;
  let isBgzf = false;
  let bsize = -1;

  if (flg & 0x04) {
    if (pos + 2 > bytes.byteLength) {
      if (isFinal) throw new GenomicsFormatError('Truncated gzip FEXTRA length', 'TRUNCATED_GZIP');
      return null;
    }
    const xlen = readUint16LE(bytes, pos);
    pos += 2;
    const extraEnd = pos + xlen;
    if (extraEnd > bytes.byteLength) {
      if (isFinal) throw new GenomicsFormatError('Truncated gzip FEXTRA data', 'TRUNCATED_GZIP');
      return null;
    }
    let p = pos;
    while (p + 4 <= extraEnd) {
      const si1 = bytes[p];
      const si2 = bytes[p + 1];
      const slen = readUint16LE(bytes, p + 2);
      if (p + 4 + slen > extraEnd) {
        throw new GenomicsFormatError('Truncated gzip FEXTRA subfield', 'INVALID_GZIP');
      }
      if (si1 === 66 && si2 === 67 && slen === 2) {
        isBgzf = true;
        bsize = readUint16LE(bytes, p + 4);
      }
      p += 4 + slen;
    }
    pos = extraEnd;
  }

  if (flg & 0x08) {
    let nul = -1;
    const scanEnd = Math.min(bytes.byteLength, MAX_GZIP_HEADER_BYTES);
    for (let i = pos; i < scanEnd; i++) {
      if (bytes[i] === 0) {
        nul = i;
        break;
      }
    }
    if (nul === -1) {
      if (bytes.byteLength >= MAX_GZIP_HEADER_BYTES) {
        throw new GenomicsFormatError(`Gzip header FNAME exceeds ${MAX_GZIP_HEADER_BYTES} byte limit`, 'INVALID_GZIP');
      }
      if (isFinal) throw new GenomicsFormatError('Unterminated gzip FNAME field', 'TRUNCATED_GZIP');
      return null;
    }
    pos = nul + 1;
  }

  if (flg & 0x10) {
    let nul = -1;
    const scanEnd = Math.min(bytes.byteLength, MAX_GZIP_HEADER_BYTES);
    for (let i = pos; i < scanEnd; i++) {
      if (bytes[i] === 0) {
        nul = i;
        break;
      }
    }
    if (nul === -1) {
      if (bytes.byteLength >= MAX_GZIP_HEADER_BYTES) {
        throw new GenomicsFormatError(`Gzip header FCOMMENT exceeds ${MAX_GZIP_HEADER_BYTES} byte limit`, 'INVALID_GZIP');
      }
      if (isFinal) throw new GenomicsFormatError('Unterminated gzip FCOMMENT field', 'TRUNCATED_GZIP');
      return null;
    }
    pos = nul + 1;
  }

  if (flg & 0x02) {
    if (pos + 2 > bytes.byteLength) {
      if (isFinal) throw new GenomicsFormatError('Truncated gzip FHCRC field', 'TRUNCATED_GZIP');
      return null;
    }
    const expectedCrc16 = readUint16LE(bytes, pos);
    const actualCrc16 = crc32Bytes(bytes.subarray(0, pos)) & 0xffff;
    if (expectedCrc16 !== actualCrc16) {
      throw new GenomicsFormatError('Gzip header CRC16 mismatch', 'INVALID_GZIP');
    }
    pos += 2;
  }

  if (isBgzf) {
    const blockLen = bsize + 1;
    if (blockLen < pos + 8 || blockLen > BGZF_MAX_BLOCK_BYTES) {
      throw new GenomicsFormatError(`Invalid BGZF BSIZE (${bsize})`, 'INVALID_BGZF');
    }
  }

  return { headerLen: pos, isBgzf, bsize };
}

/** Inflate one validated BGZF block with strict output byte, CRC32, and 64 KiB ISIZE checks. */
function decodeBgzfBlock(blockBytes, headerLen, remainingBudget, onInflated = null, totalBudget = remainingBudget) {
  const blockLen = blockBytes.byteLength;
  const expectedCrc = readUint32LE(blockBytes, blockLen - 8);
  const expectedIsize = readUint32LE(blockBytes, blockLen - 4);
  if (expectedIsize > BGZF_MAX_BLOCK_BYTES) {
    throw new GenomicsFormatError(
      `BGZF block ISIZE (${expectedIsize}) exceeds 65536 byte specification limit`,
      'INVALID_BGZF',
    );
  }
  if (expectedIsize > remainingBudget) {
    throw makeBudgetExceededError(totalBudget);
  }
  const deflateLimit = Math.min(BGZF_MAX_BLOCK_BYTES, remainingBudget);
  const deflated = blockBytes.subarray(headerLen, blockLen - 8);
  const pieces = [];
  let produced = 0;
  let crc = 0xffffffff;
  let limitErr = null;
  const inf = new Inflate((chunk) => {
    if (!chunk?.byteLength) return;
    produced += chunk.byteLength;
    onInflated?.(chunk.byteLength);
    if (produced > deflateLimit) {
      limitErr = produced > BGZF_MAX_BLOCK_BYTES
        ? new GenomicsFormatError(`BGZF block expanded past 65536 bytes (${produced})`, 'INVALID_BGZF')
        : makeBudgetExceededError(totalBudget);
      throw limitErr;
    }
    crc = crc32Update(crc, chunk);
    pieces.push(chunk.slice());
  });
  let finishedAtEnd = -1;
  try {
    for (let off = 0; off < deflated.byteLength; off += MAX_DEFLATE_SLICE_BYTES) {
      const end = Math.min(deflated.byteLength, off + MAX_DEFLATE_SLICE_BYTES);
      inf.push(deflated.subarray(off, end), end === deflated.byteLength);
      if (inf.s?.f && !inf.s?.l) {
        finishedAtEnd = end;
        break;
      }
    }
    if (deflated.byteLength === 0) {
      inf.push(new Uint8Array(0), true);
      finishedAtEnd = 0;
    }
  } catch (error) {
    if (limitErr) throw limitErr;
    if (error instanceof GenomicsLimitError || error instanceof GenomicsFormatError) throw error;
    throw new GenomicsFormatError(`Invalid BGZF deflate block: ${error.message}`, 'INVALID_BGZF');
  }
  if (!inf.s?.f || finishedAtEnd === -1) {
    throw new GenomicsFormatError('Truncated BGZF deflate block', 'TRUNCATED_BGZF');
  }
  const consumedInFinal = Math.ceil((inf.s.p || 0) / 8);
  const trailingInFinal = (inf.p?.byteLength ?? 0) - consumedInFinal;
  if (finishedAtEnd < deflated.byteLength || trailingInFinal > 0) {
    throw new GenomicsFormatError(
      'BGZF block contains trailing bytes after deflate end before trailer',
      'INVALID_BGZF',
    );
  }
  if (produced !== expectedIsize) {
    throw new GenomicsFormatError(
      `BGZF ISIZE mismatch: expected ${expectedIsize}, got ${produced}`,
      'INVALID_BGZF',
    );
  }
  const actualCrc = (crc ^ 0xffffffff) >>> 0;
  if (actualCrc !== expectedCrc) {
    throw new GenomicsFormatError(
      `BGZF CRC32 mismatch: expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}`,
      'INVALID_BGZF',
    );
  }
  if (pieces.length === 0) return new Uint8Array(0);
  if (pieces.length === 1) return pieces[0];
  const merged = new Uint8Array(produced);
  let p = 0;
  for (const part of pieces) {
    merged.set(part, p);
    p += part.byteLength;
  }
  return merged;
}

/**
 * Inflate a complete BGZF buffer block-by-block with strict CRC32, BSIZE, ISIZE,
 * and output byte budgeting.
 */
export function inflateBgzfBytes(bytes, { maxBytes = DEFAULT_MAX_DECOMPRESSED_BYTES, signal, onInflated = null } = {}) {
  const chunks = [];
  let offset = 0;
  let totalOut = 0;
  while (offset < bytes.byteLength) {
    signal?.throwIfAborted();
    const slice = bytes.subarray(offset);
    if (slice.byteLength < 18) {
      throw new GenomicsFormatError('Truncated BGZF block header', 'TRUNCATED_BGZF');
    }
    const header = parseGzipHeader(slice, true);
    if (!header.isBgzf) {
      throw new GenomicsFormatError(`Missing BGZF BC subfield at byte ${offset}`, 'INVALID_BGZF');
    }
    const blockLen = header.bsize + 1;
    if (offset + blockLen > bytes.byteLength) {
      throw new GenomicsFormatError(`Truncated BGZF block at byte ${offset}`, 'TRUNCATED_BGZF');
    }
    const inflated = decodeBgzfBlock(
      bytes.subarray(offset, offset + blockLen),
      header.headerLen,
      maxBytes - totalOut,
      onInflated,
      maxBytes,
    );
    totalOut += inflated.byteLength;
    if (inflated.byteLength > 0) chunks.push(inflated);
    offset += blockLen;
  }
  const merged = new Uint8Array(totalOut);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged;
}

/**
 * Read a Blob/File or Uint8Array up to `maxBytes`. Throws GenomicsLimitError when larger.
 */
export async function readBoundedBytes(source, { maxBytes = 16 * 1024 * 1024, signal } = {}) {
  signal?.throwIfAborted();
  if (source instanceof Uint8Array) {
    if (source.byteLength > maxBytes) {
      throw new GenomicsLimitError(`Input (${source.byteLength} bytes) exceeds ${maxBytes} byte limit`);
    }
    return source;
  }
  if (source instanceof ArrayBuffer) {
    if (source.byteLength > maxBytes) {
      throw new GenomicsLimitError(`Input (${source.byteLength} bytes) exceeds ${maxBytes} byte limit`);
    }
    return new Uint8Array(source);
  }
  if (typeof source?.size === 'number' && source.size > maxBytes) {
    throw new GenomicsLimitError(`File "${source.name || 'input'}" (${source.size} bytes) exceeds ${maxBytes} byte limit`);
  }
  const buffer = await source.arrayBuffer();
  signal?.throwIfAborted();
  if (buffer.byteLength > maxBytes) {
    throw new GenomicsLimitError(`Input (${buffer.byteLength} bytes) exceeds ${maxBytes} byte limit`);
  }
  return new Uint8Array(buffer);
}

/**
 * Stream raw chunks from a Blob/File/Uint8Array/string with cancellation and chunk sizing.
 */
export async function* streamSourceChunks(source, { chunkBytes = DEFAULT_CHUNK_BYTES, signal } = {}) {
  signal?.throwIfAborted();
  assertPositiveSafeInteger('chunkBytes', chunkBytes);
  if (typeof source === 'string') {
    const encoded = new TextEncoder().encode(source);
    for (let offset = 0; offset < encoded.byteLength; offset += chunkBytes) {
      signal?.throwIfAborted();
      yield encoded.subarray(offset, Math.min(encoded.byteLength, offset + chunkBytes));
    }
    return;
  }
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      signal?.throwIfAborted();
      yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkBytes));
    }
    return;
  }
  if (typeof source?.stream === 'function') {
    const reader = source.stream().getReader();
    let onAbort = null;
    let abortPromise = null;
    if (signal) {
      abortPromise = new Promise((_, reject) => {
        onAbort = () => {
          reader.cancel().catch(() => {});
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      abortPromise.catch(() => {});
    }
    let streamDone = false;
    try {
      while (true) {
        signal?.throwIfAborted();
        const readPromise = reader.read();
        const { done, value } = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        signal?.throwIfAborted();
        if (done) {
          streamDone = true;
          break;
        }
        if (value?.byteLength) {
          for (let offset = 0; offset < value.byteLength; offset += chunkBytes) {
            signal?.throwIfAborted();
            yield value.subarray(offset, Math.min(value.byteLength, offset + chunkBytes));
          }
        }
      }
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (!streamDone) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return;
  }
  if (typeof source?.slice === 'function' && typeof source?.size === 'number') {
    for (let offset = 0; offset < source.size; offset += chunkBytes) {
      signal?.throwIfAborted();
      const buf = await source.slice(offset, Math.min(source.size, offset + chunkBytes)).arrayBuffer();
      signal?.throwIfAborted();
      yield new Uint8Array(buf);
    }
    return;
  }
  throw new GenomicsFormatError('Unsupported input source');
}

/**
 * Stream decompressed byte chunks from plain text, single-member gzip,
 * concatenated multi-member gzip, or BGZF with full CRC32, ISIZE, BSIZE,
 * and bounded-memory validation on every member.
 */
export async function* streamDecodedChunks(
  source,
  {
    maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    signal,
    onRawBytes,
    onDecompressedBytes,
    truncateAtLimit = false,
    onTruncated = null,
  } = {},
) {
  const canTruncate = Boolean(truncateAtLimit && Number.isFinite(maxDecompressedBytes));
  let decided = false;
  let compressed = false;
  let totalDecompressed = 0;
  let totalRaw = 0;
  let headerCarry = null;
  let truncated = false;

  // Streaming gzip/BGZF state machine
  let state = 'HEADER'; // 'HEADER' | 'BGZF_BLOCK' | 'DEFLATE' | 'TRAILER'
  let buf = new Uint8Array(0);
  let activeHeader = null;
  let activeInflate = null;
  let memberCrc = 0xffffffff;
  let memberOut = 0;
  let memberCount = 0;

  function computeDeflateSliceBytes() {
    if (!Number.isFinite(maxDecompressedBytes)) return MAX_DEFLATE_SLICE_BYTES;
    const remaining = Math.max(0, maxDecompressedBytes - totalDecompressed);
    // Deflate's theoretical max expansion ratio is ~1032x; keep each slice small when budget is tight.
    return Math.max(64, Math.min(MAX_DEFLATE_SLICE_BYTES, Math.floor(remaining / 64) || 64));
  }

  function* pumpGzip(isFinal) {
    while (true) {
      signal?.throwIfAborted();
      if (state === 'HEADER') {
        if (memberCount > 0 && buf.byteLength > 0 && buf[0] === 0) {
          let nz = 0;
          while (nz < buf.byteLength && buf[nz] === 0) nz++;
          buf = buf.subarray(nz);
          if (buf.byteLength === 0) return;
        }
        if (buf.byteLength === 0) return;
        const header = parseGzipHeader(buf, isFinal);
        if (!header) return;
        activeHeader = header;
        if (header.isBgzf) {
          state = 'BGZF_BLOCK';
          continue;
        }
        buf = buf.subarray(header.headerLen);
        memberCrc = 0xffffffff;
        memberOut = 0;
        activeInflate = new Inflate();
        state = 'DEFLATE';
        continue;
      }

      if (state === 'BGZF_BLOCK') {
        const blockLen = activeHeader.bsize + 1;
        if (buf.byteLength < blockLen) {
          if (isFinal) throw new GenomicsFormatError('Truncated BGZF block', 'TRUNCATED_BGZF');
          return;
        }
        const block = buf.subarray(0, blockLen);
        buf = buf.subarray(blockLen);
        if (canTruncate) {
          const remaining = maxDecompressedBytes - totalDecompressed;
          if (remaining <= 0) {
            const expectedIsize = readUint32LE(block, blockLen - 4);
            if (expectedIsize > 0) {
              truncated = true;
              return;
            }
          }
          let blockInflated = 0;
          const inflated = decodeBgzfBlock(
            block,
            activeHeader.headerLen,
            BGZF_MAX_BLOCK_BYTES,
            (n) => {
              blockInflated += n;
              onDecompressedBytes?.(Math.min(maxDecompressedBytes, totalDecompressed + blockInflated));
            },
          );
          memberCount += 1;
          state = 'HEADER';
          if (inflated.byteLength > remaining) {
            totalDecompressed = maxDecompressedBytes;
            onDecompressedBytes?.(totalDecompressed);
            truncated = true;
            if (remaining > 0) yield inflated.subarray(0, remaining);
            return;
          }
          totalDecompressed += inflated.byteLength;
          onDecompressedBytes?.(totalDecompressed);
          if (inflated.byteLength > 0) yield inflated;
          continue;
        }
        let blockInflated = 0;
        const inflated = decodeBgzfBlock(
          block,
          activeHeader.headerLen,
          maxDecompressedBytes - totalDecompressed,
          (n) => {
            blockInflated += n;
            onDecompressedBytes?.(totalDecompressed + blockInflated);
          },
          maxDecompressedBytes,
        );
        totalDecompressed += inflated.byteLength;
        onDecompressedBytes?.(totalDecompressed);
        memberCount += 1;
        state = 'HEADER';
        if (inflated.byteLength > 0) yield inflated;
        continue;
      }

      if (state === 'DEFLATE') {
        if (buf.byteLength === 0 && !isFinal) return;
        let finishedMember = false;
        let pendingOut = [];
        let limitError = null;
        activeInflate.ondata = (chunk) => {
          if (!chunk?.byteLength) return;
          if (canTruncate && totalDecompressed + chunk.byteLength > maxDecompressedBytes) {
            const remaining = maxDecompressedBytes - totalDecompressed;
            if (remaining > 0) {
              pendingOut.push(chunk.slice(0, remaining));
            }
            totalDecompressed = maxDecompressedBytes;
            onDecompressedBytes?.(totalDecompressed);
            truncated = true;
            throw TRUNCATE_SENTINEL;
          }
          totalDecompressed += chunk.byteLength;
          onDecompressedBytes?.(totalDecompressed);
          if (totalDecompressed > maxDecompressedBytes) {
            limitError = makeBudgetExceededError(maxDecompressedBytes);
            throw limitError;
          }
          memberOut = (memberOut + chunk.byteLength) >>> 0;
          memberCrc = crc32Update(memberCrc, chunk);
          pendingOut.push(chunk.slice());
        };

        let offset = 0;
        while (offset < buf.byteLength || (isFinal && offset === buf.byteLength)) {
          signal?.throwIfAborted();
          const sliceSize = computeDeflateSliceBytes();
          const end = Math.min(buf.byteLength, offset + sliceSize);
          const slice = buf.subarray(offset, end);
          const pushFinal = isFinal && end === buf.byteLength;
          pendingOut = [];
          try {
            activeInflate.push(slice, pushFinal);
          } catch (error) {
            if (error === TRUNCATE_SENTINEL || truncated) {
              for (const out of pendingOut) yield out;
              return;
            }
            if (limitError) throw limitError;
            if (error instanceof GenomicsLimitError || error instanceof GenomicsFormatError) throw error;
            throw new GenomicsFormatError(`Invalid gzip deflate stream: ${error.message}`, 'INVALID_GZIP');
          }
          if (truncated) {
            for (const out of pendingOut) yield out;
            return;
          }
          if (limitError) throw limitError;
          for (const out of pendingOut) yield out;

          if (activeInflate.s?.f && !activeInflate.s?.l) {
            const trailerStart = Math.ceil((activeInflate.s.p || 0) / 8);
            const inflLeftover = activeInflate.p ? activeInflate.p.subarray(trailerStart) : new Uint8Array(0);
            const unconsumed = buf.subarray(end);
            buf = concatBytes(inflLeftover.slice(), unconsumed);
            activeInflate = null;
            state = 'TRAILER';
            finishedMember = true;
            break;
          }

          offset = end;
          if (pushFinal) {
            throw new GenomicsFormatError('Truncated gzip deflate stream', 'TRUNCATED_GZIP');
          }
        }
        if (!finishedMember) {
          buf = new Uint8Array(0);
          return;
        }
        continue;
      }

      if (state === 'TRAILER') {
        if (buf.byteLength < 8) {
          if (isFinal) throw new GenomicsFormatError('Truncated gzip trailer', 'TRUNCATED_GZIP');
          return;
        }
        const expectedCrc = readUint32LE(buf, 0);
        const expectedIsize = readUint32LE(buf, 4);
        const actualCrc = (memberCrc ^ 0xffffffff) >>> 0;
        if (actualCrc !== expectedCrc) {
          throw new GenomicsFormatError(
            `Gzip CRC32 mismatch: expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}`,
            'INVALID_GZIP',
          );
        }
        if (memberOut !== expectedIsize) {
          throw new GenomicsFormatError(
            `Gzip ISIZE mismatch: expected ${expectedIsize}, got ${memberOut}`,
            'INVALID_GZIP',
          );
        }
        buf = buf.subarray(8);
        memberCount += 1;
        state = 'HEADER';
        continue;
      }
    }
  }

  for await (const rawChunk of streamSourceChunks(source, { chunkBytes, signal })) {
    signal?.throwIfAborted();
    totalRaw += rawChunk.byteLength;
    onRawBytes?.(totalRaw);
    let chunk = rawChunk;
    if (!decided) {
      if (headerCarry) {
        chunk = concatBytes(headerCarry, chunk);
        headerCarry = null;
      }
      if (chunk.byteLength < 2) {
        headerCarry = chunk.slice();
        continue;
      }
      decided = true;
      compressed = isGzipBytes(chunk);
    }

    if (!compressed) {
      if (canTruncate) {
        const remaining = maxDecompressedBytes - totalDecompressed;
        if (chunk.byteLength > remaining) {
          if (remaining > 0) {
            totalDecompressed = maxDecompressedBytes;
            onDecompressedBytes?.(totalDecompressed);
            yield chunk.subarray(0, remaining);
          }
          onTruncated?.();
          return;
        }
      }
      totalDecompressed += chunk.byteLength;
      onDecompressedBytes?.(totalDecompressed);
      if (totalDecompressed > maxDecompressedBytes) {
        throw makeBudgetExceededError(maxDecompressedBytes);
      }
      yield chunk;
      continue;
    }

    buf = concatBytes(buf, chunk);
    for (const out of pumpGzip(false)) {
      signal?.throwIfAborted();
      yield out;
    }
    if (truncated) {
      onTruncated?.();
      return;
    }
  }

  if (headerCarry) {
    if (canTruncate) {
      const remaining = maxDecompressedBytes - totalDecompressed;
      if (headerCarry.byteLength > remaining) {
        if (remaining > 0) {
          totalDecompressed = maxDecompressedBytes;
          onDecompressedBytes?.(totalDecompressed);
          yield headerCarry.subarray(0, remaining);
        }
        onTruncated?.();
        return;
      }
    }
    totalDecompressed += headerCarry.byteLength;
    onDecompressedBytes?.(totalDecompressed);
    if (totalDecompressed > maxDecompressedBytes) {
      throw makeBudgetExceededError(maxDecompressedBytes);
    }
    yield headerCarry;
    return;
  }

  if (compressed) {
    if (totalRaw < 18) {
      throw new GenomicsFormatError('Truncated gzip/BGZF stream (fewer than 18 bytes)', 'TRUNCATED_GZIP');
    }
    for (const out of pumpGzip(true)) {
      signal?.throwIfAborted();
      yield out;
    }
    if (truncated) {
      onTruncated?.();
      return;
    }
    if (state !== 'HEADER' || memberCount === 0) {
      throw new GenomicsFormatError('Truncated gzip/BGZF stream', 'TRUNCATED_GZIP');
    }
  }
}

/**
 * Iterate lines from any plain, gzip, concatenated-gzip, or BGZF source.
 * Strips UTF-8 BOM on the first line, enforces UTF-8 byte line limits before yielding,
 * and checks cancellation inside the inner newline loop.
 */
export async function* streamLines(
  source,
  {
    maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    signal,
    onRawBytes,
    onDecompressedBytes,
    truncateAtLimit = false,
    onTruncated = null,
  } = {},
) {
  assertPositiveSafeInteger('maxLineBytes', maxLineBytes);
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  let firstLine = true;
  let truncated = false;

  function checkLineLength(line) {
    if (line.length > maxLineBytes || (line.length * 3 > maxLineBytes && utf8ByteLength(line) > maxLineBytes)) {
      throw new GenomicsLimitError(`Single line exceeds ${maxLineBytes} byte limit`);
    }
  }

  for await (const bytes of streamDecodedChunks(source, {
    maxDecompressedBytes,
    chunkBytes,
    signal,
    onRawBytes,
    onDecompressedBytes,
    truncateAtLimit,
    onTruncated: () => {
      truncated = true;
      onTruncated?.();
    },
  })) {
    signal?.throwIfAborted();
    carry += decoder.decode(bytes, { stream: true });
    let start = 0;
    let newline = carry.indexOf('\n', start);
    while (newline !== -1) {
      signal?.throwIfAborted();
      let line = carry.slice(start, newline);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (firstLine) {
        firstLine = false;
        if (line.startsWith('\uFEFF')) line = line.slice(1);
      }
      checkLineLength(line);
      yield line;
      start = newline + 1;
      newline = carry.indexOf('\n', start);
    }
    carry = carry.slice(start);
    checkLineLength(carry);
  }

  signal?.throwIfAborted();
  if (truncated) return;
  carry += decoder.decode();
  if (carry.length > 0) {
    let line = carry.endsWith('\r') ? carry.slice(0, -1) : carry;
    if (firstLine && line.startsWith('\uFEFF')) line = line.slice(1);
    checkLineLength(line);
    yield line;
  }
}

/** Read a bounded text file (plain or gzip/BGZF) into a string. */
export async function readBoundedText(source, { maxDecompressedBytes = 32 * 1024 * 1024, signal } = {}) {
  const decoder = new TextDecoder('utf-8');
  let text = '';
  for await (const chunk of streamDecodedChunks(source, { maxDecompressedBytes, signal })) {
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/**
 * Inspect data row widths relative to `headers` to detect R `write.table(..., row.names=TRUE)`
 * layouts where the header omits the row-name column.
 *
 * Rows can be cell arrays or bounded summaries with count and lastNonEmpty.
 * Returns `{ isRStyle, counts }`. If `validateShift` is provided, `isRStyle` is true only
 * when `validateShift(headers, sampleRows)` also confirms the shifted alignment is valid.
 */
export function detectRStyleHeader(headers, sampleRows, { probeLimit = 50, validateShift = null } = {}) {
  const counts = {
    probed: 0,
    exact: 0,
    extraNonEmpty: 0,
    extraTrailingEmpty: 0,
    short: 0,
    wideOther: 0,
  };
  if (!headers || headers.length < 1 || !sampleRows || sampleRows.length === 0) {
    return { isRStyle: false, counts };
  }
  const limit = Math.min(sampleRows.length, probeLimit);
  for (let r = 0; r < limit; r++) {
    const row = sampleRows[r];
    const width = row?.count ?? row?.length;
    if (!width) continue;
    counts.probed += 1;
    if (width === headers.length) {
      counts.exact += 1;
    } else if (width === headers.length + 1) {
      if (row.lastNonEmpty ?? (String(row[width - 1] ?? '').trim() !== '')) counts.extraNonEmpty += 1;
      else counts.extraTrailingEmpty += 1;
    } else if (width < headers.length) {
      counts.short += 1;
    } else {
      counts.wideOther += 1;
    }
  }
  let isRStyle = counts.probed > 0
    && counts.extraNonEmpty > 0
    && counts.exact === 0
    && counts.short === 0
    && counts.wideOther === 0;
  if (isRStyle && typeof validateShift === 'function') {
    isRStyle = Boolean(validateShift(headers, sampleRows.slice(0, limit)));
  }
  return { isRStyle, counts };
}
