// Banded access to large histology images, without reading the whole file into memory.
//
// A SlideTileSource has `width`, `height` and `readBand(y0, rows, { signal })`, which resolves
// to a Uint8Array of `rows * width` grey values (channel 0) of file rows y0..y0+rows. A raw
// slide to be cleaned is read with `readBandRgb`, which resolves to `rows * width * 3` RGB bytes
// (a grey file is replicated). Every read honours an AbortSignal. Sources only read; mounting
// (rotation, flip) is applied by the engine.

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * Interface of all slide sources (documentation and a base class).
 * @abstract
 */
export class SlideTileSource {
  /** @type {number} */ width = 0;
  /** @type {number} */ height = 0;

  /**
   * @param {number} y0 first file row
   * @param {number} rows number of rows
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<Uint8Array>} rows * width bytes
   */
  // eslint-disable-next-line no-unused-vars
  async readBand(y0, rows, options) {
    throw new Error('readBand is not implemented');
  }

  checkBand(y0, rows) {
    if (!Number.isInteger(y0) || !Number.isInteger(rows) || y0 < 0 || rows <= 0 || y0 + rows > this.height) {
      throw new RangeError(`Rows ${y0}..${y0 + rows} are outside the image (height ${this.height})`);
    }
  }
}

/** A grey image already in memory (row-major, one byte per pixel). */
export class ArraySlideSource extends SlideTileSource {
  constructor(width, height, data) {
    super();
    if (data.length !== width * height) throw new RangeError('data must hold width * height bytes');
    this.width = width;
    this.height = height;
    this.data = data;
  }

  async readBand(y0, rows, { signal } = {}) {
    throwIfAborted(signal);
    this.checkBand(y0, rows);
    return this.data.slice(y0 * this.width, (y0 + rows) * this.width);
  }
}

/** An RGB image already in memory (row-major, three bytes per pixel), e.g. a decoded PNG. */
export class ArrayRgbSlideSource extends SlideTileSource {
  constructor(width, height, data) {
    super();
    if (data.length !== width * height * 3) throw new RangeError('data must hold width * height * 3 bytes');
    this.width = width;
    this.height = height;
    this.data = data;
  }

  async readBand(y0, rows, { signal } = {}) {
    throwIfAborted(signal);
    this.checkBand(y0, rows);
    const out = new Uint8Array(rows * this.width);
    const src = this.data.subarray(y0 * this.width * 3, (y0 + rows) * this.width * 3);
    for (let i = 0; i < out.length; i++) out[i] = src[3 * i];
    return out;
  }

  async readBandRgb(y0, rows, { signal } = {}) {
    throwIfAborted(signal);
    this.checkBand(y0, rows);
    return this.data.slice(y0 * this.width * 3, (y0 + rows) * this.width * 3);
  }
}

/**
 * Random-access bytes of a Blob/File (browser or Node >= 20).
 * @param {Blob} blob
 */
export function blobByteSource(blob) {
  return {
    size: blob.size,
    async read(offset, length, { signal } = {}) {
      throwIfAborted(signal);
      const buf = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      throwIfAborted(signal);
      return buf;
    },
  };
}

/** Random-access bytes of an in-memory buffer. */
export function bufferByteSource(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    size: u8.byteLength,
    async read(offset, length, { signal } = {}) {
      throwIfAborted(signal);
      return u8.subarray(offset, offset + length);
    },
  };
}

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8 };

/**
 * Strip- or tile-organised 8-bit TIFF (classic or BigTIFF; none or Deflate, predictor 1 or 2),
 * read band by band. Only the strips/tiles that a band needs are fetched; decoding runs in the
 * WebAssembly module.
 */
export class TiffSlideSource extends SlideTileSource {
  /**
   * @param {{ size: number, read(offset: number, length: number, o?: { signal?: AbortSignal }): Promise<Uint8Array> }} bytes
   * @param {import('./wasm.js').HmmWasm} wasm
   */
  static async open(bytes, wasm, { signal } = {}) {
    const src = new TiffSlideSource();
    src.bytes = bytes;
    src.wasm = wasm;
    await src.#parse(signal);
    return src;
  }

  async #parse(signal) {
    const head = await this.bytes.read(0, 16, { signal });
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const order = String.fromCharCode(head[0], head[1]);
    if (order !== 'II' && order !== 'MM') throw new Error('Not a TIFF file');
    const le = order === 'II';
    const magic = dv.getUint16(2, le);
    const big = magic === 43;
    if (magic !== 42 && !big) throw new Error('Not a TIFF file');
    const ifdOffset = big ? Number(dv.getBigUint64(8, le)) : dv.getUint32(4, le);
    const nBytes = big ? 8 : 2;
    const cntBuf = await this.bytes.read(ifdOffset, nBytes, { signal });
    const cdv = new DataView(cntBuf.buffer, cntBuf.byteOffset, cntBuf.byteLength);
    const n = big ? Number(cdv.getBigUint64(0, le)) : cdv.getUint16(0, le);
    const entrySize = big ? 20 : 12;
    const ents = await this.bytes.read(ifdOffset + nBytes, n * entrySize, { signal });
    const edv = new DataView(ents.buffer, ents.byteOffset, ents.byteLength);
    const tags = new Map();
    for (let i = 0; i < n; i++) {
      const o = i * entrySize;
      const tag = edv.getUint16(o, le);
      const type = edv.getUint16(o + 2, le);
      const count = big ? Number(edv.getBigUint64(o + 4, le)) : edv.getUint32(o + 4, le);
      const size = (TYPE_SIZE[type] ?? 1) * count;
      const inlineMax = big ? 8 : 4;
      const valOff = o + (big ? 12 : 8);
      let raw;
      if (size <= inlineMax) {
        raw = new DataView(ents.buffer, ents.byteOffset + valOff, inlineMax);
      } else {
        const at = big ? Number(edv.getBigUint64(valOff, le)) : edv.getUint32(valOff, le);
        const b = await this.bytes.read(at, size, { signal });
        raw = new DataView(b.buffer, b.byteOffset, b.byteLength);
      }
      const vals = [];
      for (let k = 0; k < count; k++) {
        switch (type) {
          case 3: vals.push(raw.getUint16(2 * k, le)); break;
          case 4: vals.push(raw.getUint32(4 * k, le)); break;
          case 16: vals.push(Number(raw.getBigUint64(8 * k, le))); break;
          case 1: case 7: vals.push(raw.getUint8(k)); break;
          default: vals.push(null);
        }
        if (count > 16 && ![273, 279, 324, 325].includes(tag)) break;
      }
      tags.set(tag, vals);
    }
    const one = (t, d) => (tags.has(t) ? tags.get(t)[0] : d);
    this.width = one(256, 0);
    this.height = one(257, 0);
    const bits = one(258, 8);
    this.samples = one(277, 1);
    this.compression = one(259, 1);
    this.predictor = one(317, 1);
    const planar = one(284, 1);
    const sampleFormat = one(339, 1);
    if (!this.width || !this.height) throw new Error('TIFF without an image size');
    if (bits !== 8 || sampleFormat !== 1) throw new Error(`Only 8-bit unsigned TIFFs are supported (got ${bits}-bit)`);
    if (this.samples !== 1 && planar !== 1) throw new Error('Planar multi-channel TIFFs are not supported');
    if (![1, 8, 32946].includes(this.compression)) throw new Error(`TIFF compression ${this.compression} is not supported (none or Deflate only)`);
    this.tiled = tags.has(322);
    if (this.tiled) {
      this.blockW = one(322, 0);
      this.blockH = one(323, 0);
      this.offsets = tags.get(324);
      this.counts = tags.get(325);
    } else {
      this.blockW = this.width;
      this.blockH = Math.min(one(278, this.height), this.height);
      this.offsets = tags.get(273);
      this.counts = tags.get(279);
    }
    if (!this.offsets || !this.counts || this.offsets.length !== this.counts.length) throw new Error('TIFF strip/tile tables are missing');
  }

  /** Read blocks [i0, i1] coalescing contiguous runs into single reads. */
  async #readBlocks(indices, signal) {
    const out = new Array(indices.length);
    let k = 0;
    while (k < indices.length) {
      let j = k;
      while (j + 1 < indices.length && this.offsets[indices[j + 1]] === this.offsets[indices[j]] + this.counts[indices[j]]) j++;
      const start = this.offsets[indices[k]];
      const end = this.offsets[indices[j]] + this.counts[indices[j]];
      const buf = await this.bytes.read(start, end - start, { signal });
      for (let q = k; q <= j; q++) {
        const o = this.offsets[indices[q]] - start;
        out[q] = buf.subarray(o, o + this.counts[indices[q]]);
      }
      k = j + 1;
    }
    return out;
  }

  async readBand(y0, rows, { signal } = {}) {
    return this.#read(y0, rows, 1, signal);
  }

  /** RGB rows (channels 0-2; a grey TIFF is replicated): rows * width * 3 bytes. */
  async readBandRgb(y0, rows, { signal } = {}) {
    return this.#read(y0, rows, 3, signal);
  }

  async #read(y0, rows, channels, signal) {
    throwIfAborted(signal);
    this.checkBand(y0, rows);
    const w = this.width;
    const rowBytes = w * channels;
    const out = new Uint8Array(rows * rowBytes);
    const by0 = Math.floor(y0 / this.blockH);
    const by1 = Math.floor((y0 + rows - 1) / this.blockH);
    if (!this.tiled) {
      const idx = [];
      for (let b = by0; b <= by1; b++) idx.push(b);
      const blocks = await this.#readBlocks(idx, signal);
      throwIfAborted(signal);
      const counts = new Uint32Array(blocks.map((b) => b.byteLength));
      const total = blocks.reduce((s, b) => s + b.byteLength, 0);
      const data = new Uint8Array(total);
      let o = 0;
      for (const b of blocks) { data.set(b, o); o += b.byteLength; }
      const wasm = this.wasm;
      wasm.callWith(channels === 3 ? 'hmm_tiff_rows_rgb' : 'hmm_tiff_rows', [new Uint8Array(counts.buffer), data], ([c, d]) => [
        this.compression, this.predictor, this.samples, w, this.blockH, counts.length, c.ptr, d.ptr, d.len,
      ]);
      const dec = wasm.outBytes();
      const firstRow = by0 * this.blockH;
      const off = (y0 - firstRow) * rowBytes;
      if (dec.byteLength < off + rows * rowBytes) throw new Error('TIFF strips are short');
      out.set(dec.subarray(off, off + rows * rowBytes));
      return out;
    }
    const across = Math.ceil(w / this.blockW);
    const spp = this.samples;
    for (let by = by0; by <= by1; by++) {
      const idx = [];
      for (let bx = 0; bx < across; bx++) idx.push(by * across + bx);
      const blocks = await this.#readBlocks(idx, signal);
      throwIfAborted(signal);
      for (let bx = 0; bx < across; bx++) {
        this.wasm.callWith('hmm_tiff_block', [blocks[bx]], ([d]) => [this.compression, this.predictor, spp, this.blockW, this.blockH, 1, d.ptr, d.len]);
        const tile = this.wasm.outBytes();
        const x0 = bx * this.blockW;
        const tw = Math.min(this.blockW, w - x0);
        for (let r = 0; r < this.blockH; r++) {
          const y = by * this.blockH + r;
          if (y < y0 || y >= y0 + rows) continue;
          const src = r * this.blockW * spp;
          const dst = (y - y0) * rowBytes + x0 * channels;
          if (channels === 1) {
            for (let x = 0; x < tw; x++) out[dst + x] = tile[src + x * spp];
          } else {
            for (let x = 0; x < tw; x++) {
              for (let ch = 0; ch < 3; ch++) out[dst + 3 * x + ch] = tile[src + x * spp + (spp >= 3 ? ch : 0)];
            }
          }
        }
      }
    }
    return out;
  }
}
