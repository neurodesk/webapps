import { Unzlib, deflateSync, zlibSync } from 'fflate';
import {
  GenomicsFormatError,
  GenomicsLimitError,
  inflateBgzfBytes,
  streamDecodedChunks,
} from './io.js';
import { mergeIntervals, parseIntervalFile } from './intervals.js';

const BGZF_MAX_BLOCK = 65536;
const BIGWIG_MAGIC_LE = 0x888ffc26;
const BPTREE_MAGIC_LE = 0x78ca8c91;
const RTREE_MAGIC_LE = 0x2468ace0;
const MAX_BIGWIG_BLOCK_COMPRESSED = 16 * 1024 * 1024;
const MAX_BIGWIG_BLOCK_UNCOMPRESSED = 32 * 1024 * 1024;

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeSingleBgzfBlock(slice) {
  const cdata = deflateSync(slice);
  const total = 18 + cdata.byteLength + 8;
  if (total > BGZF_MAX_BLOCK) {
    throw new GenomicsFormatError(`BGZF block compressed size (${total}) exceeds 65536 bytes.`);
  }
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  buf[0] = 0x1f;
  buf[1] = 0x8b;
  buf[2] = 8;
  buf[3] = 4; // FEXTRA
  buf[9] = 0xff; // OS unknown
  dv.setUint16(10, 6, true); // XLEN = 6
  buf[12] = 66; // 'B'
  buf[13] = 67; // 'C'
  dv.setUint16(14, 2, true); // SLEN = 2
  dv.setUint16(16, total - 1, true); // BSIZE = block_size - 1
  buf.set(cdata, 18);
  dv.setUint32(18 + cdata.byteLength, crc32(slice), true);
  dv.setUint32(22 + cdata.byteLength, slice.byteLength >>> 0, true);
  return buf;
}

/** Encode raw bytes into spec-compliant HTSlib BGZF blocks with a trailing 28-byte EOF marker. */
export function encodeBgzf(rawBytes, { blockSize = 60_000 } = {}) {
  const input = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const maxChunk = Math.min(60_000, Math.max(1024, blockSize));
  const blocks = [];
  let totalLen = 0;

  for (let off = 0; off < input.byteLength; off += maxChunk) {
    const b = makeSingleBgzfBlock(input.subarray(off, Math.min(input.byteLength, off + maxChunk)));
    blocks.push(b);
    totalLen += b.byteLength;
  }
  const eof = makeSingleBgzfBlock(new Uint8Array(0));
  blocks.push(eof);
  totalLen += eof.byteLength;

  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const b of blocks) {
    out.set(b, pos);
    pos += b.byteLength;
  }
  return out;
}

/**
 * Multi-block BGZF stream writer that tracks exact 64-bit HTSlib virtual offsets `(coffset << 16 | uoffset)`
 * across arbitrary record lengths (including records > 60 KiB spanning multiple BGZF blocks).
 */
class BgzfStreamWriter {
  constructor(maxBlockRaw = 32_768) {
    this.maxBlockRaw = Math.min(60_000, Math.max(1024, maxBlockRaw));
    this.parts = [];
    this.coffset = 0;
    this.pending = new Uint8Array(this.maxBlockRaw);
    this.pendingLen = 0;
  }

  flushBlock() {
    if (this.pendingLen === 0) return;
    const block = makeSingleBgzfBlock(this.pending.subarray(0, this.pendingLen));
    this.parts.push(block);
    this.coffset += block.byteLength;
    this.pendingLen = 0;
  }

  /** Write a byte record and return exact `{ vBeg, vEnd }` virtual offsets spanning 1+ BGZF blocks. */
  writeRecord(bytes) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (this.pendingLen > 0 && this.pendingLen + src.byteLength > this.maxBlockRaw) {
      this.flushBlock();
    }
    const vBeg = makeVirtualOffset(this.coffset, this.pendingLen);
    let srcPos = 0;
    while (srcPos < src.byteLength) {
      const space = this.maxBlockRaw - this.pendingLen;
      const take = Math.min(space, src.byteLength - srcPos);
      this.pending.set(src.subarray(srcPos, srcPos + take), this.pendingLen);
      this.pendingLen += take;
      srcPos += take;
      if (this.pendingLen === this.maxBlockRaw) {
        this.flushBlock();
      }
    }
    const vEnd = makeVirtualOffset(this.coffset, this.pendingLen);
    return { vBeg, vEnd };
  }

  finish() {
    this.flushBlock();
    const eof = makeSingleBgzfBlock(new Uint8Array(0));
    this.parts.push(eof);
    this.coffset += eof.byteLength;
    const out = new Uint8Array(this.coffset);
    let pos = 0;
    for (const p of this.parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return out;
  }
}

function getSourceSize(source) {
  if (source instanceof Uint8Array) return source.byteLength;
  if (source instanceof ArrayBuffer) return source.byteLength;
  if (typeof source?.size === 'number') return source.size;
  throw new TypeError('Indexed reader expects a File, Blob, Uint8Array, or ArrayBuffer.');
}

/** Read a byte slice `[start, end)` from a File, Blob, Uint8Array, or ArrayBuffer. */
export async function readSourceSlice(source, start, end) {
  const total = getSourceSize(source);
  const s = Math.max(0, Math.min(total, Math.floor(start)));
  const e = Math.max(s, Math.min(total, Math.floor(end)));
  if (s >= e) return new Uint8Array(0);
  if (source instanceof Uint8Array) return source.subarray(s, e);
  if (source instanceof ArrayBuffer) return new Uint8Array(source, s, e - s);
  const buf = await source.slice(s, e).arrayBuffer();
  return new Uint8Array(buf);
}

async function readAllRawBytes(source, maxBytes = 64 * 1024 * 1024) {
  const size = getSourceSize(source);
  if (size > maxBytes) {
    throw new GenomicsLimitError(`File size (${size.toLocaleString()} B) exceeds ${maxBytes.toLocaleString()} B limit.`);
  }
  return readSourceSlice(source, 0, size);
}

/** Bounded streaming zlib decompression for BigWig blocks (feeds small input chunks to cap peak memory). */
function unzlibBounded(compressedBytes, maxOutBytes) {
  const chunks = [];
  let total = 0;
  let exceeded = false;
  const inflator = new Unzlib((chunk) => {
    if (exceeded) return;
    total += chunk.byteLength;
    if (total > maxOutBytes) {
      exceeded = true;
      throw new GenomicsLimitError(`BigWig block decompressed size exceeds ${maxOutBytes.toLocaleString()} B limit.`);
    }
    chunks.push(chunk);
  });
  const IN_CHUNK = 512;
  try {
    for (let pos = 0; pos < compressedBytes.byteLength; pos += IN_CHUNK) {
      const end = Math.min(compressedBytes.byteLength, pos + IN_CHUNK);
      inflator.push(compressedBytes.subarray(pos, end), end >= compressedBytes.byteLength);
      if (exceeded) {
        throw new GenomicsLimitError(`BigWig block decompressed size exceeds ${maxOutBytes.toLocaleString()} B limit.`);
      }
    }
    if (compressedBytes.byteLength === 0) inflator.push(compressedBytes, true);
  } catch (err) {
    if (err instanceof GenomicsLimitError) throw err;
    throw new GenomicsFormatError(`Corrupt BigWig zlib data block: ${err?.message || err}`);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

/** Decompose a 64-bit HTSlib virtual file offset (`BigInt`) into `{ coffset, uoffset }`. */
export function splitVirtualOffset(voffset) {
  const v = typeof voffset === 'bigint' ? voffset : BigInt(voffset);
  return {
    coffset: Number(v >> 16n),
    uoffset: Number(v & 0xffffn),
  };
}

/** Compose a 64-bit HTSlib virtual file offset (`BigInt`) from `(coffset, uoffset)`. */
export function makeVirtualOffset(coffset, uoffset) {
  return (BigInt(coffset) << 16n) | BigInt(uoffset & 0xffff);
}

/** Read and bounded-inflate a single BGZF block starting at compressed byte offset `coffset`. */
export async function readBgzfBlockAt(source, coffset, { onInflated = null } = {}) {
  const total = getSourceSize(source);
  if (coffset >= total) return null;
  const slice = await readSourceSlice(source, coffset, Math.min(total, coffset + BGZF_MAX_BLOCK));
  if (slice.byteLength < 18) {
    throw new GenomicsFormatError(`Truncated BGZF block at offset ${coffset}.`);
  }
  if (slice[0] !== 0x1f || slice[1] !== 0x8b || slice[2] !== 8 || (slice[3] & 0x04) === 0) {
    throw new GenomicsFormatError(`Invalid BGZF header at offset ${coffset}.`);
  }
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const xlen = view.getUint16(10, true);
  let p = 12;
  const extraEnd = 12 + xlen;
  if (extraEnd > slice.byteLength - 8) {
    throw new GenomicsFormatError(`Truncated BGZF FEXTRA at offset ${coffset}.`);
  }
  let bsize = -1;
  while (p + 4 <= extraEnd) {
    const si1 = slice[p];
    const si2 = slice[p + 1];
    const slen = view.getUint16(p + 2, true);
    if (si1 === 66 && si2 === 67 && slen === 2 && p + 6 <= extraEnd) {
      bsize = view.getUint16(p + 4, true);
      break;
    }
    p += 4 + slen;
  }
  if (bsize < 0) {
    throw new GenomicsFormatError(`Missing BGZF BC subfield at offset ${coffset}.`);
  }
  const blockSize = bsize + 1;
  if (blockSize > slice.byteLength || blockSize < extraEnd + 8) {
    throw new GenomicsFormatError(`Invalid BGZF BSIZE (${bsize}) at offset ${coffset}.`);
  }
  const expectedIsize = view.getUint32(blockSize - 4, true);
  if (expectedIsize > BGZF_MAX_BLOCK) {
    throw new GenomicsFormatError(`BGZF ISIZE (${expectedIsize}) exceeds 65536 byte block limit at offset ${coffset}.`);
  }
  const blockSlice = slice.subarray(0, blockSize);
  const data = inflateBgzfBytes(blockSlice, { maxBytes: BGZF_MAX_BLOCK, onInflated });
  return {
    data,
    coffset,
    blockSize,
    nextCoffset: coffset + blockSize,
    isEmpty: data.byteLength === 0,
    isAtFileEnd: coffset + blockSize >= total,
  };
}

/**
 * Stream decompressed slices covering `[startVoffset, endVoffset)` from a BGZF file one block at a time.
 * Enforces strict truncation/EOF validation (never silently returning partial spans) and honors SAMv1 §4.1.2
 * by skipping embedded empty BGZF blocks while stopping cleanly if the consumer breaks early.
 */
async function* streamBgzfVirtualSpan(source, startVoffset, endVoffset, {
  maxBytes = 32 * 1024 * 1024,
  signal,
} = {}) {
  const totalSize = getSourceSize(source);
  const start = splitVirtualOffset(startVoffset);
  const end = splitVirtualOffset(endVoffset);
  if (start.coffset > totalSize || end.coffset > totalSize) {
    throw new GenomicsFormatError('Truncated BGZF file: index virtual offset lies past end of file.');
  }
  if (start.coffset > end.coffset || (start.coffset === end.coffset && start.uoffset >= end.uoffset)) {
    return;
  }

  let totalOut = 0;
  let coff = start.coffset;
  let reachedEnd = false;

  while (coff <= end.coffset) {
    signal?.throwIfAborted();
    if (coff === end.coffset && end.uoffset === 0) {
      reachedEnd = true;
      break;
    }
    const block = await readBgzfBlockAt(source, coff);
    if (!block) {
      throw new GenomicsFormatError('Truncated BGZF file inside indexed virtual span.');
    }
    if (coff === start.coffset && start.uoffset > block.data.byteLength) {
      throw new GenomicsFormatError('Truncated BGZF block: start virtual offset exceeds block length.');
    }
    if (coff === end.coffset && end.uoffset > block.data.byteLength) {
      throw new GenomicsFormatError('Truncated BGZF block: end virtual offset exceeds block length.');
    }

    if (!block.isEmpty) {
      const sliceStart = coff === start.coffset ? start.uoffset : 0;
      const sliceEnd = coff === end.coffset ? end.uoffset : block.data.byteLength;
      if (sliceEnd > sliceStart) {
        const part = block.data.subarray(sliceStart, sliceEnd);
        totalOut += part.byteLength;
        if (totalOut > maxBytes) {
          throw new GenomicsLimitError(`BGZF query exceeded ${maxBytes.toLocaleString()} B decompressed budget.`);
        }
        yield { bytes: part, bytesRead: block.blockSize };
      } else {
        yield { bytes: new Uint8Array(0), bytesRead: block.blockSize };
      }
    } else {
      yield { bytes: new Uint8Array(0), bytesRead: block.blockSize };
    }

    if (coff === end.coffset) {
      reachedEnd = true;
      break;
    }
    if (block.nextCoffset === end.coffset && end.uoffset === 0) {
      reachedEnd = true;
      break;
    }
    if (block.isAtFileEnd || block.nextCoffset > end.coffset) {
      throw new GenomicsFormatError('Truncated or misaligned BGZF file inside indexed virtual span.');
    }
    coff = block.nextCoffset;
  }

  if (!reachedEnd) {
    throw new GenomicsFormatError('Truncated BGZF file before end of indexed virtual span.');
  }
}

/**
 * Read decompressed bytes covering `[startVoffset, endVoffset)` from a BGZF file via `File.slice()`.
 * Honors SAMv1 §4.1.2 by skipping embedded empty BGZF blocks and rejects truncated spans.
 */
export async function readBgzfVirtualSpan(source, startVoffset, endVoffset, {
  maxBytes = 32 * 1024 * 1024,
  signal,
} = {}) {
  const chunks = [];
  let totalOut = 0;
  let bytesRead = 0;
  for await (const piece of streamBgzfVirtualSpan(source, startVoffset, endVoffset, { maxBytes, signal })) {
    bytesRead += piece.bytesRead;
    if (piece.bytes.byteLength > 0) {
      chunks.push(piece.bytes);
      totalOut += piece.bytes.byteLength;
    }
  }
  const out = new Uint8Array(totalOut);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return { data: out, bytesRead };
}

/** HTSlib SAMv1/Tabix binning: single smallest bin containing `[beg, end)`. */
export function reg2bin(beg, end) {
  const e = Math.max(beg, end - 1);
  if ((beg >> 14) === (e >> 14)) return (((1 << 15) - 1) / 7) + (beg >> 14);
  if ((beg >> 17) === (e >> 17)) return (((1 << 12) - 1) / 7) + (beg >> 17);
  if ((beg >> 20) === (e >> 20)) return (((1 << 9) - 1) / 7) + (beg >> 20);
  if ((beg >> 23) === (e >> 23)) return (((1 << 6) - 1) / 7) + (beg >> 23);
  if ((beg >> 26) === (e >> 26)) return (((1 << 3) - 1) / 7) + (beg >> 26);
  return 0;
}

/** HTSlib SAMv1/Tabix binning: all bins overlapping `[beg, end)`. */
export function reg2bins(beg, end) {
  const list = [0];
  const e = Math.max(beg, end - 1);
  for (let k = 1 + (beg >> 26); k <= 1 + (e >> 26); k++) list.push(k);
  for (let k = 9 + (beg >> 23); k <= 9 + (e >> 23); k++) list.push(k);
  for (let k = 73 + (beg >> 20); k <= 73 + (e >> 20); k++) list.push(k);
  for (let k = 585 + (beg >> 17); k <= 585 + (e >> 17); k++) list.push(k);
  for (let k = 4681 + (beg >> 14); k <= 4681 + (e >> 14); k++) list.push(k);
  return list;
}

function mergeVirtualChunks(chunks, minOffset = 0n) {
  const filtered = chunks.filter((c) => c.end > minOffset && c.end > c.beg);
  if (!filtered.length) return [];
  filtered.sort((a, b) => (a.beg < b.beg ? -1 : a.beg > b.beg ? 1 : 0));
  const merged = [{ beg: filtered[0].beg < minOffset ? minOffset : filtered[0].beg, end: filtered[0].end }];
  for (let i = 1; i < filtered.length; i++) {
    const cur = filtered[i];
    const beg = cur.beg < minOffset ? minOffset : cur.beg;
    const prev = merged[merged.length - 1];
    if (beg <= prev.end || splitVirtualOffset(beg).coffset === splitVirtualOffset(prev.end).coffset) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ beg, end: cur.end });
    }
  }
  return merged;
}

/** Match chromosome names across exact and `chr`-prefix aliases (`chr1` <-> `1`). */
export function sameChromName(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const na = a.startsWith('chr') ? a.slice(3) : a;
  const nb = b.startsWith('chr') ? b.slice(3) : b;
  return na === nb;
}

function resolveRefIndex(names, targetChrom) {
  const exact = names.indexOf(targetChrom);
  if (exact >= 0) return exact;
  const alt = targetChrom.startsWith('chr') ? targetChrom.slice(3) : `chr${targetChrom}`;
  return names.indexOf(alt);
}

function parseBinAndLinearIndex(view, offset, nRef) {
  let pos = offset;
  const refs = [];
  for (let r = 0; r < nRef; r++) {
    if (pos + 4 > view.byteLength) throw new GenomicsFormatError('Truncated index bin count.');
    const nBin = view.getInt32(pos, true);
    pos += 4;
    const bins = new Map();
    let pseudoStats = null;
    for (let b = 0; b < nBin; b++) {
      if (pos + 8 > view.byteLength) throw new GenomicsFormatError('Truncated index bin header.');
      const binId = view.getUint32(pos, true);
      const nChunk = view.getInt32(pos + 4, true);
      pos += 8;
      const chunks = [];
      for (let c = 0; c < nChunk; c++) {
        if (pos + 16 > view.byteLength) throw new GenomicsFormatError('Truncated index chunk.');
        const beg = view.getBigUint64(pos, true);
        const end = view.getBigUint64(pos + 8, true);
        pos += 16;
        chunks.push({ beg, end });
      }
      if (binId === 37450 && chunks.length >= 2) {
        pseudoStats = {
          mapped: Number(chunks[1].beg),
          unmapped: Number(chunks[1].end),
        };
      } else {
        bins.set(binId, chunks);
      }
    }
    if (pos + 4 > view.byteLength) throw new GenomicsFormatError('Truncated linear index count.');
    const nIntv = view.getInt32(pos, true);
    pos += 4;
    const ioff = new Array(nIntv);
    for (let i = 0; i < nIntv; i++) {
      if (pos + 8 > view.byteLength) throw new GenomicsFormatError('Truncated linear index offset.');
      ioff[i] = view.getBigUint64(pos, true);
      pos += 8;
    }
    refs.push({ bins, ioff, pseudoStats });
  }
  return { refs, nextPos: pos };
}

function collectOverlappingChunks(refIndex, start, end) {
  const overlappingBins = reg2bins(start, end);
  const rawChunks = [];
  for (const binId of overlappingBins) {
    const ch = refIndex.bins.get(binId);
    if (ch) {
      for (const c of ch) rawChunks.push(c);
    }
  }
  const linIdx = start >> 14;
  let minOffset = 0n;
  if (refIndex.ioff.length > 0) {
    const clampedIdx = Math.min(linIdx, refIndex.ioff.length - 1);
    minOffset = refIndex.ioff[clampedIdx] || 0n;
    if (minOffset === 0n) {
      for (let k = clampedIdx - 1; k >= 0; k--) {
        if (refIndex.ioff[k] > 0n) {
          minOffset = refIndex.ioff[k];
          break;
        }
      }
    }
  }
  return mergeVirtualChunks(rawChunks, minOffset);
}

// ============================================================================
// TABIX (.tbi) + BGZF VCF INDEXED READER & BUILDER
// ============================================================================

function parseVcfInfoEnd(infoStr, pos1) {
  if (!infoStr || infoStr === '.') return null;
  const m = /(?:^|;)END=(\d+)(?:;|$)/.exec(infoStr);
  if (!m) return null;
  const val = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(val) && val >= pos1 ? val : null;
}

/**
 * Extract `##contig=<ID=...,length=...>` bounds from the header blocks of a local BGZF `.vcf.gz` file
 * without decompressing the variant body.
 */
export async function parseVcfContigLengths(
  vcfSource,
  {
    signal,
    maxDecompressedBytes = Infinity,
    maxBlocks = 64,
    maxContigs = Infinity,
    onBytesRead = null,
    onTruncated = null,
  } = {},
) {
  const bounds = Object.create(null);
  const decoder = new TextDecoder('utf-8');
  let coff = 0;
  let carry = '';
  let totalDecompressed = 0;
  let contigCount = 0;
  let reachedEndOfHeader = false;
  try {
    for (let b = 0; b < maxBlocks; b++) {
      signal?.throwIfAborted();
      const blk = await readBgzfBlockAt(vcfSource, coff, {
        onInflated: (n) => {
          totalDecompressed += n;
          onBytesRead?.(totalDecompressed);
        },
      });
      if (!blk) {
        reachedEndOfHeader = true;
        break;
      }
      coff = blk.nextCoffset;
      if (!blk.isEmpty) {
        if (totalDecompressed > maxDecompressedBytes) {
          throw new GenomicsLimitError(`VCF header exceeds ${maxDecompressedBytes.toLocaleString()} B decompressed budget.`);
        }
        carry += decoder.decode(blk.data, { stream: true });
        const lines = carry.split(/\r?\n/);
        carry = lines.pop() ?? '';
        for (const line of lines) {
          if (line.startsWith('##contig=<')) {
            const idM = /\bID=([^,>]+)/.exec(line);
            const lenM = /\blength=(\d+)/.exec(line);
            if (idM && lenM) {
              const len = Number.parseInt(lenM[1], 10);
              if (Number.isSafeInteger(len) && len > 0) {
                if (!Object.hasOwn(bounds, idM[1])) {
                  contigCount += 1;
                  if (contigCount > maxContigs) {
                    throw new GenomicsLimitError(`VCF contig count exceeds ${maxContigs.toLocaleString()} limit.`);
                  }
                }
                bounds[idM[1]] = len;
              }
            }
          } else if (line.startsWith('#CHROM') || (line.length > 0 && !line.startsWith('#'))) {
            return { ...bounds };
          }
        }
      }
      if (blk.isAtFileEnd) {
        reachedEndOfHeader = true;
        break;
      }
    }
    if (!reachedEndOfHeader) {
      onTruncated?.();
    }
    return { ...bounds };
  } finally {
    onBytesRead?.(totalDecompressed);
  }
}

/** Parse a binary Tabix (`.tbi`) index file (BGZF/gzip compressed). */
export async function parseTabixIndex(tbiSource, { signal } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of streamDecodedChunks(tbiSource, { maxDecompressedBytes: 32 * 1024 * 1024, signal })) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  if (bytes.byteLength < 36 || bytes[0] !== 84 || bytes[1] !== 66 || bytes[2] !== 73 || bytes[3] !== 1) {
    throw new GenomicsFormatError('Invalid Tabix (.tbi) magic header (expected TBI\\1).');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nRef = view.getInt32(4, true);
  const format = view.getInt32(8, true);
  const colSeq = view.getInt32(12, true);
  const colBeg = view.getInt32(16, true);
  const colEnd = view.getInt32(20, true);
  const meta = view.getInt32(24, true);
  const skip = view.getInt32(28, true);
  const lNm = view.getInt32(32, true);
  const nameBytes = bytes.subarray(36, 36 + lNm);
  const names = new TextDecoder('utf-8').decode(nameBytes).split('\0').filter((s) => s.length > 0);
  if (names.length !== nRef) {
    throw new GenomicsFormatError(`Tabix sequence name count (${names.length}) does not match n_ref (${nRef}).`);
  }
  const { refs } = parseBinAndLinearIndex(view, 36 + lNm, nRef);
  return { nRef, format, colSeq, colBeg, colEnd, meta, skip, names, refs };
}

/**
 * Query a local BGZF-compressed VCF file via its `.tbi` index using `File.slice()` random access.
 * Honors symbolic variant `INFO/END`, stops cleanly at `maxRecords`, and reports `truncated`.
 */
export async function queryTabixVcf(vcfSource, tbiSource, {
  chrom,
  start,
  end,
  maxRecords = 20_000,
  signal,
} = {}) {
  const index = typeof tbiSource?.names === 'object' ? tbiSource : await parseTabixIndex(tbiSource, { signal });
  const refIdx = resolveRefIndex(index.names, chrom);
  if (refIdx < 0) {
    return { chrom, start, end, variants: [], totalInWindow: 0, truncated: false, bytesRead: 0, refs: index.names };
  }
  const chunks = collectOverlappingChunks(index.refs[refIdx], start, end);
  const variants = [];
  let totalInWindow = 0;
  let truncated = false;
  let bytesRead = 0;
  const targetName = index.names[refIdx];
  const seqCol = Math.max(0, (index.colSeq || 1) - 1);
  const begCol = Math.max(0, (index.colBeg || 2) - 1);
  const metaChar = index.meta > 0 ? String.fromCharCode(index.meta) : '#';

  for (const ch of chunks) {
    if (truncated) break;
    signal?.throwIfAborted();
    const chunkDecoder = new TextDecoder('utf-8');
    let carry = '';
    let stopChunk = false;
    const processLine = (line) => {
      if (!line || line.startsWith(metaChar)) return false;
      const cols = line.split('\t');
      if (cols.length < 8) return false;
      if (cols[seqCol] !== targetName) return false;
      const pos1 = Number.parseInt(cols[begCol], 10);
      if (!Number.isFinite(pos1) || pos1 < 1) return false;
      const ref = cols[3];
      const pos0 = pos1 - 1;
      const infoEnd = parseVcfInfoEnd(cols[7], pos1);
      const refEnd = Math.max(pos0 + Math.max(1, ref.length), infoEnd ?? 0);
      if (pos0 >= end) {
        stopChunk = true;
        return true;
      }
      if (refEnd <= start) return false;
      totalInWindow += 1;
      if (variants.length < maxRecords) {
        const qualNum = cols[5] === '.' ? null : Number(cols[5]);
        variants.push({
          chrom: cols[seqCol],
          start: pos0,
          end: refEnd,
          pos: pos1,
          id: cols[2] === '.' ? '' : cols[2],
          ref,
          alt: cols[4],
          qual: Number.isFinite(qualNum) ? qualNum : null,
          filter: cols[6],
          info: cols[7],
          name: `${cols[2] !== '.' ? cols[2] : `${cols[seqCol]}:${pos1}`} ${ref}>${cols[4]}`,
          strand: '.',
        });
        return false;
      }
      truncated = true;
      stopChunk = true;
      return true;
    };

    for await (const piece of streamBgzfVirtualSpan(vcfSource, ch.beg, ch.end, { signal })) {
      bytesRead += piece.bytesRead;
      if (!piece.bytes.byteLength) continue;
      carry += chunkDecoder.decode(piece.bytes, { stream: true });
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (processLine(line)) break;
      }
      if (stopChunk) break;
    }
    if (!stopChunk) {
      carry += chunkDecoder.decode();
      if (carry) processLine(carry);
    }
  }
  return { chrom: targetName, start, end, variants, totalInWindow, truncated, bytesRead, refs: index.names };
}

/**
 * Build a spec-compliant BGZF-compressed `.vcf.gz` and matching binary `.tbi` index
 * from sorted VCF text, accurately tracking multi-block virtual offsets and `INFO/END`.
 */
export function buildTabixVcfAndIndex(vcfText, { blockBytes = 16384 } = {}) {
  const encoder = new TextEncoder();
  const lines = String(vcfText).split(/\r?\n/);
  const writer = new BgzfStreamWriter(blockBytes);

  const headerLines = [];
  const dataLines = [];
  for (const raw of lines) {
    if (!raw) continue;
    if (raw.startsWith('#')) headerLines.push(`${raw}\n`);
    else dataLines.push(`${raw}\n`);
  }

  if (headerLines.length > 0) {
    writer.writeRecord(encoder.encode(headerLines.join('')));
    writer.flushBlock();
  }

  const refOrder = [];
  const refRecords = new Map();

  for (const line of dataLines) {
    const cols = line.trimEnd().split('\t');
    const chrom = cols[0];
    const pos1 = Number.parseInt(cols[1], 10);
    const pos0 = pos1 - 1;
    const infoEnd = parseVcfInfoEnd(cols[7], pos1);
    const end = Math.max(pos0 + Math.max(1, (cols[3] || 'N').length), infoEnd ?? 0);
    const { vBeg, vEnd } = writer.writeRecord(encoder.encode(line));
    if (!refRecords.has(chrom)) {
      refOrder.push(chrom);
      refRecords.set(chrom, []);
    }
    refRecords.get(chrom).push({ beg: pos0, end, vBeg, vEnd });
  }

  const vcfGzBytes = writer.finish();

  const nameRaw = encoder.encode(`${refOrder.join('\0')}\0`);
  const parts = [];
  const hdr = new ArrayBuffer(36);
  const hv = new DataView(hdr);
  hv.setUint8(0, 84);
  hv.setUint8(1, 66);
  hv.setUint8(2, 73);
  hv.setUint8(3, 1);
  hv.setInt32(4, refOrder.length, true);
  hv.setInt32(8, 2, true); // VCF format = 2
  hv.setInt32(12, 1, true); // col_seq = 1
  hv.setInt32(16, 2, true); // col_beg = 2
  hv.setInt32(20, 0, true); // col_end = 0
  hv.setInt32(24, 35, true); // '#'
  hv.setInt32(28, 0, true); // skip = 0
  hv.setInt32(32, nameRaw.byteLength, true);
  parts.push(new Uint8Array(hdr), nameRaw);

  for (const chrom of refOrder) {
    const recs = refRecords.get(chrom);
    const binMap = new Map();
    let maxWin = 0;
    for (const rec of recs) {
      const bin = reg2bin(rec.beg, rec.end);
      if (!binMap.has(bin)) binMap.set(bin, []);
      binMap.get(bin).push({ beg: rec.vBeg, end: rec.vEnd });
      maxWin = Math.max(maxWin, (rec.end - 1) >> 14);
    }
    const ioff = new Array(maxWin + 1).fill(0n);
    for (const rec of recs) {
      const wStart = rec.beg >> 14;
      const wEnd = (rec.end - 1) >> 14;
      for (let w = wStart; w <= wEnd; w++) {
        if (ioff[w] === 0n || rec.vBeg < ioff[w]) ioff[w] = rec.vBeg;
      }
    }
    const mergedBins = [];
    for (const [binId, chs] of binMap.entries()) {
      mergedBins.push([binId, mergeVirtualChunks(chs, 0n)]);
    }
    const refBufSize = 4 + mergedBins.reduce((s, [, chs]) => s + 8 + chs.length * 16, 0) + 4 + ioff.length * 8;
    const refBuf = new ArrayBuffer(refBufSize);
    const rv = new DataView(refBuf);
    let rp = 0;
    rv.setInt32(rp, mergedBins.length, true);
    rp += 4;
    for (const [binId, chs] of mergedBins) {
      rv.setUint32(rp, binId, true);
      rv.setInt32(rp + 4, chs.length, true);
      rp += 8;
      for (const ch of chs) {
        rv.setBigUint64(rp, ch.beg, true);
        rv.setBigUint64(rp + 8, ch.end, true);
        rp += 16;
      }
    }
    rv.setInt32(rp, ioff.length, true);
    rp += 4;
    for (const offVal of ioff) {
      rv.setBigUint64(rp, offVal, true);
      rp += 8;
    }
    parts.push(new Uint8Array(refBuf));
  }

  let tbiRawLen = 0;
  for (const p of parts) tbiRawLen += p.byteLength;
  const tbiRaw = new Uint8Array(tbiRawLen);
  let tp = 0;
  for (const p of parts) {
    tbiRaw.set(p, tp);
    tp += p.byteLength;
  }
  const tbiBytes = encodeBgzf(tbiRaw);
  return { vcfGzBytes, tbiBytes };
}

// ============================================================================
// BIGWIG (UCSC BBI v4) BINARY READER & BUILDER
// ============================================================================

/** Parse a UCSC BigWig (`.bw`/`.bigwig`) header, chromosome B+ tree, and totalSummary via `File.slice()`. */
export async function parseBigWigHeader(
  bwSource,
  {
    signal,
    maxBytesRead = Infinity,
    maxNodes = 10_000,
    maxChroms = Infinity,
    onBytesRead = null,
  } = {},
) {
  signal?.throwIfAborted();
  const sourceTotal = getSourceSize(bwSource);
  let bytesRead = 0;

  async function readHeaderSlice(start, end) {
    const s = Math.max(0, Math.min(sourceTotal, Math.floor(start)));
    const e = Math.max(s, Math.min(sourceTotal, Math.floor(end)));
    if (bytesRead + (e - s) > maxBytesRead) {
      throw new GenomicsLimitError(`BigWig header read exceeds ${maxBytesRead.toLocaleString()} B budget.`);
    }
    const slice = await readSourceSlice(bwSource, s, e);
    bytesRead += slice.byteLength;
    onBytesRead?.(bytesRead);
    if (bytesRead > maxBytesRead) {
      throw new GenomicsLimitError(`BigWig header read exceeds ${maxBytesRead.toLocaleString()} B budget.`);
    }
    return slice;
  }

  const hdrBytes = await readHeaderSlice(0, 64);
  if (hdrBytes.byteLength < 64) {
    throw new GenomicsFormatError('Truncated BigWig header (< 64 bytes).');
  }
  const hv = new DataView(hdrBytes.buffer, hdrBytes.byteOffset, hdrBytes.byteLength);
  let littleEndian = true;
  if (hv.getUint32(0, true) === BIGWIG_MAGIC_LE) {
    littleEndian = true;
  } else if (hv.getUint32(0, false) === BIGWIG_MAGIC_LE) {
    littleEndian = false;
  } else {
    throw new GenomicsFormatError('Invalid BigWig magic number (expected UCSC BBI 0x888FFC26).');
  }

  const version = hv.getUint16(4, littleEndian);
  const zoomLevels = hv.getUint16(6, littleEndian);
  const chromosomeTreeOffset = Number(hv.getBigUint64(8, littleEndian));
  const fullDataOffset = Number(hv.getBigUint64(16, littleEndian));
  const fullIndexOffset = Number(hv.getBigUint64(24, littleEndian));
  const totalSummaryOffset = Number(hv.getBigUint64(44, littleEndian));
  const uncompressBufSize = hv.getUint32(52, littleEndian);
  if (uncompressBufSize > MAX_BIGWIG_BLOCK_UNCOMPRESSED) {
    throw new GenomicsLimitError(`BigWig uncompressBufSize (${uncompressBufSize.toLocaleString()} B) exceeds safety limit.`);
  }

  let totalSummary = null;
  if (totalSummaryOffset > 0) {
    const sumBytes = await readHeaderSlice(totalSummaryOffset, totalSummaryOffset + 40);
    if (sumBytes.byteLength >= 40) {
      const sv = new DataView(sumBytes.buffer, sumBytes.byteOffset, sumBytes.byteLength);
      totalSummary = {
        basesCovered: Number(sv.getBigUint64(0, littleEndian)),
        minVal: sv.getFloat64(8, littleEndian),
        maxVal: sv.getFloat64(16, littleEndian),
        sumData: sv.getFloat64(24, littleEndian),
        sumSquares: sv.getFloat64(32, littleEndian),
      };
    }
  }

  const bpHdrBytes = await readHeaderSlice(chromosomeTreeOffset, chromosomeTreeOffset + 32);
  if (bpHdrBytes.byteLength < 32) {
    throw new GenomicsFormatError('Truncated BigWig B+ tree header.');
  }
  const bpv = new DataView(bpHdrBytes.buffer, bpHdrBytes.byteOffset, bpHdrBytes.byteLength);
  if (bpv.getUint32(0, littleEndian) !== BPTREE_MAGIC_LE) {
    throw new GenomicsFormatError('Invalid BigWig B+ tree magic.');
  }
  const keySize = bpv.getUint32(8, littleEndian);
  const valSize = bpv.getUint32(12, littleEndian);
  if (keySize === 0 || keySize > 4096 || valSize < 8 || valSize > 64) {
    throw new GenomicsFormatError(`Invalid BigWig B+ tree keySize (${keySize}) or valSize (${valSize}).`);
  }
  const chromMap = Object.create(null);
  const chromBounds = Object.create(null);
  const chroms = [];
  const decoder = new TextDecoder('utf-8');

  const nodeStack = [chromosomeTreeOffset + 32];
  let visited = 0;
  while (nodeStack.length) {
    signal?.throwIfAborted();
    if (++visited > maxNodes) {
      if (maxNodes < 10_000) {
        throw new GenomicsLimitError(`BigWig B+ tree traversal exceeded ${maxNodes.toLocaleString()} node budget.`);
      }
      throw new GenomicsFormatError('BigWig B+ tree traversal exceeded node safety limit.');
    }
    const nodeOff = nodeStack.pop();
    const nh = await readHeaderSlice(nodeOff, nodeOff + 4);
    if (nh.byteLength < 4) throw new GenomicsFormatError('Truncated BigWig B+ tree node.');
    const isLeaf = nh[0] !== 0;
    const count = new DataView(nh.buffer, nh.byteOffset, 4).getUint16(2, littleEndian);
    if (isLeaf && chroms.length + count > maxChroms) {
      throw new GenomicsLimitError(`BigWig chromosome count exceeds ${maxChroms.toLocaleString()} limit.`);
    }
    const itemSize = isLeaf ? (keySize + valSize) : (keySize + 8);
    const body = await readHeaderSlice(nodeOff + 4, nodeOff + 4 + count * itemSize);
    if (body.byteLength < count * itemSize) throw new GenomicsFormatError('Truncated BigWig B+ tree node body.');
    const bv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    for (let i = 0; i < count; i++) {
      const base = i * itemSize;
      if (isLeaf) {
        let endKey = base;
        while (endKey < base + keySize && body[endKey] !== 0) endKey += 1;
        const name = decoder.decode(body.subarray(base, endKey));
        const chromId = bv.getUint32(base + keySize, littleEndian);
        const chromSize = bv.getUint32(base + keySize + 4, littleEndian);
        chromMap[name] = { id: chromId, size: chromSize };
        chromBounds[name] = chromSize;
        chroms.push(name);
        if (chroms.length > maxChroms) {
          throw new GenomicsLimitError(`BigWig chromosome count exceeds ${maxChroms.toLocaleString()} limit.`);
        }
      } else {
        const childOff = Number(bv.getBigUint64(base + keySize, littleEndian));
        nodeStack.push(childOff);
      }
    }
  }

  return {
    version,
    zoomLevels,
    littleEndian,
    chromosomeTreeOffset,
    fullDataOffset,
    fullIndexOffset,
    uncompressBufSize,
    totalSummary,
    chroms,
    chromMap,
    chromBounds,
    bytesRead,
  };
}

function rtreeOverlaps(startChrom, startBase, endChrom, endBase, targetId, qStart, qEnd) {
  if (endChrom < targetId || startChrom > targetId) return false;
  if (endChrom === targetId && endBase <= qStart) return false;
  if (startChrom === targetId && startBase >= qEnd) return false;
  return true;
}

/** Query a local BigWig (`.bw`/`.bigwig`) file over `[start, end)` via bounded R-tree `File.slice()` random access. */
export async function queryBigWig(bwSource, {
  chrom,
  start,
  end,
  header = null,
  maxIntervals = 100_000,
  signal,
} = {}) {
  const hdr = header || await parseBigWigHeader(bwSource, { signal });
  const le = hdr.littleEndian;
  const resolvedName = Object.hasOwn(hdr.chromMap, chrom)
    ? chrom
    : (Object.hasOwn(hdr.chromMap, chrom.startsWith('chr') ? chrom.slice(3) : `chr${chrom}`)
      ? (chrom.startsWith('chr') ? chrom.slice(3) : `chr${chrom}`)
      : null);
  if (!resolvedName) {
    return { chrom, start, end, intervals: [], minVal: 0, maxVal: 0, totalSummary: hdr.totalSummary, chromBounds: hdr.chromBounds, truncated: false, bytesRead: 0 };
  }
  const { id: targetId } = hdr.chromMap[resolvedName];

  const rtHdr = await readSourceSlice(bwSource, hdr.fullIndexOffset, hdr.fullIndexOffset + 48);
  if (rtHdr.byteLength < 48) throw new GenomicsFormatError('Truncated BigWig R-tree header.');
  const rtv = new DataView(rtHdr.buffer, rtHdr.byteOffset, rtHdr.byteLength);
  if (rtv.getUint32(0, le) !== RTREE_MAGIC_LE) {
    throw new GenomicsFormatError('Invalid BigWig R-tree magic.');
  }

  let bytesRead = 48;
  const dataBlocks = [];
  const stack = [hdr.fullIndexOffset + 48];
  let visited = 0;

  while (stack.length) {
    signal?.throwIfAborted();
    if (++visited > 20_000) throw new GenomicsFormatError('BigWig R-tree traversal exceeded node limit.');
    const nodeOff = stack.pop();
    const nh = await readSourceSlice(bwSource, nodeOff, nodeOff + 4);
    if (nh.byteLength < 4) throw new GenomicsFormatError('Truncated BigWig R-tree node.');
    bytesRead += nh.byteLength;
    const isLeaf = nh[0] !== 0;
    const count = new DataView(nh.buffer, nh.byteOffset, 4).getUint16(2, le);
    const entrySize = isLeaf ? 32 : 24;
    const body = await readSourceSlice(bwSource, nodeOff + 4, nodeOff + 4 + count * entrySize);
    if (body.byteLength < count * entrySize) throw new GenomicsFormatError('Truncated BigWig R-tree body.');
    bytesRead += body.byteLength;
    const bv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    for (let i = 0; i < count; i++) {
      const b = i * entrySize;
      const startChrom = bv.getUint32(b, le);
      const startBase = bv.getUint32(b + 4, le);
      const endChrom = bv.getUint32(b + 8, le);
      const endBase = bv.getUint32(b + 12, le);
      if (!rtreeOverlaps(startChrom, startBase, endChrom, endBase, targetId, start, end)) continue;
      if (isLeaf) {
        const dataOffset = Number(bv.getBigUint64(b + 16, le));
        const dataSize = Number(bv.getBigUint64(b + 24, le));
        if (dataSize > MAX_BIGWIG_BLOCK_COMPRESSED) {
          throw new GenomicsLimitError(`BigWig data block (${dataSize.toLocaleString()} B) exceeds safety limit.`);
        }
        dataBlocks.push({ dataOffset, dataSize });
      } else {
        stack.push(Number(bv.getBigUint64(b + 16, le)));
      }
    }
  }

  dataBlocks.sort((a, b) => a.dataOffset - b.dataOffset);
  const intervals = [];
  let minVal = Infinity;
  let maxVal = -Infinity;
  let truncated = false;
  const maxBlockOut = Math.min(MAX_BIGWIG_BLOCK_UNCOMPRESSED, Math.max(hdr.uncompressBufSize || 0, 16 * 1024 * 1024));

  for (const blk of dataBlocks) {
    if (truncated) break;
    signal?.throwIfAborted();
    const raw = await readSourceSlice(bwSource, blk.dataOffset, blk.dataOffset + blk.dataSize);
    bytesRead += raw.byteLength;
    const payload = hdr.uncompressBufSize > 0 ? unzlibBounded(raw, maxBlockOut) : raw;
    if (payload.byteLength < 24) continue;
    const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const secChromId = pv.getUint32(0, le);
    if (secChromId !== targetId) continue;
    const secStart = pv.getUint32(4, le);
    const itemStep = pv.getUint32(12, le);
    const itemSpan = pv.getUint32(16, le);
    const secType = payload[20];
    const itemCount = pv.getUint16(22, le);

    let p = 24;
    for (let i = 0; i < itemCount; i++) {
      let s;
      let e;
      let val;
      if (secType === 1) {
        if (p + 12 > payload.byteLength) break;
        s = pv.getUint32(p, le);
        e = pv.getUint32(p + 4, le);
        val = pv.getFloat32(p + 8, le);
        p += 12;
      } else if (secType === 2) {
        if (p + 8 > payload.byteLength) break;
        s = pv.getUint32(p, le);
        e = s + itemSpan;
        val = pv.getFloat32(p + 4, le);
        p += 8;
      } else if (secType === 3) {
        if (p + 4 > payload.byteLength) break;
        s = secStart + i * itemStep;
        e = s + itemSpan;
        val = pv.getFloat32(p, le);
        p += 4;
      } else {
        throw new GenomicsFormatError(`Unsupported BigWig section type (${secType}).`);
      }
      if (e <= start || s >= end || !Number.isFinite(val)) continue;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
      if (intervals.length < maxIntervals) {
        intervals.push({ chrom: resolvedName, start: s, end: e, value: val });
      } else {
        truncated = true;
        break;
      }
    }
  }

  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  return {
    chrom: resolvedName,
    start,
    end,
    intervals,
    minVal: Number.isFinite(minVal) ? minVal : 0,
    maxVal: Number.isFinite(maxVal) ? maxVal : 0,
    totalSummary: hdr.totalSummary,
    chromBounds: hdr.chromBounds,
    truncated,
    bytesRead,
  };
}

/**
 * Build a spec-compliant little-endian UCSC BigWig v4 binary file (8-byte section count + trailing magic)
 * from chromosome sizes and bedGraph intervals.
 */
export function buildBigWigBytes(chromSizes, intervals, { itemsPerBlock = 256 } = {}) {
  const encoder = new TextEncoder();
  const chromEntries = Object.entries(chromSizes).sort(([a], [b]) => a.localeCompare(b));
  const chromIdMap = new Map(chromEntries.map(([name], idx) => [name, idx]));
  const keySize = Math.max(8, ...chromEntries.map(([name]) => encoder.encode(name).byteLength + 1));

  const sorted = intervals
    .filter((iv) => chromIdMap.has(iv.chrom) && iv.end > iv.start && Number.isFinite(iv.value))
    .map((iv) => ({ chromId: chromIdMap.get(iv.chrom), start: iv.start, end: iv.end, value: iv.value }))
    .sort((a, b) => a.chromId - b.chromId || a.start - b.start);

  let basesCovered = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;
  let sumData = 0;
  let sumSquares = 0;
  for (const iv of sorted) {
    const bp = iv.end - iv.start;
    basesCovered += bp;
    if (iv.value < minVal) minVal = iv.value;
    if (iv.value > maxVal) maxVal = iv.value;
    sumData += iv.value * bp;
    sumSquares += iv.value * iv.value * bp;
  }
  if (!sorted.length) { minVal = 0; maxVal = 0; }

  const totalSummaryOffset = 64;
  const chromosomeTreeOffset = 104;

  const bpSize = 32 + 4 + chromEntries.length * (keySize + 8);
  const bpBuf = new Uint8Array(bpSize);
  const bpv = new DataView(bpBuf.buffer);
  bpv.setUint32(0, BPTREE_MAGIC_LE, true);
  bpv.setUint32(4, Math.max(1, chromEntries.length), true);
  bpv.setUint32(8, keySize, true);
  bpv.setUint32(12, 8, true);
  bpv.setBigUint64(16, BigInt(chromEntries.length), true);
  bpBuf[32] = 1;
  bpv.setUint16(34, chromEntries.length, true);
  let bpPos = 36;
  for (const [name, size] of chromEntries) {
    const nb = encoder.encode(name);
    bpBuf.set(nb, bpPos);
    bpv.setUint32(bpPos + keySize, chromIdMap.get(name), true);
    bpv.setUint32(bpPos + keySize + 4, size, true);
    bpPos += keySize + 8;
  }

  // UCSC bwgCreate.c writes an 8-byte uint64 section count before the compressed data blocks
  const fullDataOffset = chromosomeTreeOffset + bpSize;
  const compressedSections = [];
  let maxUncompressed = 0;
  let curOffset = fullDataOffset + 8;
  let i = 0;
  while (i < sorted.length) {
    const cid = sorted[i].chromId;
    const chunk = [];
    while (i < sorted.length && sorted[i].chromId === cid && chunk.length < itemsPerBlock) {
      chunk.push(sorted[i++]);
    }
    const rawLen = 24 + chunk.length * 12;
    if (rawLen > maxUncompressed) maxUncompressed = rawLen;
    const raw = new Uint8Array(rawLen);
    const rv = new DataView(raw.buffer);
    const secStart = chunk[0].start;
    const secEnd = chunk[chunk.length - 1].end;
    rv.setUint32(0, cid, true);
    rv.setUint32(4, secStart, true);
    rv.setUint32(8, secEnd, true);
    rv.setUint32(12, 0, true);
    rv.setUint32(16, 0, true);
    raw[20] = 1;
    raw[21] = 0;
    rv.setUint16(22, chunk.length, true);
    let p = 24;
    for (const iv of chunk) {
      rv.setUint32(p, iv.start, true);
      rv.setUint32(p + 4, iv.end, true);
      rv.setFloat32(p + 8, iv.value, true);
      p += 12;
    }
    const comp = zlibSync(raw);
    compressedSections.push({
      chromId: cid,
      start: secStart,
      end: secEnd,
      offset: curOffset,
      size: comp.byteLength,
      bytes: comp,
    });
    curOffset += comp.byteLength;
  }

  const fullIndexOffset = curOffset;
  const rtSize = 48 + 4 + compressedSections.length * 32;
  const rtBuf = new Uint8Array(rtSize);
  const rtv = new DataView(rtBuf.buffer);
  rtv.setUint32(0, RTREE_MAGIC_LE, true);
  rtv.setUint32(4, Math.max(1, compressedSections.length), true);
  rtv.setBigUint64(8, BigInt(compressedSections.length), true);
  if (compressedSections.length) {
    rtv.setUint32(16, compressedSections[0].chromId, true);
    rtv.setUint32(20, compressedSections[0].start, true);
    rtv.setUint32(24, compressedSections[compressedSections.length - 1].chromId, true);
    rtv.setUint32(28, compressedSections[compressedSections.length - 1].end, true);
  }
  rtv.setBigUint64(32, BigInt(fullIndexOffset), true);
  rtv.setUint32(40, itemsPerBlock, true);
  rtBuf[48] = 1;
  rtv.setUint16(50, compressedSections.length, true);
  let rp = 52;
  for (const sec of compressedSections) {
    rtv.setUint32(rp, sec.chromId, true);
    rtv.setUint32(rp + 4, sec.start, true);
    rtv.setUint32(rp + 8, sec.chromId, true);
    rtv.setUint32(rp + 12, sec.end, true);
    rtv.setBigUint64(rp + 16, BigInt(sec.offset), true);
    rtv.setBigUint64(rp + 24, BigInt(sec.size), true);
    rp += 32;
  }

  // Reserve 4 bytes at EOF for the trailing UCSC BigWig magic signature
  const totalBytes = fullIndexOffset + rtSize + 4;
  const out = new Uint8Array(totalBytes);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, BIGWIG_MAGIC_LE, true);
  ov.setUint16(4, 4, true);
  ov.setUint16(6, 0, true);
  ov.setBigUint64(8, BigInt(chromosomeTreeOffset), true);
  ov.setBigUint64(16, BigInt(fullDataOffset), true);
  ov.setBigUint64(24, BigInt(fullIndexOffset), true);
  ov.setUint16(32, 0, true);
  ov.setUint16(34, 0, true);
  ov.setBigUint64(36, 0n, true);
  ov.setBigUint64(44, BigInt(totalSummaryOffset), true);
  ov.setUint32(52, maxUncompressed, true);
  ov.setBigUint64(56, 0n, true);
  ov.setBigUint64(64, BigInt(basesCovered), true);
  ov.setFloat64(72, minVal, true);
  ov.setFloat64(80, maxVal, true);
  ov.setFloat64(88, sumData, true);
  ov.setFloat64(96, sumSquares, true);
  out.set(bpBuf, chromosomeTreeOffset);
  ov.setBigUint64(fullDataOffset, BigInt(compressedSections.length), true);
  for (const sec of compressedSections) out.set(sec.bytes, sec.offset);
  out.set(rtBuf, fullIndexOffset);
  ov.setUint32(totalBytes - 4, BIGWIG_MAGIC_LE, true);
  return out;
}

// ============================================================================
// BAM + BAI BINARY READER, COVERAGE QC PIPELINE, AND BUILDER
// ============================================================================

const BAM_SEQ_ALPHABET = '=ACMGRSVTWYHKDBN';

/** Parse a binary BAM header (`BAM\x01`, SAM header text, and reference dictionary). */
export async function parseBamHeader(
  bamSource,
  {
    signal,
    maxDecompressedBytes = Infinity,
    maxHeaderBytes = 32 * 1024 * 1024,
    maxRefs = 2_000_000,
    maxBlocks = 1024,
    onBytesRead = null,
  } = {},
) {
  let coff = 0;
  let buf = new Uint8Array(0);
  let bufLen = 0;
  let blocksRead = 0;
  let totalDecompressed = 0;
  const decoder = new TextDecoder('utf-8');

  async function ensureBytes(needed) {
    while (bufLen < needed) {
      signal?.throwIfAborted();
      if (++blocksRead > maxBlocks) {
        if (maxBlocks < 1024) {
          throw new GenomicsLimitError(`BAM header exceeds ${maxBlocks} BGZF block budget.`);
        }
        throw new GenomicsFormatError('BAM header exceeds 1024 BGZF blocks.');
      }
      const blk = await readBgzfBlockAt(bamSource, coff, {
        onInflated: (n) => {
          totalDecompressed += n;
          onBytesRead?.(totalDecompressed);
        },
      });
      if (!blk) throw new GenomicsFormatError('Truncated BAM header.');
      coff = blk.nextCoffset;
      if (!blk.isEmpty) {
        if (totalDecompressed > maxDecompressedBytes) {
          throw new GenomicsLimitError(`BAM header exceeds ${maxDecompressedBytes.toLocaleString()} B decompressed budget.`);
        }
        if (bufLen + blk.data.byteLength > buf.byteLength) {
          let nextCap = Math.max(65536, buf.byteLength || 0);
          while (nextCap < bufLen + blk.data.byteLength) nextCap *= 2;
          const grown = new Uint8Array(nextCap);
          if (bufLen > 0) grown.set(buf.subarray(0, bufLen), 0);
          buf = grown;
        }
        buf.set(blk.data, bufLen);
        bufLen += blk.data.byteLength;
      }
      if (blk.isAtFileEnd && bufLen < needed) {
        throw new GenomicsFormatError('Truncated BAM header.');
      }
    }
  }

  await ensureBytes(8);
  if (buf[0] !== 66 || buf[1] !== 65 || buf[2] !== 77 || buf[3] !== 1) {
    throw new GenomicsFormatError('Invalid BAM magic header (expected BAM\\1).');
  }
  const lText = new DataView(buf.buffer, buf.byteOffset, bufLen).getUint32(4, true);
  if (lText > maxHeaderBytes) {
    const label = maxHeaderBytes === 32 * 1024 * 1024 ? '32 MiB' : `${maxHeaderBytes.toLocaleString()} B`;
    throw new GenomicsLimitError(`BAM SAM header exceeds ${label} limit.`);
  }
  if (8 + lText + 4 > maxDecompressedBytes) {
    throw new GenomicsLimitError(`BAM header exceeds ${maxDecompressedBytes.toLocaleString()} B decompressed budget.`);
  }
  await ensureBytes(8 + lText + 4);
  const headerText = decoder.decode(buf.subarray(8, 8 + lText));
  let pos = 8 + lText;
  const nRef = new DataView(buf.buffer, buf.byteOffset, bufLen).getInt32(pos, true);
  pos += 4;
  if (nRef < 0 || nRef > 2_000_000) throw new GenomicsFormatError(`Invalid BAM reference count (${nRef}).`);
  if (nRef > maxRefs) {
    throw new GenomicsLimitError(`BAM reference count (${nRef.toLocaleString()}) exceeds ${maxRefs.toLocaleString()} limit.`);
  }

  const refs = [];
  const chromBounds = Object.create(null);
  for (let i = 0; i < nRef; i++) {
    await ensureBytes(pos + 4);
    const lName = new DataView(buf.buffer, buf.byteOffset, bufLen).getUint32(pos, true);
    pos += 4;
    if (pos + lName + 4 > maxDecompressedBytes) {
      throw new GenomicsLimitError(`BAM header exceeds ${maxDecompressedBytes.toLocaleString()} B decompressed budget.`);
    }
    await ensureBytes(pos + lName + 4);
    const name = decoder.decode(buf.subarray(pos, pos + lName)).replace(/\0+$/, '');
    pos += lName;
    const length = new DataView(buf.buffer, buf.byteOffset, bufLen).getUint32(pos, true);
    pos += 4;
    refs.push({ id: i, name, length });
    chromBounds[name] = length;
  }

  return {
    headerText,
    refs,
    refNames: refs.map((r) => r.name),
    chromBounds,
    headerEndUncompressedOffset: pos,
    nextBlockCoffset: coff,
    trailingBytes: buf.subarray(pos, bufLen),
    decompressedBytes: totalDecompressed,
  };
}

/** Parse a raw binary BAI (`.bai`) index file. */
export async function parseBaiIndex(baiSource) {
  const bytes = await readAllRawBytes(baiSource, 64 * 1024 * 1024);
  if (bytes.byteLength < 8 || bytes[0] !== 66 || bytes[1] !== 65 || bytes[2] !== 73 || bytes[3] !== 1) {
    throw new GenomicsFormatError('Invalid BAI magic header (expected BAI\\1).');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nRef = view.getInt32(4, true);
  const { refs, nextPos } = parseBinAndLinearIndex(view, 8, nRef);
  let unplacedUnmapped = null;
  if (nextPos + 8 <= view.byteLength) {
    unplacedUnmapped = Number(view.getBigUint64(nextPos, true));
  }
  return { nRef, refs, unplacedUnmapped };
}

function decodeBamRecordFromView(bytes, view, offset, refs) {
  if (offset + 4 > bytes.byteLength) return null;
  const blockSize = view.getUint32(offset, true);
  if (blockSize < 32 || blockSize > 64 * 1024 * 1024) {
    throw new GenomicsFormatError(`Invalid BAM record block_size (${blockSize}).`);
  }
  if (offset + 4 + blockSize > bytes.byteLength) return null;
  const base = offset + 4;
  const refId = view.getInt32(base, true);
  const pos = view.getInt32(base + 4, true);
  const lReadName = bytes[base + 8];
  const mapq = bytes[base + 9];
  const nCigarOp = view.getUint16(base + 12, true);
  const flag = view.getUint16(base + 14, true);
  const lSeq = view.getInt32(base + 16, true);
  const nextRefId = view.getInt32(base + 20, true);
  const nextPos = view.getInt32(base + 24, true);
  const tlen = view.getInt32(base + 28, true);

  if (lReadName < 1 || lSeq < 0) {
    throw new GenomicsFormatError(`Malformed BAM record header (l_read_name=${lReadName}, l_seq=${lSeq}).`);
  }
  const minRequired = 32 + lReadName + nCigarOp * 4 + Math.ceil(lSeq / 2) + lSeq;
  if (minRequired > blockSize) {
    throw new GenomicsFormatError(`Malformed BAM record: CIGAR/SEQ payload (${minRequired} B) exceeds block_size (${blockSize} B).`);
  }

  let p = base + 32;
  const readName = new TextDecoder('ascii').decode(bytes.subarray(p, p + Math.max(0, lReadName - 1)));
  p += lReadName;

  const alignedBlocks = [];
  let refCursor = pos;
  for (let c = 0; c < nCigarOp; c++) {
    const word = view.getUint32(p, true);
    p += 4;
    const op = word & 0x0f;
    const len = word >>> 4;
    if (op === 0 || op === 7 || op === 8) {
      if (len > 0) alignedBlocks.push([refCursor, refCursor + len]);
      refCursor += len;
    } else if (op === 2 || op === 3) {
      refCursor += len;
    }
  }
  const end = Math.max(pos + 1, refCursor);

  return {
    nextOffset: offset + 4 + blockSize,
    refId,
    chrom: refId >= 0 && refId < refs.length ? refs[refId].name : '*',
    start: pos,
    end,
    mapq,
    flag,
    lSeq,
    nextRefId,
    nextPos,
    tlen,
    name: readName,
    strand: (flag & 0x10) ? '-' : '+',
    alignedBlocks,
  };
}

async function* iterateAllBamRecords(bamSource, header, { signal } = {}) {
  let carry = header.trailingBytes;
  let coff = header.nextBlockCoffset;
  while (true) {
    signal?.throwIfAborted();
    let offset = 0;
    const view = new DataView(carry.buffer, carry.byteOffset, carry.byteLength);
    while (offset + 4 <= carry.byteLength) {
      const rec = decodeBamRecordFromView(carry, view, offset, header.refs);
      if (!rec) break;
      yield rec;
      offset = rec.nextOffset;
    }
    carry = carry.subarray(offset);
    const blk = await readBgzfBlockAt(bamSource, coff);
    if (!blk) break;
    coff = blk.nextCoffset;
    if (!blk.isEmpty) {
      const merged = new Uint8Array(carry.byteLength + blk.data.byteLength);
      merged.set(carry, 0);
      merged.set(blk.data, carry.byteLength);
      carry = merged;
    }
    if (blk.isAtFileEnd) {
      // Drain any remaining complete records from the final block
      let finalOffset = 0;
      const finalView = new DataView(carry.buffer, carry.byteOffset, carry.byteLength);
      while (finalOffset + 4 <= carry.byteLength) {
        const rec = decodeBamRecordFromView(carry, finalView, finalOffset, header.refs);
        if (!rec) break;
        yield rec;
        finalOffset = rec.nextOffset;
      }
      carry = carry.subarray(finalOffset);
      break;
    }
  }
  if (carry.byteLength > 0) {
    throw new GenomicsFormatError(`Truncated BAM alignment record at end of stream (${carry.byteLength} trailing bytes).`);
  }
}

/** Query aligned reads overlapping `{ chrom, start, end }` from a local BAM (+ optional BAI) file. */
export async function queryBamRegion(bamSource, baiSource, {
  chrom,
  start,
  end,
  minMapq = 0,
  excludeFlags = 0x704,
  maxReads = 50_000,
  header = null,
  signal,
} = {}) {
  const hdr = header || await parseBamHeader(bamSource, { signal });
  const refIdx = resolveRefIndex(hdr.refNames, chrom);
  if (refIdx < 0) {
    return { chrom, start, end, reads: [], totalMatching: 0, truncated: false, bytesRead: 0, refs: hdr.refs, chromBounds: hdr.chromBounds };
  }
  const targetName = hdr.refs[refIdx].name;
  const reads = [];
  let totalMatching = 0;
  let truncated = false;
  let bytesRead = 0;

  if (baiSource) {
    const bai = typeof baiSource?.refs === 'object' ? baiSource : await parseBaiIndex(baiSource);
    if (bai.nRef !== hdr.refs.length) {
      throw new GenomicsFormatError(
        `BAI index reference count (${bai.nRef}) does not match BAM header (${hdr.refs.length}).`,
      );
    }
    const chunks = collectOverlappingChunks(bai.refs[refIdx], start, end);
    for (const ch of chunks) {
      if (truncated) break;
      signal?.throwIfAborted();
      let carry = new Uint8Array(0);
      let stopChunk = false;
      for await (const piece of streamBgzfVirtualSpan(bamSource, ch.beg, ch.end, { signal })) {
        bytesRead += piece.bytesRead;
        if (!piece.bytes.byteLength) continue;
        if (carry.byteLength === 0) {
          carry = piece.bytes;
        } else {
          const merged = new Uint8Array(carry.byteLength + piece.bytes.byteLength);
          merged.set(carry, 0);
          merged.set(piece.bytes, carry.byteLength);
          carry = merged;
        }
        const view = new DataView(carry.buffer, carry.byteOffset, carry.byteLength);
        let offset = 0;
        while (offset + 4 <= carry.byteLength) {
          const rec = decodeBamRecordFromView(carry, view, offset, hdr.refs);
          if (!rec) break;
          offset = rec.nextOffset;
          if (rec.refId !== refIdx) continue;
          if (rec.start >= end) {
            stopChunk = true;
            break;
          }
          if (rec.end <= start) continue;
          if ((rec.flag & excludeFlags) !== 0 || rec.mapq < minMapq) continue;
          totalMatching += 1;
          if (reads.length < maxReads) {
            reads.push(rec);
          } else {
            truncated = true;
            stopChunk = true;
            break;
          }
        }
        carry = carry.subarray(offset);
        if (stopChunk) break;
      }
      if (!stopChunk && carry.byteLength > 0) {
        throw new GenomicsFormatError(`Truncated BAM alignment record inside indexed chunk (${carry.byteLength} trailing bytes).`);
      }
    }
  } else {
    for await (const rec of iterateAllBamRecords(bamSource, hdr, { signal })) {
      if (rec.refId !== refIdx) continue;
      if (rec.start >= end) break;
      if (rec.end <= start) continue;
      if ((rec.flag & excludeFlags) !== 0 || rec.mapq < minMapq) continue;
      totalMatching += 1;
      if (reads.length < maxReads) {
        reads.push(rec);
      } else {
        truncated = true;
        break;
      }
    }
  }

  return {
    chrom: targetName,
    start,
    end,
    reads,
    totalMatching,
    truncated,
    bytesRead,
    refs: hdr.refs,
    chromBounds: hdr.chromBounds,
  };
}

function summarizeDepthHistogram(hist, totalBases, targetDepth = 20) {
  const threshold = Number.isFinite(targetDepth) && targetDepth > 0 ? targetDepth : 20;
  if (totalBases <= 0) {
    return {
      meanDepth: 0,
      medianDepth: 0,
      p25Depth: 0,
      p75Depth: 0,
      maxDepth: 0,
      coveredBases: 0,
      breadth1x: 0,
      breadth5x: 0,
      breadth10x: 0,
      breadth20x: 0,
      breadth30x: 0,
      breadth50x: 0,
      breadthTarget: 0,
      breadthCurve: [],
    };
  }
  const entries = [...hist.entries()].sort((a, b) => a[0] - b[0]);
  let sumDepth = 0;
  let maxDepth = 0;
  let cov1 = 0;
  let cov5 = 0;
  let cov10 = 0;
  let cov20 = 0;
  let cov30 = 0;
  let cov50 = 0;
  let covTarget = 0;
  for (const [d, count] of entries) {
    if (count <= 0) continue;
    sumDepth += d * count;
    if (d > maxDepth) maxDepth = d;
    if (d >= 1) cov1 += count;
    if (d >= 5) cov5 += count;
    if (d >= 10) cov10 += count;
    if (d >= 20) cov20 += count;
    if (d >= 30) cov30 += count;
    if (d >= 50) cov50 += count;
    if (d >= threshold) covTarget += count;
  }

  function quantile(q) {
    const target = totalBases * q;
    let cum = 0;
    for (const [d, count] of entries) {
      cum += count;
      if (cum >= target) return d;
    }
    return maxDepth;
  }

  const curveCap = Math.min(Math.max(50, maxDepth), 250);
  const step = curveCap > 100 ? Math.ceil(curveCap / 100) : 1;
  const breadthCurve = [];
  for (let d = 0; d <= curveCap; d += step) {
    let atLeast = 0;
    for (const [dep, cnt] of entries) {
      if (dep >= d) atLeast += cnt;
    }
    breadthCurve.push({ depth: d, pctCovered: (atLeast / totalBases) * 100 });
  }

  return {
    meanDepth: sumDepth / totalBases,
    medianDepth: quantile(0.5),
    p25Depth: quantile(0.25),
    p75Depth: quantile(0.75),
    maxDepth,
    coveredBases: cov1,
    breadth1x: (cov1 / totalBases) * 100,
    breadth5x: (cov5 / totalBases) * 100,
    breadth10x: (cov10 / totalBases) * 100,
    breadth20x: (cov20 / totalBases) * 100,
    breadth30x: (cov30 / totalBases) * 100,
    breadth50x: (cov50 / totalBases) * 100,
    breadthTarget: (covTarget / totalBases) * 100,
    breadthCurve,
  };
}

function fillProfileBins(bins, regionStart, regionLen, segStart, segEnd, depth) {
  const n = bins.length;
  if (n <= 0 || regionLen <= 0 || segEnd <= segStart) return;
  let bStart = Math.max(0, Math.min(n - 1, Math.floor(((segStart - regionStart) * n) / regionLen)));
  while (bStart > 0 && bins[bStart].start > segStart) bStart -= 1;
  while (bStart < n && bins[bStart].end <= segStart) bStart += 1;
  for (let b = bStart; b < n && bins[b].start < segEnd; b++) {
    const ov = Math.min(segEnd, bins[b].end) - Math.max(segStart, bins[b].start);
    if (ov <= 0) continue;
    bins[b].sumDepth += depth * ov;
    bins[b].sumBp += ov;
    if (depth > bins[b].maxDepth) bins[b].maxDepth = depth;
    if (depth < bins[b].minDepth) bins[b].minDepth = depth;
  }
}

/**
 * Exact O(N log N) sweep-line coverage accumulation over `[regionStart, regionEnd)`.
 * Strictly advances past `regionStart` and stops at `regionEnd`, so events overhanging contig ends
 * can never cause an infinite loop.
 */
function accumulateExactSweep(events, regionStart, regionEnd, hist, profileBins = null) {
  const len = Math.max(0, regionEnd - regionStart);
  if (len <= 0) return;
  events.sort((a, b) => a[0] - b[0]);
  let depth = 0;
  let idx = 0;
  while (idx < events.length && events[idx][0] <= regionStart) {
    depth += events[idx][1];
    idx += 1;
  }
  let cursor = regionStart;
  while (idx < events.length && events[idx][0] < regionEnd) {
    const pos = events[idx][0];
    if (pos > cursor) {
      const span = pos - cursor;
      hist.set(depth, (hist.get(depth) || 0) + span);
      if (profileBins) fillProfileBins(profileBins, regionStart, len, cursor, pos, depth);
      cursor = pos;
    }
    while (idx < events.length && events[idx][0] === pos) {
      depth += events[idx][1];
      idx += 1;
    }
  }
  if (cursor < regionEnd) {
    const span = regionEnd - cursor;
    hist.set(depth, (hist.get(depth) || 0) + span);
    if (profileBins) fillProfileBins(profileBins, regionStart, len, cursor, regionEnd, depth);
  }
}

function upperBound(sortedArr, val) {
  let lo = 0;
  let hi = sortedArr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedArr[mid] <= val) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBound(sortedArr, val) {
  let lo = 0;
  let hi = sortedArr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedArr[mid] < val) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Single O((E + T) log(E + T)) sweep computing exact per-target depth histograms AND exact per-target
 * overlapping read counts across all targets on one contig (scales smoothly to exome-scale BEDs).
 */
function sweepTargetsOnContig(events, readStarts, readEnds, targetsOnRef, refLength) {
  events.sort((a, b) => a[0] - b[0]);
  readStarts.sort((a, b) => a - b);
  readEnds.sort((a, b) => a - b);

  // Build ordered target list + coordinate sweep endpoints
  const clipped = targetsOnRef
    .map((iv, idx) => ({
      idx,
      name: iv.name,
      start: Math.max(0, Math.min(refLength, iv.start)),
      end: Math.max(0, Math.min(refLength, iv.end)),
      hist: new Map(),
      reads: 0,
    }))
    .filter((t) => t.end > t.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  // Exact overlapping read count for each target [tS, tE):
  // count(rS < tE) - count(rE <= tS)
  for (const t of clipped) {
    const startedBeforeEnd = lowerBound(readStarts, t.end);
    const endedAtOrBeforeStart = upperBound(readEnds, t.start);
    t.reads = Math.max(0, startedBeforeEnd - endedAtOrBeforeStart);
  }

  // Merge sorted depth-change events with target start/end boundaries
  let evIdx = 0;
  let tIdx = 0;
  let depth = 0;
  let prevPos = 0;
  const active = [];

  function flushActiveSpan(fromPos, toPos) {
    const span = toPos - fromPos;
    if (span <= 0 || !active.length) return;
    for (let i = 0; i < active.length; i++) {
      const h = active[i].hist;
      h.set(depth, (h.get(depth) || 0) + span);
    }
  }

  while (evIdx < events.length || tIdx < clipped.length || active.length > 0) {
    let nextPos = Infinity;
    if (evIdx < events.length && events[evIdx][0] < nextPos) nextPos = events[evIdx][0];
    if (tIdx < clipped.length && clipped[tIdx].start < nextPos) nextPos = clipped[tIdx].start;
    for (let i = 0; i < active.length; i++) {
      if (active[i].end < nextPos) nextPos = active[i].end;
    }
    if (!Number.isFinite(nextPos)) break;

    if (nextPos > prevPos) {
      flushActiveSpan(prevPos, nextPos);
      prevPos = nextPos;
    }
    // Remove targets ending at nextPos
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i].end <= nextPos) active.splice(i, 1);
    }
    // Add targets starting at nextPos
    while (tIdx < clipped.length && clipped[tIdx].start === nextPos) {
      active.push(clipped[tIdx]);
      tIdx += 1;
    }
    // Apply all depth deltas at nextPos
    while (evIdx < events.length && events[evIdx][0] === nextPos) {
      depth += events[evIdx][1];
      evIdx += 1;
    }
  }

  return clipped;
}

/**
 * Full BAM + optional BAI + optional BED target coverage QC pipeline.
 * - Uses BAI random-access when both `.bai` and BED targets are provided (no read-order cap distortion).
 * - Merges overlapping BED targets for exact global target-base/mean/breadth statistics (zero double-counting).
 * - Computes O((E + T) log(E + T)) per-target histograms and exact per-target overlapping read counts.
 * - Streams whole-BAM scans per contig without silently fabricating 0x coverage for unread contigs.
 */
export async function analyzeBamCoverage(bamSource, {
  baiSource = null,
  bedSource = null,
  minMapq = 0,
  excludeFlags = 0x704,
  targetDepth = 20,
  maxReads = 5_000_000,
  signal,
} = {}) {
  const header = await parseBamHeader(bamSource, { signal });
  const warnings = [];
  let targets = null;
  if (bedSource) {
    const parsedBed = await parseIntervalFile(bedSource, { signal });
    warnings.push(...(parsedBed.warnings || []));
    targets = parsedBed.intervals;
    if (!targets.length) warnings.push('Target BED contained 0 valid intervals; computed whole-contig coverage.');
  }

  const bai = baiSource ? (typeof baiSource?.refs === 'object' ? baiSource : await parseBaiIndex(baiSource)) : null;
  if (bai && bai.nRef !== header.refs.length) {
    throw new GenomicsFormatError(
      `BAI index reference count (${bai.nRef}) does not match BAM header (${header.refs.length}).`,
    );
  }

  // Map BED targets onto BAM references and warn on unknown contigs
  const targetsByRef = new Map();
  const unknownTargetChroms = new Set();
  if (targets && targets.length) {
    for (const iv of targets) {
      const rId = resolveRefIndex(header.refNames, iv.chrom);
      if (rId < 0) {
        unknownTargetChroms.add(iv.chrom);
        continue;
      }
      if (!targetsByRef.has(rId)) targetsByRef.set(rId, []);
      targetsByRef.get(rId).push({ ...iv, chrom: header.refs[rId].name });
    }
    if (unknownTargetChroms.size > 0) {
      warnings.push(`Ignored BED targets on contig(s) absent from BAM: ${[...unknownTargetChroms].slice(0, 8).join(', ')}.`);
      if (targetsByRef.size === 0) {
        warnings.push('No BED targets matched any BAM contig; computed whole-contig coverage.');
      }
    }
  }
  const hasActiveTargets = targetsByRef.size > 0;

  const eventsByRef = new Map();
  const readStartsByRef = new Map();
  const readEndsByRef = new Map();
  const readCountByRef = new Map();
  let totalReads = 0;
  let mappedReads = 0;
  let unmappedReads = 0;
  let filteredOutReads = 0;
  let duplicateReads = 0;
  let secondaryReads = 0;
  let supplementaryReads = 0;
  let properlyPairedReads = 0;
  let mapqSum = 0;
  let mapqCount = 0;
  const mapqBins = [0, 0, 0, 0, 0, 0, 0];
  const insertSizes = [];

  function ingestRead(rec) {
    totalReads += 1;
    if (totalReads > maxReads) {
      throw new GenomicsLimitError(
        `BAM exceeded ${maxReads.toLocaleString()} read limit before completion. Attach a .bai index and BED target file to compute exact regional coverage.`,
      );
    }
    if ((rec.flag & 0x04) !== 0 || rec.refId < 0 || rec.refId >= header.refs.length) {
      unmappedReads += 1;
      return;
    }
    mappedReads += 1;
    if (rec.flag & 0x400) duplicateReads += 1;
    if (rec.flag & 0x100) secondaryReads += 1;
    if (rec.flag & 0x800) supplementaryReads += 1;
    if (rec.flag & 0x02) properlyPairedReads += 1;

    if ((rec.flag & excludeFlags) !== 0 || rec.mapq < minMapq) {
      filteredOutReads += 1;
      return;
    }
    mapqSum += rec.mapq;
    mapqCount += 1;
    const mqIdx = rec.mapq === 0 ? 0 : Math.min(6, Math.floor(rec.mapq / 10) + 1);
    mapqBins[mqIdx] += 1;
    if ((rec.flag & 0x02) && rec.tlen > 0 && rec.tlen <= 10_000 && insertSizes.length < 50_000) {
      insertSizes.push(rec.tlen);
    }

    const refLen = header.refs[rec.refId].length;
    readCountByRef.set(rec.refId, (readCountByRef.get(rec.refId) || 0) + 1);
    let evs = eventsByRef.get(rec.refId);
    let rStarts = readStartsByRef.get(rec.refId);
    let rEnds = readEndsByRef.get(rec.refId);
    if (!evs) {
      evs = [];
      rStarts = [];
      rEnds = [];
      eventsByRef.set(rec.refId, evs);
      readStartsByRef.set(rec.refId, rStarts);
      readEndsByRef.set(rec.refId, rEnds);
    }
    let clippedMin = refLen;
    let clippedMax = 0;
    for (const [bs, be] of rec.alignedBlocks) {
      const s = Math.max(0, Math.min(refLen, bs));
      const e = Math.max(0, Math.min(refLen, be));
      if (e > s) {
        evs.push([s, 1], [e, -1]);
        if (s < clippedMin) clippedMin = s;
        if (e > clippedMax) clippedMax = e;
      }
    }
    if (clippedMax > clippedMin) {
      rStarts.push(clippedMin);
      rEnds.push(clippedMax);
    }
  }

  // When BOTH .bai and BED targets are provided, use BAI random-access on merged target spans
  // so targets anywhere in a large BAM are covered without scanning unrelated contigs.
  let usedBaiTargetedScan = false;
  let indexStats = null;
  if (bai && hasActiveTargets) {
    usedBaiTargetedScan = true;
    for (const [rId, ivList] of targetsByRef.entries()) {
      const ref = header.refs[rId];
      // Exact disjoint BED union for read inclusion (zero intervening off-target reads)
      const exactSpans = mergeIntervals(ivList, { mergeDistance: 0, strandSpecific: false })
        .map((sp) => ({
          chrom: sp.chrom || ref.name,
          start: Math.max(0, Math.min(ref.length, sp.start)),
          end: Math.max(0, Math.min(ref.length, sp.end)),
        }))
        .filter((sp) => sp.end > sp.start);
      if (!exactSpans.length) continue;

      // Coalesced fetch spans (up to 16 KiB gap) used ONLY to minimize BAI chunk seeks
      const fetchSpans = mergeIntervals(exactSpans, { mergeDistance: 16_384, strandSpecific: false });
      const rawChunks = [];
      for (const sp of fetchSpans) {
        const chs = collectOverlappingChunks(bai.refs[rId], sp.start, sp.end);
        for (const c of chs) rawChunks.push(c);
      }
      const chunks = mergeVirtualChunks(rawChunks, 0n);
      const lastSpanEnd = exactSpans[exactSpans.length - 1].end;
      let spanCursor = 0;

      for (const ch of chunks) {
        signal?.throwIfAborted();
        let carry = new Uint8Array(0);
        let stopChunk = false;
        for await (const piece of streamBgzfVirtualSpan(bamSource, ch.beg, ch.end, { maxBytes: 128 * 1024 * 1024, signal })) {
          if (!piece.bytes.byteLength) continue;
          if (carry.byteLength === 0) {
            carry = piece.bytes;
          } else {
            const merged = new Uint8Array(carry.byteLength + piece.bytes.byteLength);
            merged.set(carry, 0);
            merged.set(piece.bytes, carry.byteLength);
            carry = merged;
          }
          const view = new DataView(carry.buffer, carry.byteOffset, carry.byteLength);
          let offset = 0;
          while (offset + 4 <= carry.byteLength) {
            const rec = decodeBamRecordFromView(carry, view, offset, header.refs);
            if (!rec) break;
            offset = rec.nextOffset;
            if (rec.refId !== rId) continue;
            if (rec.start >= lastSpanEnd) {
              stopChunk = true;
              break;
            }
            while (spanCursor < exactSpans.length && exactSpans[spanCursor].end <= rec.start) {
              spanCursor += 1;
            }
            if (spanCursor >= exactSpans.length) {
              stopChunk = true;
              break;
            }
            if (rec.end <= exactSpans[spanCursor].start) continue;
            ingestRead(rec);
          }
          carry = carry.subarray(offset);
          if (stopChunk) break;
        }
        if (!stopChunk && carry.byteLength > 0) {
          throw new GenomicsFormatError(`Truncated BAM alignment record inside indexed chunk (${carry.byteLength} trailing bytes).`);
        }
      }
    }

    // Populate indexStats only when whole-BAM pseudo-bin counts are complete; never fabricate 0s
    const hasAnyPseudo = bai.refs.some((r) => r.pseudoStats !== null);
    const missingPseudoOnNonEmptyRef = bai.refs.some(
      (r) => r.pseudoStats === null && (r.bins.size > 0 || r.ioff.length > 0),
    );
    if (hasAnyPseudo && !missingPseudoOnNonEmptyRef) {
      let baiMapped = 0;
      let baiPlacedUnmapped = 0;
      for (const r of bai.refs) {
        if (r.pseudoStats) {
          baiMapped += r.pseudoStats.mapped;
          baiPlacedUnmapped += r.pseudoStats.unmapped;
        }
      }
      const hasTotalUnmapped = bai.unplacedUnmapped !== null;
      const baiUnmapped = hasTotalUnmapped ? baiPlacedUnmapped + bai.unplacedUnmapped : null;
      indexStats = {
        totalReads: hasTotalUnmapped ? baiMapped + baiUnmapped : null,
        mappedReads: baiMapped,
        unmappedReads: baiUnmapped,
      };
    } else if (bai.unplacedUnmapped !== null) {
      indexStats = {
        totalReads: null,
        mappedReads: null,
        unmappedReads: null,
        unplacedUnmapped: bai.unplacedUnmapped,
      };
    }
    warnings.push(
      'Targeted .bai scan: read QC counts, MAPQ, and depth profile reflect BED target intervals only; off-target contigs and regions were not scanned.',
    );
  } else {
    for await (const rec of iterateAllBamRecords(bamSource, header, { signal })) {
      ingestRead(rec);
    }
  }

  insertSizes.sort((a, b) => a - b);
  const medianInsertSize = insertSizes.length ? insertSizes[Math.floor(insertSizes.length / 2)] : null;

  const globalHist = new Map();
  let totalTargetBases = 0;
  const regionSummaries = [];
  const mergedTargetsByRef = new Map();

  if (hasActiveTargets) {
    for (const [rId, ivList] of targetsByRef.entries()) {
      const ref = header.refs[rId];
      const evs = eventsByRef.get(rId) || [];
      const rStarts = readStartsByRef.get(rId) || [];
      const rEnds = readEndsByRef.get(rId) || [];

      // Per-target exact coverage & exact overlapping read counts (O((E + T) log(E + T)))
      const perTargetSwept = sweepTargetsOnContig(evs, rStarts, rEnds, ivList, ref.length);
      for (const t of perTargetSwept) {
        const len = t.end - t.start;
        const st = summarizeDepthHistogram(t.hist, len, targetDepth);
        regionSummaries.push({
          name: t.name || `${ref.name}:${t.start + 1}-${t.end}`,
          chrom: ref.name,
          start: t.start,
          end: t.end,
          length: len,
          reads: t.reads,
          ...st,
        });
      }

      // Global aggregate stats over DISJOINT MERGED UNION of targets (zero overlap double-counting!)
      const mergedTargets = mergeIntervals(ivList, { mergeDistance: 0, strandSpecific: false });
      mergedTargetsByRef.set(rId, mergedTargets);
      const mergedSwept = sweepTargetsOnContig(evs, rStarts, rEnds, mergedTargets, ref.length);
      for (const m of mergedSwept) {
        totalTargetBases += (m.end - m.start);
        for (const [d, c] of m.hist.entries()) {
          globalHist.set(d, (globalHist.get(d) || 0) + c);
        }
      }
    }
  }

  // Per-contig summaries + binned depth profile:
  // In targeted .bai mode, NEVER fabricate 0x whole-contig summaries or off-target profile bases;
  // build the profile strictly over the merged BED target union on the primary target contig.
  const contigSummaries = [];
  let profileContig = null;
  let profileLength = 0;
  let profileScope = 'contig';
  let profileBins = null;

  if (usedBaiTargetedScan) {
    profileScope = 'targets';
    const targetRefIds = [...targetsByRef.keys()];
    const primaryTargetRefId = targetRefIds.find((rId) => (readCountByRef.get(rId) || 0) > 0) ?? targetRefIds[0];
    if (primaryTargetRefId !== undefined) {
      const ref = header.refs[primaryTargetRefId];
      profileContig = ref;
      const mergedTargets = (mergedTargetsByRef.get(primaryTargetRefId) || [])
        .map((t) => ({
          start: Math.max(0, Math.min(ref.length, t.start)),
          end: Math.max(0, Math.min(ref.length, t.end)),
        }))
        .filter((t) => t.end > t.start);
      profileLength = mergedTargets.reduce((sum, t) => sum + (t.end - t.start), 0);
      if (profileLength > 0) {
        const nBins = Math.min(240, profileLength);
        profileBins = Array.from({ length: nBins }, (_, idx) => ({
          start: Math.floor((idx * profileLength) / nBins),
          end: Math.floor(((idx + 1) * profileLength) / nBins),
          sumDepth: 0,
          sumBp: 0,
          minDepth: Infinity,
          maxDepth: 0,
        }));
        const evs = (eventsByRef.get(primaryTargetRefId) || []).slice().sort((a, b) => a[0] - b[0]);
        const shiftedEvents = [];
        let evIdx = 0;
        let depth = 0;
        let targetCursor = 0;
        for (const t of mergedTargets) {
          const tLen = t.end - t.start;
          while (evIdx < evs.length && evs[evIdx][0] <= t.start) {
            depth += evs[evIdx][1];
            evIdx += 1;
          }
          if (depth !== 0) shiftedEvents.push([targetCursor, depth]);
          while (evIdx < evs.length && evs[evIdx][0] < t.end) {
            shiftedEvents.push([targetCursor + (evs[evIdx][0] - t.start), evs[evIdx][1]]);
            depth += evs[evIdx][1];
            evIdx += 1;
          }
          if (depth !== 0) shiftedEvents.push([targetCursor + tLen, -depth]);
          targetCursor += tLen;
        }
        accumulateExactSweep(shiftedEvents, 0, profileLength, new Map(), profileBins);
      }
    }
  } else {
    const primaryRef = header.refs.find((r) => (readCountByRef.get(r.id) || 0) > 0) || header.refs[0];
    for (const ref of header.refs) {
      const evs = (eventsByRef.get(ref.id) || []).slice();
      const localHist = new Map();
      let bins = null;
      if (primaryRef && ref.id === primaryRef.id) {
        profileContig = ref;
        profileLength = ref.length;
        const nBins = Math.min(240, Math.max(1, ref.length));
        bins = Array.from({ length: nBins }, (_, idx) => ({
          start: Math.floor((idx * ref.length) / nBins),
          end: Math.floor(((idx + 1) * ref.length) / nBins),
          sumDepth: 0,
          sumBp: 0,
          minDepth: Infinity,
          maxDepth: 0,
        }));
        profileBins = bins;
      }
      accumulateExactSweep(evs, 0, ref.length, localHist, bins);
      if (!hasActiveTargets) {
        for (const [d, c] of localHist.entries()) {
          globalHist.set(d, (globalHist.get(d) || 0) + c);
        }
        totalTargetBases += ref.length;
      }
      const st = summarizeDepthHistogram(localHist, ref.length, targetDepth);
      contigSummaries.push({
        name: ref.name,
        chrom: ref.name,
        start: 0,
        end: ref.length,
        length: ref.length,
        reads: readCountByRef.get(ref.id) || 0,
        ...st,
      });
    }
  }

  const globalStats = summarizeDepthHistogram(globalHist, totalTargetBases, targetDepth);
  const profile = (profileBins || []).map((b) => ({
    start: b.start,
    end: b.end,
    meanDepth: b.sumBp > 0 ? b.sumDepth / b.sumBp : 0,
    minDepth: Number.isFinite(b.minDepth) ? b.minDepth : 0,
    maxDepth: b.maxDepth,
  }));

  return {
    refs: header.refs,
    hasIndex: Boolean(bai),
    hasTargets: hasActiveTargets,
    usedBaiTargetedScan,
    qcScope: usedBaiTargetedScan ? 'targets' : 'whole-bam',
    indexStats,
    targetDepth,
    totalReads,
    mappedReads,
    unmappedReads,
    filteredOutReads,
    duplicateReads,
    secondaryReads,
    supplementaryReads,
    properlyPairedReads,
    meanMapq: mapqCount > 0 ? mapqSum / mapqCount : 0,
    medianInsertSize,
    mapqHistogram: [
      { label: '0', count: mapqBins[0] },
      { label: '1-9', count: mapqBins[1] },
      { label: '10-19', count: mapqBins[2] },
      { label: '20-29', count: mapqBins[3] },
      { label: '30-39', count: mapqBins[4] },
      { label: '40-49', count: mapqBins[5] },
      { label: '50+', count: mapqBins[6] },
    ],
    targetBases: totalTargetBases,
    ...globalStats,
    profileScope,
    profileContig: profileContig ? profileContig.name : null,
    profileLength,
    profile,
    perContig: contigSummaries,
    perTarget: regionSummaries,
    truncated: false,
    warnings,
  };
}

/**
 * Build a spec-compliant BGZF-compressed `.bam` (coordinate-sorted with unplaced reads LAST)
 * and matching binary `.bai` index with exact multi-block virtual offsets.
 */
export function buildBamAndBaiBytes(refs, reads, { blockBytes = 16384, pgLine = null } = {}) {
  const encoder = new TextEncoder();
  const samHeaderLines = ['@HD\tVN:1.6\tSO:coordinate'];
  for (const r of refs) samHeaderLines.push(`@SQ\tSN:${r.name}\tLN:${r.length}`);
  if (pgLine) samHeaderLines.push(pgLine);
  const headerTextBytes = encoder.encode(`${samHeaderLines.join('\n')}\n`);

  const refParts = [];
  let refBytesTotal = 0;
  for (const r of refs) {
    const nb = encoder.encode(`${r.name}\0`);
    const buf = new Uint8Array(8 + nb.byteLength);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, nb.byteLength, true);
    buf.set(nb, 4);
    dv.setUint32(4 + nb.byteLength, r.length, true);
    refParts.push(buf);
    refBytesTotal += buf.byteLength;
  }
  const hdrRaw = new Uint8Array(12 + headerTextBytes.byteLength + refBytesTotal);
  const hv = new DataView(hdrRaw.buffer);
  hdrRaw[0] = 66; hdrRaw[1] = 65; hdrRaw[2] = 77; hdrRaw[3] = 1;
  hv.setUint32(4, headerTextBytes.byteLength, true);
  hdrRaw.set(headerTextBytes, 8);
  hv.setInt32(8 + headerTextBytes.byteLength, refs.length, true);
  let hp = 12 + headerTextBytes.byteLength;
  for (const rp of refParts) {
    hdrRaw.set(rp, hp);
    hp += rp.byteLength;
  }

  const writer = new BgzfStreamWriter(blockBytes);
  writer.writeRecord(hdrRaw);
  writer.flushBlock();

  // SAMv1 coordinate sort order places unplaced reads (refId < 0) LAST
  const sortedReads = [...reads].sort((a, b) => {
    const ra = a.refId < 0 ? 0x7fffffff : a.refId;
    const rb = b.refId < 0 ? 0x7fffffff : b.refId;
    return (ra - rb) || (a.pos - b.pos);
  });

  const refRecords = refs.map(() => []);
  const mappedCounts = new Array(refs.length).fill(0);
  const unmappedCounts = new Array(refs.length).fill(0);
  let unplacedUnmapped = 0;

  function encodeRead(r) {
    const rawName = r.name || 'read';
    const nameBytes = encoder.encode(`${rawName}\0`);
    if (nameBytes.byteLength > 255) {
      throw new GenomicsFormatError(`Read name "${rawName.slice(0, 48)}…" exceeds BAM 254-byte QNAME limit.`);
    }
    const cigarOps = r.cigar || [[0, r.seq ? r.seq.length : 100]];
    const seqStr = (r.seq || 'A'.repeat(cigarOps.reduce((s, [op, l]) => s + ((op === 0 || op === 1 || op === 4 || op === 7 || op === 8) ? l : 0), 0))).toUpperCase();
    const lSeq = seqStr.length;
    const seqByteLen = Math.ceil(lSeq / 2);

    // Optional BAM auxiliary tags (NM:i:, AS:i:, SA:Z:)
    const auxParts = [];
    let auxLen = 0;
    const pushIntTag = (k0, k1, val) => {
      const b = new Uint8Array(7);
      b[0] = k0; b[1] = k1; b[2] = 105; // 'i' (int32)
      new DataView(b.buffer).setInt32(3, val | 0, true);
      auxParts.push(b);
      auxLen += 7;
    };
    if (Number.isInteger(r.nm)) pushIntTag(78, 77, r.nm); // NM
    if (Number.isInteger(r.as)) pushIntTag(65, 83, r.as); // AS
    if (typeof r.sa === 'string' && r.sa.length > 0) {
      const sb = encoder.encode(`${r.sa}\0`);
      const b = new Uint8Array(3 + sb.byteLength);
      b[0] = 83; b[1] = 65; b[2] = 90; // SA:Z:
      b.set(sb, 3);
      auxParts.push(b);
      auxLen += b.byteLength;
    }

    const blockSize = 32 + nameBytes.byteLength + cigarOps.length * 4 + seqByteLen + lSeq + auxLen;
    const buf = new Uint8Array(4 + blockSize);
    const dv = new DataView(buf.buffer);
    let refSpan = 0;
    for (const [op, l] of cigarOps) {
      if (op === 0 || op === 2 || op === 3 || op === 7 || op === 8) refSpan += l;
    }
    const endPos = r.pos + Math.max(1, refSpan);
    const bin = r.refId >= 0 ? reg2bin(r.pos, endPos) : 4680;
    dv.setUint32(0, blockSize, true);
    dv.setInt32(4, r.refId, true);
    dv.setInt32(8, r.pos, true);
    buf[12] = nameBytes.byteLength;
    buf[13] = r.mapq ?? 60;
    dv.setUint16(14, bin, true);
    dv.setUint16(16, cigarOps.length, true);
    dv.setUint16(18, r.flag ?? 0, true);
    dv.setInt32(20, lSeq, true);
    dv.setInt32(24, r.nextRefId ?? -1, true);
    dv.setInt32(28, r.nextPos ?? -1, true);
    dv.setInt32(32, r.tlen ?? 0, true);
    let p = 36;
    buf.set(nameBytes, p);
    p += nameBytes.byteLength;
    for (const [op, l] of cigarOps) {
      dv.setUint32(p, ((l << 4) | (op & 0x0f)) >>> 0, true);
      p += 4;
    }
    for (let i = 0; i < lSeq; i += 2) {
      const hi = Math.max(0, BAM_SEQ_ALPHABET.indexOf(seqStr[i]));
      const lo = i + 1 < lSeq ? Math.max(0, BAM_SEQ_ALPHABET.indexOf(seqStr[i + 1])) : 0;
      buf[p++] = (hi << 4) | lo;
    }
    if (r.quals === null) {
      for (let i = 0; i < lSeq; i++) buf[p++] = 0xff;
    } else if (r.quals && typeof r.quals.length === 'number') {
      if (r.quals.length !== lSeq) {
        throw new GenomicsFormatError(`BAM quality length (${r.quals.length}) does not match sequence length (${lSeq}) for "${rawName}".`);
      }
      for (let i = 0; i < lSeq; i++) {
        buf[p++] = Math.max(0, Math.min(93, Math.round(r.quals[i])));
      }
    } else {
      const fillQ = r.qual ?? 35;
      for (let i = 0; i < lSeq; i++) buf[p++] = fillQ;
    }
    for (const ap of auxParts) {
      buf.set(ap, p);
      p += ap.byteLength;
    }
    return { bytes: buf, refId: r.refId, beg: r.pos, end: endPos, flag: r.flag ?? 0 };
  }

  for (const r of sortedReads) {
    const enc = encodeRead(r);
    const { vBeg, vEnd } = writer.writeRecord(enc.bytes);
    if (enc.refId >= 0 && enc.refId < refs.length) {
      if ((enc.flag & 0x04) === 0) {
        mappedCounts[enc.refId] += 1;
        refRecords[enc.refId].push({ beg: enc.beg, end: enc.end, vBeg, vEnd });
      } else {
        unmappedCounts[enc.refId] += 1;
      }
    } else {
      unplacedUnmapped += 1;
    }
  }

  const bamBytes = writer.finish();

  const baiParts = [];
  const baiHdr = new Uint8Array(8);
  baiHdr[0] = 66; baiHdr[1] = 65; baiHdr[2] = 73; baiHdr[3] = 1;
  new DataView(baiHdr.buffer).setInt32(4, refs.length, true);
  baiParts.push(baiHdr);

  for (let r = 0; r < refs.length; r++) {
    const recs = refRecords[r];
    const binMap = new Map();
    let maxWin = -1;
    for (const rec of recs) {
      const bin = reg2bin(rec.beg, rec.end);
      if (!binMap.has(bin)) binMap.set(bin, []);
      binMap.get(bin).push({ beg: rec.vBeg, end: rec.vEnd });
      maxWin = Math.max(maxWin, (rec.end - 1) >> 14);
    }
    const ioff = maxWin >= 0 ? new Array(maxWin + 1).fill(0n) : [];
    for (const rec of recs) {
      const wStart = rec.beg >> 14;
      const wEnd = (rec.end - 1) >> 14;
      for (let w = wStart; w <= wEnd; w++) {
        if (ioff[w] === 0n || rec.vBeg < ioff[w]) ioff[w] = rec.vBeg;
      }
    }
    const mergedBins = [];
    for (const [binId, chs] of binMap.entries()) {
      mergedBins.push([binId, mergeVirtualChunks(chs, 0n)]);
    }
    if (recs.length > 0) {
      mergedBins.push([37450, [
        { beg: recs[0].vBeg, end: recs[recs.length - 1].vEnd },
        { beg: BigInt(mappedCounts[r]), end: BigInt(unmappedCounts[r]) },
      ]]);
    }
    const refBufSize = 4 + mergedBins.reduce((s, [, chs]) => s + 8 + chs.length * 16, 0) + 4 + ioff.length * 8;
    const refBuf = new ArrayBuffer(refBufSize);
    const rv = new DataView(refBuf);
    let rp = 0;
    rv.setInt32(rp, mergedBins.length, true);
    rp += 4;
    for (const [binId, chs] of mergedBins) {
      rv.setUint32(rp, binId, true);
      rv.setInt32(rp + 4, chs.length, true);
      rp += 8;
      for (const ch of chs) {
        rv.setBigUint64(rp, ch.beg, true);
        rv.setBigUint64(rp + 8, ch.end, true);
        rp += 16;
      }
    }
    rv.setInt32(rp, ioff.length, true);
    rp += 4;
    for (const offVal of ioff) {
      rv.setBigUint64(rp, offVal, true);
      rp += 8;
    }
    baiParts.push(new Uint8Array(refBuf));
  }

  // Optional 8-byte n_no_coor count per SAMv1 BAI spec
  const noCoorBuf = new Uint8Array(8);
  new DataView(noCoorBuf.buffer).setBigUint64(0, BigInt(unplacedUnmapped), true);
  baiParts.push(noCoorBuf);

  let baiTotal = 0;
  for (const p of baiParts) baiTotal += p.byteLength;
  const baiBytes = new Uint8Array(baiTotal);
  let bp = 0;
  for (const p of baiParts) {
    baiBytes.set(p, bp);
    bp += p.byteLength;
  }
  return { bamBytes, baiBytes };
}
