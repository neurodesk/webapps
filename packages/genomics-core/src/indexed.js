import { deflateSync, inflateSync, unzlibSync, zlibSync } from 'fflate';
import {
  GenomicsFormatError,
  GenomicsLimitError,
  streamDecodedChunks,
} from './io.js';
import { parseIntervalFile } from './intervals.js';

const BGZF_MAX_BLOCK = 65536;
const BIGWIG_MAGIC_LE = 0x888ffc26;
const BPTREE_MAGIC_LE = 0x78ca8c91;
const RTREE_MAGIC_LE = 0x2468ace0;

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

/** Encode raw bytes into spec-compliant HTSlib BGZF blocks with a trailing 28-byte EOF marker. */
export function encodeBgzf(rawBytes, { blockSize = 60_000 } = {}) {
  const input = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const blocks = [];
  let totalLen = 0;

  function makeBlock(slice) {
    const cdata = deflateSync(slice);
    const total = 18 + cdata.byteLength + 8;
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

  for (let off = 0; off < input.byteLength; off += blockSize) {
    const b = makeBlock(input.subarray(off, Math.min(input.byteLength, off + blockSize)));
    blocks.push(b);
    totalLen += b.byteLength;
  }
  // Trailing empty BGZF EOF block (28 bytes)
  const eof = makeBlock(new Uint8Array(0));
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

/** Read and inflate a single BGZF block starting at compressed byte offset `coffset`. */
export async function readBgzfBlockAt(source, coffset) {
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
  const cdata = slice.subarray(extraEnd, blockSize - 8);
  const expectedCrc = view.getUint32(blockSize - 8, true);
  const expectedIsize = view.getUint32(blockSize - 4, true);
  let data;
  try {
    data = inflateSync(cdata);
  } catch (err) {
    throw new GenomicsFormatError(`Corrupt BGZF deflate payload at offset ${coffset}: ${err?.message || err}`);
  }
  if (data.byteLength !== expectedIsize) {
    throw new GenomicsFormatError(`BGZF ISIZE mismatch at offset ${coffset} (expected ${expectedIsize}, got ${data.byteLength}).`);
  }
  if (crc32(data) !== expectedCrc) {
    throw new GenomicsFormatError(`BGZF CRC32 mismatch at offset ${coffset}.`);
  }
  return {
    data,
    coffset,
    blockSize,
    nextCoffset: coffset + blockSize,
    isEof: data.byteLength === 0,
  };
}

/** Read decompressed bytes covering `[startVoffset, endVoffset)` from a BGZF file via `File.slice()`. */
export async function readBgzfVirtualSpan(source, startVoffset, endVoffset, {
  maxBytes = 32 * 1024 * 1024,
  signal,
} = {}) {
  const start = splitVirtualOffset(startVoffset);
  const end = splitVirtualOffset(endVoffset);
  const chunks = [];
  let totalOut = 0;
  let bytesRead = 0;
  let coff = start.coffset;

  while (coff <= end.coffset) {
    signal?.throwIfAborted();
    const block = await readBgzfBlockAt(source, coff);
    if (!block) break;
    bytesRead += block.blockSize;
    if (block.isEof) break;
    const sliceStart = coff === start.coffset ? start.uoffset : 0;
    const sliceEnd = coff === end.coffset ? end.uoffset : block.data.byteLength;
    if (sliceEnd > sliceStart) {
      const part = block.data.subarray(sliceStart, Math.min(sliceEnd, block.data.byteLength));
      totalOut += part.byteLength;
      if (totalOut > maxBytes) {
        throw new GenomicsLimitError(`BGZF query exceeded ${maxBytes.toLocaleString()} B decompressed budget.`);
      }
      chunks.push(part);
    }
    if (coff === end.coffset) break;
    coff = block.nextCoffset;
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
    // Merge if adjacent or within the same BGZF compressed block
    if (beg <= prev.end || splitVirtualOffset(beg).coffset === splitVirtualOffset(prev.end).coffset) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ beg, end: cur.end });
    }
  }
  return merged;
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
    // If the exact 16 kb bucket is 0, walk backward to find the preceding non-zero linear offset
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

/** Query a local BGZF-compressed VCF file via its `.tbi` index using `File.slice()` random access. */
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
  const decoder = new TextDecoder('utf-8');
  const variants = [];
  let totalInWindow = 0;
  let truncated = false;
  let bytesRead = 0;
  const targetName = index.names[refIdx];

  for (const ch of chunks) {
    signal?.throwIfAborted();
    const span = await readBgzfVirtualSpan(vcfSource, ch.beg, ch.end, { signal });
    bytesRead += span.bytesRead;
    const text = decoder.decode(span.data);
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (cols.length < 8) continue;
      if (cols[0] !== targetName) continue;
      const pos1 = Number.parseInt(cols[1], 10);
      if (!Number.isFinite(pos1) || pos1 < 1) continue;
      const ref = cols[3];
      const pos0 = pos1 - 1;
      const refEnd = pos0 + Math.max(1, ref.length);
      if (pos0 >= end) break;
      if (refEnd <= start) continue;
      totalInWindow += 1;
      if (variants.length < maxRecords) {
        const qualNum = cols[5] === '.' ? null : Number(cols[5]);
        variants.push({
          chrom: cols[0],
          start: pos0,
          end: refEnd,
          pos: pos1,
          id: cols[2] === '.' ? '' : cols[2],
          ref,
          alt: cols[4],
          qual: Number.isFinite(qualNum) ? qualNum : null,
          filter: cols[6],
          info: cols[7],
          name: `${cols[2] !== '.' ? cols[2] : `${cols[0]}:${pos1}`} ${ref}>${cols[4]}`,
          strand: '.',
        });
      } else {
        truncated = true;
      }
    }
  }
  return { chrom: targetName, start, end, variants, totalInWindow, truncated, bytesRead, refs: index.names };
}

/**
 * Build a spec-compliant BGZF-compressed `.vcf.gz` and matching binary `.tbi` index
 * from sorted VCF text (for deterministic fixtures & unit tests).
 */
export function buildTabixVcfAndIndex(vcfText, { blockBytes = 16384 } = {}) {
  const encoder = new TextEncoder();
  const lines = String(vcfText).split(/\r?\n/);
  let curBytes = [];
  let curLen = 0;

  const headerLines = [];
  const dataLines = [];
  for (const raw of lines) {
    if (!raw) continue;
    if (raw.startsWith('#')) headerLines.push(`${raw}\n`);
    else dataLines.push(`${raw}\n`);
  }

  // Encode header in its own BGZF block(s)
  const headerBytes = encoder.encode(headerLines.join(''));
  const bgzfParts = [];
  let coffset = 0;

  function emitBgzfChunk(rawPayload) {
    const startOff = coffset;
    const encoded = encodeBgzf(rawPayload, { blockSize: 60000 });
    // Strip trailing 28-byte EOF marker so we emit exactly one EOF marker at the very end
    const withoutEof = encoded.subarray(0, encoded.byteLength - 28);
    bgzfParts.push(withoutEof);
    coffset += withoutEof.byteLength;
    return startOff;
  }

  if (headerBytes.byteLength > 0) emitBgzfChunk(headerBytes);

  // Track exact virtual offsets per VCF record by flushing data in blocks
  const refOrder = [];
  const refRecords = new Map();

  function flushDataBlock() {
    if (!curBytes.length) return;
    const raw = new Uint8Array(curLen);
    let p = 0;
    const localRecs = [];
    for (const item of curBytes) {
      const uStart = p;
      raw.set(item.bytes, p);
      p += item.bytes.byteLength;
      localRecs.push({ ...item.meta, uStart, uEnd: p });
    }
    const blockCoff = emitBgzfChunk(raw);
    for (const rec of localRecs) {
      if (!refRecords.has(rec.chrom)) {
        refOrder.push(rec.chrom);
        refRecords.set(rec.chrom, []);
      }
      refRecords.get(rec.chrom).push({
        beg: rec.beg,
        end: rec.end,
        vBeg: makeVirtualOffset(blockCoff, rec.uStart),
        vEnd: makeVirtualOffset(blockCoff, rec.uEnd),
      });
    }
    curBytes = [];
    curLen = 0;
  }

  for (const line of dataLines) {
    const cols = line.trimEnd().split('\t');
    const chrom = cols[0];
    const pos0 = Number.parseInt(cols[1], 10) - 1;
    const end = pos0 + Math.max(1, (cols[3] || 'N').length);
    const b = encoder.encode(line);
    if (curLen + b.byteLength > blockBytes && curLen > 0) flushDataBlock();
    curBytes.push({ bytes: b, meta: { chrom, beg: pos0, end } });
    curLen += b.byteLength;
  }
  flushDataBlock();

  // Append empty BGZF EOF block (28 bytes)
  const eofBlock = encodeBgzf(new Uint8Array(0));
  bgzfParts.push(eofBlock);
  coffset += eofBlock.byteLength;
  const vcfGzBytes = new Uint8Array(coffset);
  let wp = 0;
  for (const part of bgzfParts) {
    vcfGzBytes.set(part, wp);
    wp += part.byteLength;
  }

  // Build uncompressed TBI binary
  const nameRaw = encoder.encode(`${refOrder.join('\0')}\0`);
  const parts = [];
  const hdr = new ArrayBuffer(36);
  const hv = new DataView(hdr);
  hv.setUint8(0, 84); // T
  hv.setUint8(1, 66); // B
  hv.setUint8(2, 73); // I
  hv.setUint8(3, 1);
  hv.setInt32(4, refOrder.length, true);
  hv.setInt32(8, 2, true); // VCF format = 2
  hv.setInt32(12, 1, true); // col_seq = 1
  hv.setInt32(16, 2, true); // col_beg = 2
  hv.setInt32(20, 0, true); // col_end = 0 (VCF uses REF length)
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
export async function parseBigWigHeader(bwSource, { signal } = {}) {
  signal?.throwIfAborted();
  const hdrBytes = await readSourceSlice(bwSource, 0, 64);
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

  let totalSummary = null;
  if (totalSummaryOffset > 0) {
    const sumBytes = await readSourceSlice(bwSource, totalSummaryOffset, totalSummaryOffset + 40);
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

  // Parse B+ tree chromosome index iteratively
  const bpHdrBytes = await readSourceSlice(bwSource, chromosomeTreeOffset, chromosomeTreeOffset + 32);
  if (bpHdrBytes.byteLength < 32) {
    throw new GenomicsFormatError('Truncated BigWig B+ tree header.');
  }
  const bpv = new DataView(bpHdrBytes.buffer, bpHdrBytes.byteOffset, bpHdrBytes.byteLength);
  if (bpv.getUint32(0, littleEndian) !== BPTREE_MAGIC_LE) {
    throw new GenomicsFormatError('Invalid BigWig B+ tree magic.');
  }
  const keySize = bpv.getUint32(8, littleEndian);
  const valSize = bpv.getUint32(12, littleEndian);
  const chromMap = Object.create(null);
  const chromBounds = Object.create(null);
  const chroms = [];
  const decoder = new TextDecoder('utf-8');

  const nodeStack = [chromosomeTreeOffset + 32];
  let visited = 0;
  while (nodeStack.length) {
    signal?.throwIfAborted();
    if (++visited > 10_000) throw new GenomicsFormatError('BigWig B+ tree traversal exceeded node safety limit.');
    const nodeOff = nodeStack.pop();
    const nh = await readSourceSlice(bwSource, nodeOff, nodeOff + 4);
    if (nh.byteLength < 4) throw new GenomicsFormatError('Truncated BigWig B+ tree node.');
    const isLeaf = nh[0] !== 0;
    const count = new DataView(nh.buffer, nh.byteOffset, 4).getUint16(2, littleEndian);
    const itemSize = isLeaf ? (keySize + valSize) : (keySize + 8);
    const body = await readSourceSlice(bwSource, nodeOff + 4, nodeOff + 4 + count * itemSize);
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
  };
}

function rtreeOverlaps(startChrom, startBase, endChrom, endBase, targetId, qStart, qEnd) {
  if (endChrom < targetId || startChrom > targetId) return false;
  if (endChrom === targetId && endBase <= qStart) return false;
  if (startChrom === targetId && startBase >= qEnd) return false;
  return true;
}

/** Query a local BigWig (`.bw`/`.bigwig`) file over `[start, end)` via R-tree `File.slice()` random access. */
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
    return { chrom, start, end, intervals: [], minVal: 0, maxVal: 0, totalSummary: hdr.totalSummary, chromBounds: hdr.chromBounds, bytesRead: 0 };
  }
  const { id: targetId } = hdr.chromMap[resolvedName];

  // Read R-tree header (48 bytes)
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
    bytesRead += nh.byteLength;
    const isLeaf = nh[0] !== 0;
    const count = new DataView(nh.buffer, nh.byteOffset, 4).getUint16(2, le);
    const entrySize = isLeaf ? 32 : 24;
    const body = await readSourceSlice(bwSource, nodeOff + 4, nodeOff + 4 + count * entrySize);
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

  for (const blk of dataBlocks) {
    signal?.throwIfAborted();
    const raw = await readSourceSlice(bwSource, blk.dataOffset, blk.dataOffset + blk.dataSize);
    bytesRead += raw.byteLength;
    const payload = hdr.uncompressBufSize > 0 ? unzlibSync(raw) : raw;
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
 * Build a spec-compliant little-endian UCSC BigWig v4 binary file from chromosome sizes and bedGraph intervals.
 */
export function buildBigWigBytes(chromSizes, intervals, { itemsPerBlock = 256 } = {}) {
  const encoder = new TextEncoder();
  const chromEntries = Object.entries(chromSizes).sort(([a], [b]) => a.localeCompare(b));
  const chromIdMap = new Map(chromEntries.map(([name], idx) => [name, idx]));
  const keySize = Math.max(8, ...chromEntries.map(([name]) => encoder.encode(name).byteLength + 1));

  // Group and sort intervals by (chromId, start)
  const sorted = intervals
    .filter((iv) => chromIdMap.has(iv.chrom) && iv.end > iv.start && Number.isFinite(iv.value))
    .map((iv) => ({ chromId: chromIdMap.get(iv.chrom), start: iv.start, end: iv.end, value: iv.value }))
    .sort((a, b) => a.chromId - b.chromId || a.start - b.start);

  // Compute totalSummary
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

  // Section 1: 64-byte header + 40-byte totalSummary
  const totalSummaryOffset = 64;
  const chromosomeTreeOffset = 104;

  // Section 2: B+ tree (32-byte header + 4-byte leaf header + entries * (keySize + 8))
  const bpSize = 32 + 4 + chromEntries.length * (keySize + 8);
  const bpBuf = new Uint8Array(bpSize);
  const bpv = new DataView(bpBuf.buffer);
  bpv.setUint32(0, BPTREE_MAGIC_LE, true);
  bpv.setUint32(4, Math.max(1, chromEntries.length), true);
  bpv.setUint32(8, keySize, true);
  bpv.setUint32(12, 8, true);
  bpv.setBigUint64(16, BigInt(chromEntries.length), true);
  bpBuf[32] = 1; // isLeaf = true
  bpv.setUint16(34, chromEntries.length, true);
  let bpPos = 36;
  for (const [name, size] of chromEntries) {
    const nb = encoder.encode(name);
    bpBuf.set(nb, bpPos);
    bpv.setUint32(bpPos + keySize, chromIdMap.get(name), true);
    bpv.setUint32(bpPos + keySize + 4, size, true);
    bpPos += keySize + 8;
  }

  // Section 3: Data blocks (4-byte dataCount prefix + zlib-compressed bedGraph sections)
  const fullDataOffset = chromosomeTreeOffset + bpSize;
  const compressedSections = [];
  let maxUncompressed = 0;
  let curOffset = fullDataOffset + 4;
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
    rv.setUint32(12, 0, true); // itemStep
    rv.setUint32(16, 0, true); // itemSpan
    raw[20] = 1; // bedGraph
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

  // Section 4: R-tree (48-byte header + 4-byte leaf header + sections * 32)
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
  rtBuf[48] = 1; // isLeaf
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

  const totalBytes = fullIndexOffset + rtSize;
  const out = new Uint8Array(totalBytes);
  const ov = new DataView(out.buffer);
  // Header
  ov.setUint32(0, BIGWIG_MAGIC_LE, true);
  ov.setUint16(4, 4, true); // version 4
  ov.setUint16(6, 0, true); // zoomLevels
  ov.setBigUint64(8, BigInt(chromosomeTreeOffset), true);
  ov.setBigUint64(16, BigInt(fullDataOffset), true);
  ov.setBigUint64(24, BigInt(fullIndexOffset), true);
  ov.setUint16(32, 0, true);
  ov.setUint16(34, 0, true);
  ov.setBigUint64(36, 0n, true);
  ov.setBigUint64(44, BigInt(totalSummaryOffset), true);
  ov.setUint32(52, maxUncompressed, true);
  ov.setBigUint64(56, 0n, true);
  // Total summary
  ov.setBigUint64(64, BigInt(basesCovered), true);
  ov.setFloat64(72, minVal, true);
  ov.setFloat64(80, maxVal, true);
  ov.setFloat64(88, sumData, true);
  ov.setFloat64(96, sumSquares, true);
  // B+ tree
  out.set(bpBuf, chromosomeTreeOffset);
  // Data count + blocks
  ov.setUint32(fullDataOffset, compressedSections.length, true);
  for (const sec of compressedSections) out.set(sec.bytes, sec.offset);
  // R-tree
  out.set(rtBuf, fullIndexOffset);
  return out;
}

// ============================================================================
// BAM + BAI BINARY READER, COVERAGE QC PIPELINE, AND BUILDER
// ============================================================================

const BAM_SEQ_ALPHABET = '=ACMGRSVTWYHKDBN';

/** Parse a binary BAM header (`BAM\x01`, SAM header text, and reference dictionary). */
export async function parseBamHeader(bamSource, { signal } = {}) {
  let coff = 0;
  let buf = new Uint8Array(0);
  let blocksRead = 0;
  const decoder = new TextDecoder('utf-8');

  async function ensureBytes(needed) {
    while (buf.byteLength < needed) {
      signal?.throwIfAborted();
      if (++blocksRead > 512) throw new GenomicsFormatError('BAM header exceeds 512 BGZF blocks.');
      const blk = await readBgzfBlockAt(bamSource, coff);
      if (!blk || blk.isEof) throw new GenomicsFormatError('Truncated BAM header.');
      const merged = new Uint8Array(buf.byteLength + blk.data.byteLength);
      merged.set(buf, 0);
      merged.set(blk.data, buf.byteLength);
      buf = merged;
      coff = blk.nextCoffset;
    }
  }

  await ensureBytes(8);
  if (buf[0] !== 66 || buf[1] !== 65 || buf[2] !== 77 || buf[3] !== 1) {
    throw new GenomicsFormatError('Invalid BAM magic header (expected BAM\\1).');
  }
  const lText = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, true);
  await ensureBytes(8 + lText + 4);
  const headerText = decoder.decode(buf.subarray(8, 8 + lText));
  let pos = 8 + lText;
  const nRef = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getInt32(pos, true);
  pos += 4;
  if (nRef < 0 || nRef > 2_000_000) throw new GenomicsFormatError(`Invalid BAM reference count (${nRef}).`);

  const refs = [];
  const chromBounds = Object.create(null);
  for (let i = 0; i < nRef; i++) {
    await ensureBytes(pos + 4);
    const lName = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(pos, true);
    pos += 4;
    await ensureBytes(pos + lName + 4);
    const name = decoder.decode(buf.subarray(pos, pos + lName)).replace(/\0+$/, '');
    pos += lName;
    const length = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(pos, true);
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
    trailingBytes: buf.subarray(pos),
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
  if (blockSize < 32 || offset + 4 + blockSize > bytes.byteLength) return null;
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
    // M(0), =(7), X(8) consume reference AND count toward aligned coverage
    if (op === 0 || op === 7 || op === 8) {
      if (len > 0) alignedBlocks.push([refCursor, refCursor + len]);
      refCursor += len;
    } else if (op === 2 || op === 3) {
      // D(2) and N(3) consume reference without base coverage (samtools depth semantics)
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
    if (!blk || blk.isEof) break;
    coff = blk.nextCoffset;
    const merged = new Uint8Array(carry.byteLength + blk.data.byteLength);
    merged.set(carry, 0);
    merged.set(blk.data, carry.byteLength);
    carry = merged;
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
  signal,
} = {}) {
  const header = await parseBamHeader(bamSource, { signal });
  const refIdx = resolveRefIndex(header.refNames, chrom);
  if (refIdx < 0) {
    return { chrom, start, end, reads: [], totalMatching: 0, truncated: false, bytesRead: 0, refs: header.refs, chromBounds: header.chromBounds };
  }
  const targetName = header.refs[refIdx].name;
  const reads = [];
  let totalMatching = 0;
  let truncated = false;
  let bytesRead = 0;

  if (baiSource) {
    const bai = typeof baiSource?.refs === 'object' ? baiSource : await parseBaiIndex(baiSource);
    const chunks = collectOverlappingChunks(bai.refs[refIdx], start, end);
    for (const ch of chunks) {
      signal?.throwIfAborted();
      const span = await readBgzfVirtualSpan(bamSource, ch.beg, ch.end, { signal });
      bytesRead += span.bytesRead;
      const view = new DataView(span.data.buffer, span.data.byteOffset, span.data.byteLength);
      let offset = 0;
      while (offset + 4 <= span.data.byteLength) {
        const rec = decodeBamRecordFromView(span.data, view, offset, header.refs);
        if (!rec) break;
        offset = rec.nextOffset;
        if (rec.refId !== refIdx) continue;
        if (rec.start >= end) break;
        if (rec.end <= start) continue;
        if ((rec.flag & excludeFlags) !== 0 || rec.mapq < minMapq) continue;
        totalMatching += 1;
        if (reads.length < maxReads) reads.push(rec);
        else truncated = true;
      }
    }
  } else {
    for await (const rec of iterateAllBamRecords(bamSource, header, { signal })) {
      if (rec.refId !== refIdx) continue;
      if (rec.start >= end) break;
      if (rec.end <= start) continue;
      if ((rec.flag & excludeFlags) !== 0 || rec.mapq < minMapq) continue;
      totalMatching += 1;
      if (reads.length < maxReads) reads.push(rec);
      else truncated = true;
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
    refs: header.refs,
    chromBounds: header.chromBounds,
  };
}

function summarizeDepthHistogram(hist, totalBases) {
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

  // Cumulative breadth curve up to max(50, min(maxDepth, 200))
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
    breadthCurve,
  };
}

function accumulateExactSweep(events, regionStart, regionEnd, hist, profileBins = null) {
  const len = Math.max(0, regionEnd - regionStart);
  if (len <= 0) return;
  events.sort((a, b) => a[0] - b[0]);
  let depth = 0;
  let cursor = regionStart;
  let idx = 0;
  while (idx < events.length) {
    const pos = Math.max(regionStart, Math.min(regionEnd, events[idx][0]));
    if (pos > cursor) {
      const span = pos - cursor;
      hist.set(depth, (hist.get(depth) || 0) + span);
      if (profileBins) {
        fillProfileBins(profileBins, regionStart, len, cursor, pos, depth);
      }
      cursor = pos;
    }
    while (idx < events.length && events[idx][0] <= pos) {
      depth += events[idx][1];
      idx += 1;
    }
  }
  if (cursor < regionEnd) {
    const span = regionEnd - cursor;
    hist.set(depth, (hist.get(depth) || 0) + span);
    if (profileBins) {
      fillProfileBins(profileBins, regionStart, len, cursor, regionEnd, depth);
    }
  }
}

function fillProfileBins(bins, regionStart, regionLen, segStart, segEnd, depth) {
  const n = bins.length;
  const binW = regionLen / n;
  const bStart = Math.max(0, Math.floor((segStart - regionStart) / binW));
  const bEnd = Math.min(n - 1, Math.floor((segEnd - 1 - regionStart) / binW));
  for (let b = bStart; b <= bEnd; b++) {
    const bs = regionStart + b * binW;
    const be = regionStart + (b + 1) * binW;
    const ov = Math.max(0, Math.min(segEnd, be) - Math.max(segStart, bs));
    if (ov <= 0) continue;
    bins[b].sumDepth += depth * ov;
    bins[b].sumBp += ov;
    if (depth > bins[b].maxDepth) bins[b].maxDepth = depth;
    if (depth < bins[b].minDepth) bins[b].minDepth = depth;
  }
}

/**
 * Full BAM + optional BAI + optional BED target coverage QC pipeline.
 * Computes exact per-base depth distributions via sweep-line events (independent of contig length),
 * breadth of coverage (1x..50x), MAPQ & flag breakdowns, insert-size median, and binned depth profile.
 */
export async function analyzeBamCoverage(bamSource, {
  baiSource = null,
  bedSource = null,
  minMapq = 0,
  excludeFlags = 0x704,
  targetDepth = 20,
  maxReads = 500_000,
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

  let bai = null;
  if (baiSource) {
    bai = await parseBaiIndex(baiSource);
  }

  const eventsByRef = new Map();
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
  let truncated = false;
  const mapqBins = [0, 0, 0, 0, 0, 0, 0]; // 0, 1-9, 10-19, 20-29, 30-39, 40-49, 50+
  const insertSizes = [];

  for await (const rec of iterateAllBamRecords(bamSource, header, { signal })) {
    totalReads += 1;
    if (totalReads > maxReads) {
      truncated = true;
      warnings.push(`Read limit (${maxReads.toLocaleString()}) reached; statistics reflect the first ${maxReads.toLocaleString()} records.`);
      break;
    }
    if ((rec.flag & 0x04) !== 0 || rec.refId < 0) {
      unmappedReads += 1;
      continue;
    }
    mappedReads += 1;
    if (rec.flag & 0x400) duplicateReads += 1;
    if (rec.flag & 0x100) secondaryReads += 1;
    if (rec.flag & 0x800) supplementaryReads += 1;
    if (rec.flag & 0x02) properlyPairedReads += 1;

    if ((rec.flag & excludeFlags) !== 0 || rec.mapq < minMapq) {
      filteredOutReads += 1;
      continue;
    }
    mapqSum += rec.mapq;
    mapqCount += 1;
    const mqIdx = rec.mapq === 0 ? 0 : Math.min(6, Math.floor(rec.mapq / 10) + 1);
    mapqBins[mqIdx] += 1;
    if ((rec.flag & 0x02) && rec.tlen > 0 && rec.tlen <= 10_000 && insertSizes.length < 50_000) {
      insertSizes.push(rec.tlen);
    }

    readCountByRef.set(rec.refId, (readCountByRef.get(rec.refId) || 0) + 1);
    let evs = eventsByRef.get(rec.refId);
    if (!evs) {
      evs = [];
      eventsByRef.set(rec.refId, evs);
    }
    for (const [s, e] of rec.alignedBlocks) {
      evs.push([s, 1], [e, -1]);
    }
  }

  insertSizes.sort((a, b) => a - b);
  const medianInsertSize = insertSizes.length ? insertSizes[Math.floor(insertSizes.length / 2)] : null;

  const globalHist = new Map();
  let totalTargetBases = 0;
  const regionSummaries = [];
  let profileContig = null;
  let profileBins = null;

  if (targets && targets.length) {
    // Evaluate exact coverage over each BED target interval
    const targetsByRef = new Map();
    for (const iv of targets) {
      const rId = resolveRefIndex(header.refNames, iv.chrom);
      if (rId < 0) continue;
      if (!targetsByRef.has(rId)) targetsByRef.set(rId, []);
      targetsByRef.get(rId).push(iv);
    }
    for (const [rId, ivList] of targetsByRef.entries()) {
      const ref = header.refs[rId];
      const allEvs = eventsByRef.get(rId) || [];
      for (const iv of ivList) {
        const s = Math.max(0, Math.min(ref.length, iv.start));
        const e = Math.max(s, Math.min(ref.length, iv.end));
        if (e <= s) continue;
        const localEvs = [];
        let carryDepth = 0;
        for (const [pos, delta] of allEvs) {
          if (pos <= s) carryDepth += delta;
          else if (pos < e) localEvs.push([pos, delta]);
        }
        if (carryDepth !== 0) localEvs.push([s, carryDepth]);
        const localHist = new Map();
        accumulateExactSweep(localEvs, s, e, localHist);
        for (const [d, c] of localHist.entries()) {
          globalHist.set(d, (globalHist.get(d) || 0) + c);
        }
        const len = e - s;
        totalTargetBases += len;
        const st = summarizeDepthHistogram(localHist, len);
        regionSummaries.push({
          name: iv.name || `${ref.name}:${s + 1}-${e}`,
          chrom: ref.name,
          start: s,
          end: e,
          length: len,
          reads: readCountByRef.get(rId) || 0,
          ...st,
        });
      }
    }
  }

  // Always compute per-contig summary + binned profile on primary covered contig
  const contigSummaries = [];
  const primaryRef = header.refs.find((r) => (readCountByRef.get(r.id) || 0) > 0) || header.refs[0];
  for (const ref of header.refs) {
    const evs = (eventsByRef.get(ref.id) || []).slice();
    const localHist = new Map();
    let bins = null;
    if (primaryRef && ref.id === primaryRef.id) {
      profileContig = ref;
      const nBins = Math.min(240, Math.max(20, ref.length));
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
    if (!targets || !targets.length) {
      for (const [d, c] of localHist.entries()) {
        globalHist.set(d, (globalHist.get(d) || 0) + c);
      }
      totalTargetBases += ref.length;
    }
    const st = summarizeDepthHistogram(localHist, ref.length);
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

  const globalStats = summarizeDepthHistogram(globalHist, totalTargetBases);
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
    hasTargets: Boolean(targets && targets.length),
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
    profileContig: profileContig ? profileContig.name : null,
    profileLength: profileContig ? profileContig.length : 0,
    profile,
    perContig: contigSummaries,
    perTarget: regionSummaries,
    truncated,
    warnings,
  };
}

/**
 * Build a spec-compliant BGZF-compressed `.bam` and matching binary `.bai` index
 * from reference definitions `[{ name, length }]` and coordinate-sorted read descriptors.
 */
export function buildBamAndBaiBytes(refs, reads, { blockBytes = 16384 } = {}) {
  const encoder = new TextEncoder();
  const samHeaderLines = ['@HD\tVN:1.6\tSO:coordinate'];
  for (const r of refs) samHeaderLines.push(`@SQ\tSN:${r.name}\tLN:${r.length}`);
  const headerTextBytes = encoder.encode(`${samHeaderLines.join('\n')}\n`);

  // Header binary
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
  hdrRaw[0] = 66; hdrRaw[1] = 65; hdrRaw[2] = 77; hdrRaw[3] = 1; // BAM\1
  hv.setUint32(4, headerTextBytes.byteLength, true);
  hdrRaw.set(headerTextBytes, 8);
  hv.setInt32(8 + headerTextBytes.byteLength, refs.length, true);
  let hp = 12 + headerTextBytes.byteLength;
  for (const rp of refParts) {
    hdrRaw.set(rp, hp);
    hp += rp.byteLength;
  }

  const bgzfParts = [];
  let coffset = 0;
  function emitBgzfChunk(rawPayload) {
    const startOff = coffset;
    const encoded = encodeBgzf(rawPayload, { blockSize: 60000 });
    const withoutEof = encoded.subarray(0, encoded.byteLength - 28);
    bgzfParts.push(withoutEof);
    coffset += withoutEof.byteLength;
    return startOff;
  }

  emitBgzfChunk(hdrRaw);

  const sortedReads = [...reads].sort((a, b) => (a.refId - b.refId) || (a.pos - b.pos));
  const refRecords = refs.map(() => []);
  const mappedCounts = new Array(refs.length).fill(0);
  const unmappedCounts = new Array(refs.length).fill(0);

  let curRecs = [];
  let curLen = 0;

  function encodeRead(r) {
    const nameBytes = encoder.encode(`${r.name || 'read'}\0`);
    const cigarOps = r.cigar || [[0, r.seq ? r.seq.length : 100]]; // [opCode, len]
    const seqStr = (r.seq || 'A'.repeat(cigarOps.reduce((s, [op, l]) => s + ((op === 0 || op === 1 || op === 4 || op === 7 || op === 8) ? l : 0), 0))).toUpperCase();
    const lSeq = seqStr.length;
    const seqByteLen = Math.ceil(lSeq / 2);
    const blockSize = 32 + nameBytes.byteLength + cigarOps.length * 4 + seqByteLen + lSeq;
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
    for (let i = 0; i < lSeq; i++) buf[p++] = r.qual ?? 35;
    return { bytes: buf, refId: r.refId, beg: r.pos, end: endPos, flag: r.flag ?? 0 };
  }

  function flushReads() {
    if (!curRecs.length) return;
    const raw = new Uint8Array(curLen);
    let p = 0;
    const local = [];
    for (const rec of curRecs) {
      const uStart = p;
      raw.set(rec.bytes, p);
      p += rec.bytes.byteLength;
      local.push({ ...rec, uStart, uEnd: p });
    }
    const blockCoff = emitBgzfChunk(raw);
    for (const rec of local) {
      if (rec.refId >= 0 && rec.refId < refs.length) {
        if ((rec.flag & 0x04) === 0) {
          mappedCounts[rec.refId] += 1;
          refRecords[rec.refId].push({
            beg: rec.beg,
            end: rec.end,
            vBeg: makeVirtualOffset(blockCoff, rec.uStart),
            vEnd: makeVirtualOffset(blockCoff, rec.uEnd),
          });
        } else {
          unmappedCounts[rec.refId] += 1;
        }
      }
    }
    curRecs = [];
    curLen = 0;
  }

  for (const r of sortedReads) {
    const enc = encodeRead(r);
    if (curLen + enc.bytes.byteLength > blockBytes && curLen > 0) flushReads();
    curRecs.push(enc);
    curLen += enc.bytes.byteLength;
  }
  flushReads();

  const eofBlock = encodeBgzf(new Uint8Array(0));
  bgzfParts.push(eofBlock);
  coffset += eofBlock.byteLength;
  const bamBytes = new Uint8Array(coffset);
  let wp = 0;
  for (const part of bgzfParts) {
    bamBytes.set(part, wp);
    wp += part.byteLength;
  }

  // Build uncompressed BAI binary
  const baiParts = [];
  const baiHdr = new Uint8Array(8);
  baiHdr[0] = 66; baiHdr[1] = 65; baiHdr[2] = 73; baiHdr[3] = 1; // BAI\1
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
    // Pseudo-bin 37450 with mapped/unmapped counts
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
