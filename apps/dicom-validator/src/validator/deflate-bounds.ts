// RFC 1951 raw DEFLATE stream end-of-stream locator.
// Walks compressed DEFLATE blocks without decoding pixel/text payloads into a sliding window,
// returning the exact byte offset immediately following the final block (BFINAL=1, EOB=256),
// or null if the stream is corrupt or prematurely truncated.
//
// This eliminates engine-specific DecompressionStream error-message matching when DICOM
// Deflated Explicit VR Little Endian streams carry trailing 0x00 padding bytes (PS3.5 A.5).

interface HuffmanTable {
  maxBits: number;
  counts: Int32Array;
  symbols: Int32Array;
}

const LENGTH_EXTRA_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];

const DIST_EXTRA_BITS = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

const CODE_LEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function buildHuffman(lengths: number[]): HuffmanTable | null {
  let maxBits = 0;
  for (const len of lengths) {
    if (len > maxBits) maxBits = len;
  }
  if (maxBits > 15) return null;
  const counts = new Int32Array(maxBits + 1);
  for (const len of lengths) {
    if (len > 0) counts[len] += 1;
  }

  // Validate against over-subscribed Huffman tree
  let left = 1;
  for (let b = 1; b <= maxBits; b++) {
    left = (left << 1) - counts[b];
    if (left < 0) return null;
  }

  const offsets = new Int32Array(maxBits + 1);
  let total = 0;
  for (let b = 1; b <= maxBits; b++) {
    offsets[b] = total;
    total += counts[b];
  }
  const symbols = new Int32Array(total);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (len > 0) {
      symbols[offsets[len]++] = sym;
    }
  }
  return { maxBits, counts, symbols };
}

const FIXED_LIT_TABLE = (() => {
  const lens: number[] = [];
  for (let i = 0; i <= 143; i++) lens.push(8);
  for (let i = 144; i <= 255; i++) lens.push(9);
  for (let i = 256; i <= 279; i++) lens.push(7);
  for (let i = 280; i <= 287; i++) lens.push(8);
  return buildHuffman(lens)!;
})();

const FIXED_DIST_TABLE = (() => {
  const lens = Array.from({ length: 32 }, () => 5);
  return buildHuffman(lens)!;
})();

class BitReader {
  private readonly data: Uint8Array;
  bitPos = 0;
  readonly totalBits: number;

  constructor(data: Uint8Array) {
    this.data = data;
    this.totalBits = data.byteLength * 8;
  }

  readBits(n: number): number {
    if (this.bitPos + n > this.totalBits) return -1;
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bitPos >>> 3;
      const bitIdx = this.bitPos & 7;
      val |= ((this.data[byteIdx] >>> bitIdx) & 1) << i;
      this.bitPos += 1;
    }
    return val;
  }

  alignToByte(): void {
    const rem = this.bitPos & 7;
    if (rem !== 0) {
      this.bitPos += 8 - rem;
    }
  }

  readUint16LE(): number {
    if (this.bitPos + 16 > this.totalBits) return -1;
    const off = this.bitPos >>> 3;
    this.bitPos += 16;
    return this.data[off] | (this.data[off + 1] << 8);
  }

  decodeSymbol(table: HuffmanTable): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      if (this.bitPos >= this.totalBits) return -1;
      const bit = (this.data[this.bitPos >>> 3] >>> (this.bitPos & 7)) & 1;
      this.bitPos += 1;
      code = (code << 1) | bit;
      const count = table.counts[len];
      if (code - count < first) {
        return table.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
    }
    return -1;
  }
}

function readDynamicTables(reader: BitReader): { litTable: HuffmanTable; distTable: HuffmanTable } | null {
  const hlit = reader.readBits(5);
  const hdist = reader.readBits(5);
  const hclen = reader.readBits(4);
  if (hlit < 0 || hdist < 0 || hclen < 0) return null;

  const numLit = hlit + 257;
  const numDist = hdist + 1;
  const numCodeLen = hclen + 4;
  if (numLit > 286 || numDist > 32) return null;

  const codeLenLengths = new Array<number>(19).fill(0);
  for (let i = 0; i < numCodeLen; i++) {
    const bits = reader.readBits(3);
    if (bits < 0) return null;
    codeLenLengths[CODE_LEN_ORDER[i]] = bits;
  }
  const codeLenTable = buildHuffman(codeLenLengths);
  if (!codeLenTable) return null;

  const totalLens = numLit + numDist;
  const combined: number[] = [];
  while (combined.length < totalLens) {
    const sym = reader.decodeSymbol(codeLenTable);
    if (sym < 0) return null;
    if (sym < 16) {
      combined.push(sym);
    } else if (sym === 16) {
      if (combined.length === 0) return null;
      const repeat = reader.readBits(2);
      if (repeat < 0) return null;
      const prev = combined[combined.length - 1];
      for (let i = 0; i < repeat + 3; i++) combined.push(prev);
    } else if (sym === 17) {
      const repeat = reader.readBits(3);
      if (repeat < 0) return null;
      for (let i = 0; i < repeat + 3; i++) combined.push(0);
    } else if (sym === 18) {
      const repeat = reader.readBits(7);
      if (repeat < 0) return null;
      for (let i = 0; i < repeat + 11; i++) combined.push(0);
    } else {
      return null;
    }
  }
  if (combined.length > totalLens) return null;

  const litTable = buildHuffman(combined.slice(0, numLit));
  const distTable = buildHuffman(combined.slice(numLit));
  if (!litTable || !distTable) return null;
  return { litTable, distTable };
}

/**
 * Returns the exact byte length of a valid raw DEFLATE stream (RFC 1951),
 * ignoring any trailing padding bytes after the final block, or null if truncated/invalid.
 */
export function findRawDeflateEnd(data: Uint8Array): number | null {
  if (data.byteLength === 0) return null;
  const reader = new BitReader(data);

  while (true) {
    const bfinal = reader.readBits(1);
    const btype = reader.readBits(2);
    if (bfinal < 0 || btype < 0) return null;

    if (btype === 0) {
      // Stored (uncompressed) block
      reader.alignToByte();
      const len = reader.readUint16LE();
      const nlen = reader.readUint16LE();
      if (len < 0 || nlen < 0 || ((len ^ 0xffff) !== nlen)) return null;
      if (reader.bitPos + len * 8 > reader.totalBits) return null;
      reader.bitPos += len * 8;
    } else if (btype === 1 || btype === 2) {
      let litTable: HuffmanTable;
      let distTable: HuffmanTable;
      if (btype === 1) {
        litTable = FIXED_LIT_TABLE;
        distTable = FIXED_DIST_TABLE;
      } else {
        const dyn = readDynamicTables(reader);
        if (!dyn) return null;
        litTable = dyn.litTable;
        distTable = dyn.distTable;
      }

      while (true) {
        const sym = reader.decodeSymbol(litTable);
        if (sym < 0) return null;
        if (sym < 256) continue;
        if (sym === 256) break;
        const lenIdx = sym - 257;
        if (lenIdx >= LENGTH_EXTRA_BITS.length) return null;
        const lenExtra = LENGTH_EXTRA_BITS[lenIdx];
        if (lenExtra > 0 && reader.readBits(lenExtra) < 0) return null;

        const distSym = reader.decodeSymbol(distTable);
        if (distSym < 0 || distSym >= DIST_EXTRA_BITS.length) return null;
        const distExtra = DIST_EXTRA_BITS[distSym];
        if (distExtra > 0 && reader.readBits(distExtra) < 0) return null;
      }
    } else {
      // Reserved BTYPE 3 is invalid per RFC 1951
      return null;
    }

    if (bfinal === 1) {
      return Math.ceil(reader.bitPos / 8);
    }
  }
}

/** Checks for a valid RFC 1950 zlib header (DEFLATE method + header checksum) and returns raw payload slice. */
export function unwrapZlibRawSlice(data: Uint8Array): Uint8Array | null {
  if (data.byteLength < 6) return null;
  const cmf = data[0];
  const flg = data[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) return null;
  const hasDict = (flg & 0x20) !== 0;
  const start = hasDict ? 6 : 2;
  const end = findRawDeflateEnd(data.subarray(start));
  if (end === null) return null;
  return data.subarray(start, start + end);
}
