// Reads the histology slide at any resolution, a region at a time, for the MRI-on-histology
// tiles (src/mri-on-histo-worker.js). Never holds the whole full-resolution slide:
// - a TIFF is read from the File range by range: the pyramid levels it carries (reduced-resolution
//   pages or SubIFDs) are used as they are, and coarser views are box-averaged from the nearest
//   finer level in full-width bands of BAND_ROWS output rows, kept in an LRU cache;
// - a PNG or JPEG is decoded whole by the browser (as the preview already was) and read the same
//   way;
// - views at or coarser than the page's Gaussian preview are read from that preview, which is
//   already in memory, so the zoomed-out overview appears at once.
// Every read honours an AbortSignal. The file is only read.
import { openTiffPages } from "@neurodesk/webapp-components/file-io/tiff";
import { readAhead } from "./histology.js";

export const BAND_ROWS = 64;
export const DEFAULT_CACHE_BYTES = 128 * 1024 * 1024;
// Source rows decoded per read while a coarse band is box-averaged.
const CHUNK_BYTES = 48 * 1024 * 1024;

function abortError() {
  const error = new Error("The read is no longer wanted.");
  error.name = "AbortError";
  return error;
}

function check(signal) {
  if (signal?.aborted) throw abortError();
}

/** An LRU of bands by key, bounded in bytes. */
export function bandCache(maxBytes = DEFAULT_CACHE_BYTES) {
  const entries = new Map();
  let bytes = 0;
  return {
    get bytes() {
      return bytes;
    },
    get size() {
      return entries.size;
    },
    get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    set(key, entry) {
      const old = entries.get(key);
      if (old) {
        bytes -= old.data.byteLength;
        entries.delete(key);
      }
      entries.set(key, entry);
      bytes += entry.data.byteLength;
      for (const [k, e] of entries) {
        if (bytes <= maxBytes || entries.size <= 1) break;
        entries.delete(k);
        bytes -= e.data.byteLength;
      }
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
  };
}

// Rows of a decoded raster to 8-bit RGB: 16-bit samples are scaled, grey is replicated by readRGB.
function toRgb8(array) {
  if (array instanceof Uint8Array || array instanceof Uint8ClampedArray) return array;
  const out = new Uint8Array(array.length);
  const shift = array instanceof Uint16Array ? 257 : 1;
  for (let i = 0; i < array.length; i++) out[i] = Math.min(255, Math.round(array[i] / shift));
  return out;
}

// Same-aspect pages smaller than page 0, and page 0's SubIFDs (OME-TIFF pyramids).
async function pyramidPages(tiff, first) {
  const width = first.getWidth();
  const height = first.getHeight();
  const pages = [first];
  const sameShape = (image) => {
    const w = image.getWidth();
    const h = image.getHeight();
    return w < width && h < height && Math.abs(w / h - width / height) < 0.02 * (width / height);
  };
  const count = await tiff.getImageCount();
  for (let index = 1; index < count; index++) {
    const image = await tiff.getImage(index);
    if (sameShape(image)) pages.push(image);
  }
  const directory = first.fileDirectory;
  if (directory?.hasTag?.("SubIFDs") && tiff.parser?.parseFileDirectoryAt) {
    const offsets = await directory.loadValue("SubIFDs");
    for (const offset of Array.from(offsets ?? [], Number)) {
      try {
        const ifd = await tiff.parser.parseFileDirectoryAt(offset);
        const image = new first.constructor(ifd, tiff.littleEndian, tiff.cache, tiff.source);
        if (sameShape(image)) pages.push(image);
      } catch {
        // A SubIFD geotiff cannot read is skipped; the finer levels still serve the view.
      }
    }
  }
  pages.sort((a, b) => b.getWidth() - a.getWidth());
  return pages;
}

/**
 * Sources of one slide, finest first: { width, height, scaleX, scaleY (full-resolution pixels
 * per source pixel), readRows(y0, y1, signal) → RGB rows }.
 */
async function slideSources(file) {
  if (/\.tiff?$/i.test(file.name)) {
    const pages = await openTiffPages(file);
    const first = pages.tiff.getImage ? await pages.tiff.getImage(0) : null;
    if (!first) throw new Error(`${file.name} has no image.`);
    const images = await pyramidPages(pages.tiff, first);
    const W = first.getWidth();
    const H = first.getHeight();
    return {
      width: W,
      height: H,
      kind: images.length > 1 ? "pyramidal TIFF" : "TIFF",
      sources: images.map((image) => {
        readAhead(image);
        const width = image.getWidth();
        const height = image.getHeight();
        return {
          width,
          height,
          scaleX: W / width,
          scaleY: H / height,
          async readRows(y0, y1, signal) {
            check(signal);
            const rows = await image.readRGB({ window: [0, y0, width, y1], interleave: true, enableAlpha: false, signal });
            check(signal);
            return toRgb8(rows);
          },
        };
      }),
    };
  }
  const bitmap = await createImageBitmap(file, { imageOrientation: "none" });
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = context.getImageData(0, 0, width, height).data;
  canvas.width = canvas.height = 1;
  return {
    width,
    height,
    kind: "raster",
    sources: [{
      width,
      height,
      scaleX: 1,
      scaleY: 1,
      async readRows(y0, y1, signal) {
        check(signal);
        const out = new Uint8Array((y1 - y0) * width * 3);
        for (let i = 0, j = y0 * width * 4; i < out.length; i += 3, j += 4) {
          out[i] = rgba[j];
          out[i + 1] = rgba[j + 1];
          out[i + 2] = rgba[j + 2];
        }
        return out;
      },
    }],
  };
}

/**
 * Which source and box factor serve a view at `downsample` full-resolution pixels per view pixel:
 * the preview when it is at least as fine, else the coarsest source no coarser than the view,
 * box-averaged by the largest whole factor that stays no coarser.
 */
export function chooseSource(sources, downsample, preview) {
  if (preview && downsample >= Math.max(preview.scaleX, preview.scaleY) * 0.999) return { source: preview, factor: 1, preview: true };
  let best = sources[0];
  for (const source of sources) if (Math.max(source.scaleX, source.scaleY) <= downsample * 1.001 && source.width < best.width) best = source;
  const factor = Math.max(1, Math.floor(downsample / Math.max(best.scaleX, best.scaleY) + 1e-6));
  return { source: best, factor, preview: false };
}

/**
 * Open a slide for region reads.
 * @param {File} file
 * @param {{ preview?: { width: number, height: number, data: Uint8ClampedArray } | null, cacheBytes?: number }} [options]
 *   `preview` is the page's RGBA preview of the whole slide.
 */
export async function openSlideReader(file, { preview = null, cacheBytes = DEFAULT_CACHE_BYTES } = {}) {
  const slide = await slideSources(file);
  const { width: W, height: H } = slide;
  const previewSource = preview
    ? { width: preview.width, height: preview.height, scaleX: W / preview.width, scaleY: H / preview.height, rgba: preview.data }
    : null;
  const cache = bandCache(cacheBytes);
  const pendingBands = new Map();
  const sourceIndex = new Map(slide.sources.map((source, index) => [source, index]));
  const stats = { bandsRead: 0, bandHits: 0, sourceRowsDecoded: 0 };

  // Band b of source `s` box-averaged by `factor`: BAND_ROWS rows of ceil(width / factor) pixels.
  async function band(source, factor, b, signal) {
    const key = `${sourceIndex.get(source)}:${factor}:${b}`;
    const hit = cache.get(key);
    if (hit) {
      stats.bandHits++;
      return hit;
    }
    // Concurrent readers of one band share its read; an abort by one does not stop the others.
    let pending = pendingBands.get(key);
    if (!pending) {
      const controller = new AbortController();
      pending = { promise: buildBand(source, factor, b, controller.signal), controller, waiters: 0 };
      pendingBands.set(key, pending);
      pending.promise.then((entry) => cache.set(key, entry), () => {}).finally(() => pendingBands.delete(key));
    }
    pending.waiters++;
    try {
      return await new Promise((resolve, reject) => {
        const onAbort = () => reject(abortError());
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.promise.then(resolve, reject).finally(() => signal?.removeEventListener("abort", onAbort));
      });
    } finally {
      pending.waiters--;
      if (pending.waiters === 0 && signal?.aborted) pending.controller.abort();
    }
  }

  async function buildBand(source, factor, b, signal) {
    const outWidth = Math.ceil(source.width / factor);
    const outHeight = Math.ceil(source.height / factor);
    const r0 = b * BAND_ROWS;
    const r1 = Math.min(outHeight, r0 + BAND_ROWS);
    const rows = r1 - r0;
    stats.bandsRead++;
    if (factor === 1) {
      const data = await source.readRows(r0, r1, signal);
      stats.sourceRowsDecoded += rows;
      return { data, width: outWidth, rows, y0: r0 };
    }
    const sums = new Float32Array(rows * outWidth * 3);
    const counts = new Float32Array(rows * outWidth);
    const y0 = r0 * factor;
    const y1 = Math.min(source.height, r1 * factor);
    const chunk = Math.max(factor, Math.floor(CHUNK_BYTES / (source.width * 3) / factor) * factor);
    for (let ys = y0; ys < y1; ys += chunk) {
      const ye = Math.min(y1, ys + chunk);
      const data = await source.readRows(ys, ye, signal);
      stats.sourceRowsDecoded += ye - ys;
      for (let y = ys; y < ye; y++) {
        const o = (Math.floor(y / factor) - r0) * outWidth;
        const base = (y - ys) * source.width * 3;
        for (let x = 0; x < source.width; x++) {
          const k = o + Math.floor(x / factor);
          const s = base + 3 * x;
          sums[3 * k] += data[s];
          sums[3 * k + 1] += data[s + 1];
          sums[3 * k + 2] += data[s + 2];
          counts[k]++;
        }
      }
    }
    const data = new Uint8Array(rows * outWidth * 3);
    for (let k = 0; k < counts.length; k++) {
      const n = counts[k] || 1;
      data[3 * k] = Math.round(sums[3 * k] / n);
      data[3 * k + 1] = Math.round(sums[3 * k + 1] / n);
      data[3 * k + 2] = Math.round(sums[3 * k + 2] / n);
    }
    return { data, width: outWidth, rows, y0: r0 };
  }

  /**
   * RGB of a tile whose pixel (i, j) lies at full-resolution slide position
   * toSlide((x + i + 0.5)·step − 0.5, (y + j + 0.5)·step − 0.5), read bilinearly from the source
   * chosen for `step`; black outside the slide.
   * @param {number[]} toSlide 2D affine [a, b, c, d, e, f] from tile-frame to slide pixels
   */
  async function readTile({ x, y, width, height, step }, toSlide, { signal } = {}) {
    const choice = chooseSource(slide.sources, step, previewSource);
    const { source, factor } = choice;
    const sx = source.scaleX * factor;
    const sy = source.scaleY * factor;
    const workWidth = Math.ceil(source.width / factor);
    const workHeight = Math.ceil(source.height / factor);
    // Work-level coordinates of every tile pixel, from the affine at the tile's corners.
    const px = (u, v) => (toSlide[0] * u + toSlide[1] * v + toSlide[2] + 0.5) / sx - 0.5;
    const py = (u, v) => (toSlide[3] * u + toSlide[4] * v + toSlide[5] + 0.5) / sy - 0.5;
    const us = [(x + 0.5) * step - 0.5, (x + width - 0.5) * step - 0.5];
    const vs = [(y + 0.5) * step - 0.5, (y + height - 0.5) * step - 0.5];
    const cornersX = us.flatMap((u) => vs.map((v) => px(u, v)));
    const cornersY = us.flatMap((u) => vs.map((v) => py(u, v)));
    const out = new Uint8Array(width * height * 3);
    const gx0 = Math.max(0, Math.floor(Math.min(...cornersX)) - 1);
    const gy0 = Math.max(0, Math.floor(Math.min(...cornersY)) - 1);
    const gx1 = Math.min(workWidth - 1, Math.ceil(Math.max(...cornersX)) + 1);
    const gy1 = Math.min(workHeight - 1, Math.ceil(Math.max(...cornersY)) + 1);
    if (gx1 < gx0 || gy1 < gy0) return { rgb: out, choice: describe(choice) };
    // The region, copied out of the preview or the cached bands.
    const rw = gx1 - gx0 + 1;
    const rh = gy1 - gy0 + 1;
    const region = new Uint8Array(rw * rh * 3);
    if (choice.preview) {
      for (let r = 0; r < rh; r++) {
        for (let c = 0; c < rw; c++) {
          const s = 4 * ((gy0 + r) * source.width + gx0 + c);
          const d = 3 * (r * rw + c);
          region[d] = source.rgba[s];
          region[d + 1] = source.rgba[s + 1];
          region[d + 2] = source.rgba[s + 2];
        }
      }
    } else {
      for (let b = Math.floor(gy0 / BAND_ROWS); b <= Math.floor(gy1 / BAND_ROWS); b++) {
        const entry = await band(source, factor, b, signal);
        check(signal);
        const from = Math.max(gy0, entry.y0);
        const to = Math.min(gy1, entry.y0 + entry.rows - 1);
        for (let row = from; row <= to; row++) {
          const s = 3 * ((row - entry.y0) * entry.width + gx0);
          region.set(entry.data.subarray(s, s + 3 * rw), 3 * (row - gy0) * rw);
        }
      }
    }
    for (let j = 0; j < height; j++) {
      const v = (y + j + 0.5) * step - 0.5;
      for (let i = 0; i < width; i++) {
        const u = (x + i + 0.5) * step - 0.5;
        const fx = px(u, v);
        const fy = py(u, v);
        if (!(fx > -0.5 && fy > -0.5 && fx < workWidth - 0.5 && fy < workHeight - 0.5)) continue;
        const cx = Math.min(gx1, Math.max(gx0, fx));
        const cy = Math.min(gy1, Math.max(gy0, fy));
        const x0 = Math.min(gx1, Math.floor(cx));
        const y0 = Math.min(gy1, Math.floor(cy));
        const x1 = Math.min(gx1, x0 + 1);
        const y1 = Math.min(gy1, y0 + 1);
        const wx = cx - x0;
        const wy = cy - y0;
        const a = 3 * ((y0 - gy0) * rw + x0 - gx0);
        const b = 3 * ((y0 - gy0) * rw + x1 - gx0);
        const c = 3 * ((y1 - gy0) * rw + x0 - gx0);
        const d = 3 * ((y1 - gy0) * rw + x1 - gx0);
        const o = 3 * (j * width + i);
        for (let k = 0; k < 3; k++) {
          const top = region[a + k] + wx * (region[b + k] - region[a + k]);
          const bottom = region[c + k] + wx * (region[d + k] - region[c + k]);
          out[o + k] = Math.round(top + wy * (bottom - top));
        }
      }
    }
    return { rgb: out, choice: describe(choice) };
  }

  function describe(choice) {
    if (choice.preview) return "preview";
    return `level ${sourceIndex.get(choice.source)}${choice.factor > 1 ? ` /${choice.factor}` : ""}`;
  }

  return {
    width: W,
    height: H,
    kind: slide.kind,
    levels: slide.sources.map((s) => ({ width: s.width, height: s.height })),
    stats,
    cache,
    readTile,
    dispose() {
      cache.clear();
      for (const pending of pendingBands.values()) pending.controller.abort();
      pendingBands.clear();
    },
  };
}
