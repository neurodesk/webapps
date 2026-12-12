import { Gunzip, inflateSync } from 'fflate';

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 256 * 1024;
export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;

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
  if (!isGzipBytes(bytes) || bytes.byteLength < 18) return false;
  const flg = bytes[3];
  if ((flg & 0x04) === 0) return false;
  const xlen = bytes[10] | (bytes[11] << 8);
  if (bytes.byteLength < 12 + xlen) return false;
  let pos = 12;
  const end = 12 + xlen;
  while (pos + 4 <= end) {
    const si1 = bytes[pos];
    const si2 = bytes[pos + 1];
    const slen = bytes[pos + 2] | (bytes[pos + 3] << 8);
    if (si1 === 66 && si2 === 67 && slen === 2 && pos + 6 <= end) return true;
    pos += 4 + slen;
  }
  return false;
}

/**
 * Inflate a complete BGZF buffer block-by-block with strict output byte budgeting.
 * Each BGZF block declares its compressed block size (BSIZE + 1) and uncompressed ISIZE.
 */
export function inflateBgzfBytes(bytes, { maxBytes = DEFAULT_MAX_DECOMPRESSED_BYTES, signal } = {}) {
  const chunks = [];
  let offset = 0;
  let totalOut = 0;
  while (offset < bytes.byteLength) {
    signal?.throwIfAborted();
    if (offset + 18 > bytes.byteLength) {
      throw new GenomicsFormatError('Truncated BGZF block header', 'TRUNCATED_BGZF');
    }
    if (bytes[offset] !== 0x1f || bytes[offset + 1] !== 0x8b || bytes[offset + 2] !== 8) {
      throw new GenomicsFormatError(`Invalid BGZF magic at byte ${offset}`, 'INVALID_BGZF');
    }
    const flg = bytes[offset + 3];
    if ((flg & 0x04) === 0) {
      throw new GenomicsFormatError(`Missing BGZF FEXTRA flag at byte ${offset}`, 'INVALID_BGZF');
    }
    const xlen = bytes[offset + 10] | (bytes[offset + 11] << 8);
    const extraEnd = offset + 12 + xlen;
    if (extraEnd > bytes.byteLength) {
      throw new GenomicsFormatError('Truncated BGZF extra subfield', 'TRUNCATED_BGZF');
    }
    let bsize = -1;
    let p = offset + 12;
    while (p + 4 <= extraEnd) {
      const si1 = bytes[p];
      const si2 = bytes[p + 1];
      const slen = bytes[p + 2] | (bytes[p + 3] << 8);
      if (si1 === 66 && si2 === 67 && slen === 2 && p + 6 <= extraEnd) {
        bsize = bytes[p + 4] | (bytes[p + 5] << 8);
        break;
      }
      p += 4 + slen;
    }
    if (bsize < 0) {
      throw new GenomicsFormatError(`Missing BGZF BC subfield at byte ${offset}`, 'INVALID_BGZF');
    }
    const blockEnd = offset + bsize + 1;
    if (blockEnd > bytes.byteLength || blockEnd < extraEnd + 8) {
      throw new GenomicsFormatError(`Invalid BGZF block bounds at byte ${offset}`, 'TRUNCATED_BGZF');
    }
    const isize = (
      bytes[blockEnd - 4]
      | (bytes[blockEnd - 3] << 8)
      | (bytes[blockEnd - 2] << 16)
      | (bytes[blockEnd - 1] << 24)
    ) >>> 0;
    if (totalOut + isize > maxBytes) {
      throw new GenomicsLimitError(`Decompressed size exceeds ${maxBytes} byte budget`);
    }
    const deflated = bytes.subarray(extraEnd, blockEnd - 8);
    const inflated = isize === 0 && deflated.byteLength <= 2 ? new Uint8Array(0) : inflateSync(deflated);
    if (inflated.byteLength !== isize) {
      throw new GenomicsFormatError(`BGZF ISIZE mismatch at byte ${offset}: expected ${isize}, got ${inflated.byteLength}`);
    }
    totalOut += inflated.byteLength;
    if (inflated.byteLength > 0) chunks.push(inflated);
    offset = blockEnd;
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
 * Stream raw chunks from a Blob/File/Uint8Array/string with cancellation and progress.
 */
export async function* streamSourceChunks(source, { chunkBytes = DEFAULT_CHUNK_BYTES, signal } = {}) {
  signal?.throwIfAborted();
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
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          signal.throwIfAborted();
        }
        const { done, value } = await reader.read();
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          signal.throwIfAborted();
        }
        if (done) break;
        if (value?.byteLength) yield value;
      }
    } finally {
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
 * Stream decompressed UTF-8 chunks from plain text, single-member gzip,
 * concatenated multi-member gzip, or BGZF without calling DecompressionStream
 * (which only supports single-member gzip).
 */
export async function* streamDecodedChunks(
  source,
  {
    maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    signal,
    onRawBytes,
  } = {},
) {
  let decided = false;
  let compressed = false;
  let gunzip = null;
  let totalDecompressed = 0;
  let totalRaw = 0;
  let headerCarry = null;
  let pending = [];
  let streamError = null;

  function startGunzip() {
    gunzip = new Gunzip((chunk) => {
      if (chunk?.byteLength) {
        totalDecompressed += chunk.byteLength;
        if (totalDecompressed > maxDecompressedBytes) {
          streamError = new GenomicsLimitError(
            `Decompressed stream exceeds ${maxDecompressedBytes} byte budget`,
          );
          return;
        }
        pending.push(chunk);
      }
    });
  }

  for await (const rawChunk of streamSourceChunks(source, { chunkBytes, signal })) {
    signal?.throwIfAborted();
    totalRaw += rawChunk.byteLength;
    onRawBytes?.(totalRaw);
    let chunk = rawChunk;
    if (!decided) {
      if (headerCarry) {
        const merged = new Uint8Array(headerCarry.byteLength + chunk.byteLength);
        merged.set(headerCarry, 0);
        merged.set(chunk, headerCarry.byteLength);
        chunk = merged;
        headerCarry = null;
      }
      if (chunk.byteLength < 2) {
        headerCarry = chunk.slice();
        continue;
      }
      decided = true;
      compressed = isGzipBytes(chunk);
      if (compressed) startGunzip();
    }

    if (!compressed) {
      totalDecompressed += chunk.byteLength;
      if (totalDecompressed > maxDecompressedBytes) {
        throw new GenomicsLimitError(`Input stream exceeds ${maxDecompressedBytes} byte budget`);
      }
      yield chunk;
      continue;
    }

    pending = [];
    try {
      gunzip.push(chunk, false);
    } catch (error) {
      throw new GenomicsFormatError(`Invalid gzip/BGZF stream: ${error.message}`, 'INVALID_GZIP');
    }
    if (streamError) throw streamError;
    for (const out of pending) {
      signal?.throwIfAborted();
      yield out;
    }
  }

  if (headerCarry) {
    yield headerCarry;
    return;
  }
  if (compressed && gunzip) {
    if (totalRaw < 18) {
      throw new GenomicsFormatError('Truncated gzip/BGZF stream (fewer than 18 bytes)', 'TRUNCATED_GZIP');
    }
    pending = [];
    try {
      gunzip.push(new Uint8Array(0), true);
    } catch (error) {
      throw new GenomicsFormatError(`Truncated or corrupted gzip/BGZF stream: ${error.message}`, 'TRUNCATED_GZIP');
    }
    if (streamError) throw streamError;
    for (const out of pending) {
      signal?.throwIfAborted();
      yield out;
    }
  }
}

/**
 * Iterate lines from any plain, gzip, concatenated-gzip, or BGZF source.
 * Strips UTF-8 BOM on the first line and handles both LF and CRLF endings.
 */
export async function* streamLines(
  source,
  {
    maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    signal,
    onRawBytes,
  } = {},
) {
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  let firstLine = true;

  for await (const bytes of streamDecodedChunks(source, { maxDecompressedBytes, chunkBytes, signal, onRawBytes })) {
    signal?.throwIfAborted();
    carry += decoder.decode(bytes, { stream: true });
    let start = 0;
    let newline = carry.indexOf('\n', start);
    while (newline !== -1) {
      let line = carry.slice(start, newline);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (firstLine) {
        firstLine = false;
        if (line.startsWith('\uFEFF')) line = line.slice(1);
      }
      yield line;
      start = newline + 1;
      newline = carry.indexOf('\n', start);
    }
    carry = carry.slice(start);
    if (carry.length > maxLineBytes) {
      throw new GenomicsLimitError(`Single line exceeds ${maxLineBytes} character limit`);
    }
  }

  carry += decoder.decode();
  if (carry.length > 0) {
    let line = carry.endsWith('\r') ? carry.slice(0, -1) : carry;
    if (firstLine && line.startsWith('\uFEFF')) line = line.slice(1);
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
