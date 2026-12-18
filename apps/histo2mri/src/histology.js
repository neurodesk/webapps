// Reads a histology slide for the mounting preview only: its size, what it says about its pixel
// size, and a downsampled RGBA copy at most PREVIEW_SIDE pixels on its long side. The file itself
// is never changed; the exported command names it as it is. Whole-slide TIFFs are read from the
// File range by range and decoded in bands, so a large slide never sits decoded in memory. The
// preview is a Gaussian-weighted downsample (anti-aliased, as histo2mri smooths before it
// resamples), not a point sample, so a 4 µm slide does not alias into speckle.
import { openTiffPages, parseOmeDescription } from "@neurodesk/webapp-components/file-io/tiff";
import { probeRasterImage } from "@neurodesk/webapp-components/file-io/raster-image";
import { pixelSizeFromTiff } from "./spec.js";

export const PREVIEW_SIDE = 1024;
// Bytes of one decoded band of a large TIFF (16-bit RGB at worst).
const BAND_BYTES = 64 * 1024 * 1024;
// PNG and JPEG are decoded whole by the browser; refuse a preview beyond this.
const MAX_RASTER_DECODED_BYTES = 1_500_000_000;

/** Preview size for a width × height image: the long side at most PREVIEW_SIDE. */
export function previewSize(width, height, side = PREVIEW_SIDE) {
  const scale = Math.min(1, side / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

/**
 * @param {File} file
 * @param {{ signal?: AbortSignal, onProgress?: (fraction: number) => void }} [options]
 * @returns {Promise<{ width: number, height: number, format: string, kind: string,
 *   pixel: ReturnType<typeof pixelSizeFromTiff>, preview: { width: number, height: number, data: Uint8ClampedArray } | null, note: string }>}
 */
export async function readHistology(file, { signal, onProgress } = {}) {
  if (!file.size) throw new Error(`${file.name} is empty.`);
  if (/\.tiff?$/i.test(file.name)) return readTiff(file, signal, onProgress);
  const header = probeRasterImage(new Uint8Array(await file.slice(0, 65536).arrayBuffer()));
  if (!header) throw new Error(`${file.name} is not a TIFF, PNG or JPEG image.`);
  const none = { exact: null, hint: null };
  if (header.width * header.height * 4 > MAX_RASTER_DECODED_BYTES) {
    return { width: header.width, height: header.height, format: header.format, kind: header.format, pixel: none, preview: null, note: "too large to preview" };
  }
  const [width, height] = previewSize(header.width, header.height);
  // The browser decodes PNG and JPEG whole; "high" is its smoothest (anti-aliased) resize.
  const bitmap = await createImageBitmap(file, { resizeWidth: width, resizeHeight: height, resizeQuality: "high", imageOrientation: "none" });
  signal?.throwIfAborted();
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d");
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const preview = { width, height, data: context.getImageData(0, 0, width, height).data };
  return { width: header.width, height: header.height, format: header.format, kind: header.format, pixel: none, preview, note: "" };
}

async function readTiff(file, signal, onProgress) {
  const part = await readTiffPart(file, { signal, onProgress });
  const { previewWidth: tw, previewHeight: th, sums, ...info } = part;
  return { ...info, preview: { width: tw, height: th, data: previewFromSums(sums, tw, th) }, note: "" };
}

/**
 * One share of a TIFF's preview: the slide's metadata and the Gaussian sums of the input rows
 * in stripe `part` of `parts` (equal stripes, aligned to the file's strips or tiles). The sums
 * of all the stripes added together are the whole preview, so stripes can be read in parallel
 * workers; previewFromSums turns them into RGBA.
 * @param {File} file
 * @param {{ part?: number, parts?: number, signal?: AbortSignal, onProgress?: (fraction: number) => void }} [options]
 */
export async function readTiffPart(file, { part = 0, parts = 1, signal, onProgress } = {}) {
  const pages = await openTiffPages(file, { signal });
  if (pages.pageCount > 1) throw new Error(`${file.name} holds ${pages.pageCount} full-size pages, a stack rather than one section.`);
  const ome = pages.ome ? parseOmeDescription(pages.description) : null;
  if (ome && (ome.images > 1 || ome.sizeZ > 1 || ome.sizeT > 1)) throw new Error(`${file.name} holds several images; save the section as its own file.`);
  const metadata = pages.metadata;
  const kind = metadata?.kind ?? "baseline";
  const declaredSpacing = metadata?.declaredSpacing
    ?? (pages.resolution ? { x: 1 / pages.resolution.x, y: 1 / pages.resolution.y, z: null, unit: pages.resolution.unit } : null);
  const pixel = pixelSizeFromTiff({ pixelSize: kind === "baseline" ? null : metadata?.pixelSize, declaredSpacing, kind });
  const { width, height } = pages;
  const [previewWidth, previewHeight] = previewSize(width, height);
  const sums = await tiffPreviewSums(pages.tiff, width, height, { part, parts, signal, onProgress });
  return { width, height, format: "tiff", kind, pixel, previewWidth, previewHeight, sums };
}

// geotiff asks the File for each strip or tile on its own, which for a slide stored one row per
// strip is one read per row. Serve those reads from blocks of READ_AHEAD bytes read in one go
// instead, keeping the last two; strips and tiles are stored in order, so a band costs a few reads.
const READ_AHEAD = 8 * 1024 * 1024;
export function readAhead(image) {
  const source = image.source;
  if (!source?.fetch || source.readAhead) return;
  const blocks = [];
  const one = async ({ offset, length }, signal) => {
    if (length > READ_AHEAD / 2) return (await source.fetch([{ offset, length }], signal))[0];
    let block = blocks.find((b) => offset >= b.start && offset + length <= b.end);
    if (!block) {
      const start = offset;
      const end = Math.min(source.fileSize ?? Infinity, offset + READ_AHEAD);
      block = { start, end, bytes: source.fetch([{ offset: start, length: end - start }], signal).then(([bytes]) => bytes) };
      blocks.push(block);
      if (blocks.length > 2) blocks.shift();
    }
    const bytes = await block.bytes;
    return bytes.slice(offset - block.start, offset - block.start + length);
  };
  image.source = { ...source, readAhead: true, fetch: (slices, signal) => Promise.all(slices.map((slice) => one(slice, signal))), close: () => source.close?.() };
}

// The smallest page (the full image or a pyramid level of it) that still covers the preview.
async function previewSource(tiff, width, height, target) {
  let best = await tiff.getImage(0);
  const count = await tiff.getImageCount();
  for (let index = 1; index < count; index++) {
    const image = await tiff.getImage(index);
    const w = image.getWidth();
    const h = image.getHeight();
    const sameShape = Math.abs(w / h - width / height) < 0.02;
    if (sameShape && w >= target[0] && w < best.getWidth()) best = image;
  }
  return best;
}

/**
 * Gaussian downsampling taps from `inSize` input pixels to `outSize` output pixels along one axis:
 * sigma = (scale - 1) / 2 input pixels, histo2mri.preprocessing.anti_alias_sigma_mm in pixels,
 * truncated at ceil(3 sigma) and renormalised where the window meets the image edge. Output
 * pixel k is centred on input coordinate (k + 0.5) * scale - 0.5; at scale 1 it is that pixel.
 * @returns {{ sigma: number, radius: number, start: Int32Array, count: Int32Array, offset: Int32Array, weights: Float32Array }}
 */
export function gaussianTaps(inSize, outSize) {
  const scale = inSize / outSize;
  const sigma = Math.max(0, (scale - 1) / 2);
  const radius = sigma > 0 ? Math.ceil(3 * sigma) : 0;
  const start = new Int32Array(outSize);
  const count = new Int32Array(outSize);
  const offset = new Int32Array(outSize);
  const weights = new Float32Array(outSize * (2 * radius + 2));
  let n = 0;
  for (let k = 0; k < outSize; k++) {
    const centre = (k + 0.5) * scale - 0.5;
    let first;
    let last;
    if (radius === 0) {
      first = last = Math.min(inSize - 1, Math.max(0, Math.round(centre)));
    } else {
      first = Math.max(0, Math.ceil(centre - radius));
      last = Math.min(inSize - 1, Math.floor(centre + radius));
    }
    start[k] = first;
    count[k] = last - first + 1;
    offset[k] = n;
    let sum = 0;
    for (let j = first; j <= last; j++) {
      const w = radius === 0 ? 1 : Math.exp(-((j - centre) ** 2) / (2 * sigma * sigma));
      weights[n + j - first] = w;
      sum += w;
    }
    for (let j = 0; j < count[k]; j++) weights[n + j] /= sum;
    n += count[k];
  }
  return { sigma, radius, start, count, offset, weights: weights.subarray(0, n) };
}

/**
 * A separable Gaussian blur and downsample of an interleaved image to tw × th, fed rows in order
 * (any band size) and holding only the tw × th × channels result: each input row is filtered
 * along x into one tw-wide row and added, with its y weight, to every output row it reaches.
 */
export function createGaussianDownsampler(width, height, tw, th, channels = 3) {
  const xs = gaussianTaps(width, tw);
  const ys = gaussianTaps(height, th);
  const out = new Float32Array(tw * th * channels);
  const row = new Float32Array(tw * channels);
  let first = 0; // the first output row whose window has not yet passed
  return {
    xs,
    ys,
    /** Whether input row y is read at all. */
    used(y) {
      let lo = 0;
      let hi = th - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ys.start[mid] + ys.count[mid] - 1 < y) lo = mid + 1;
        else hi = mid;
      }
      return ys.start[lo] <= y && y < ys.start[lo] + ys.count[lo];
    },
    /** Adds `rows` input rows starting at y0 from `band` (rows × width × channels, interleaved). */
    add(band, y0, rows) {
      for (let r = 0; r < rows; r++) {
        const y = y0 + r;
        while (first < th && ys.start[first] + ys.count[first] - 1 < y) first++;
        if (first >= th || ys.start[first] > y) continue;
        const base = r * width * channels;
        for (let k = 0; k < tw; k++) {
          const s = xs.start[k];
          const o = xs.offset[k];
          const c = xs.count[k];
          for (let ch = 0; ch < channels; ch++) {
            let acc = 0;
            for (let j = 0; j < c; j++) acc += xs.weights[o + j] * band[base + (s + j) * channels + ch];
            row[k * channels + ch] = acc;
          }
        }
        for (let k = first; k < th && ys.start[k] <= y; k++) {
          const w = ys.weights[ys.offset[k] + y - ys.start[k]];
          if (!w) continue;
          const target = k * tw * channels;
          for (let i = 0; i < tw * channels; i++) out[target + i] += w * row[i];
        }
      }
    },
    result: () => out,
  };
}

/** Interleaved Gaussian RGB sums to RGBA bytes, scaled down when the samples exceed 8 bits. */
export function previewFromSums(samples, tw, th) {
  let max = 0;
  for (const value of samples) if (value > max) max = value;
  const scale = max > 255.5 ? 255 / max : 1;
  const data = new Uint8ClampedArray(tw * th * 4);
  for (let i = 0, j = 0; i < samples.length; i += 3, j += 4) {
    data[j] = Math.round(samples[i] * scale);
    data[j + 1] = Math.round(samples[i + 1] * scale);
    data[j + 2] = Math.round(samples[i + 2] * scale);
    data[j + 3] = 255;
  }
  return data;
}

async function tiffPreviewSums(tiff, fullWidth, fullHeight, { part, parts, signal, onProgress }) {
  const target = previewSize(fullWidth, fullHeight);
  const image = await previewSource(tiff, fullWidth, fullHeight, target);
  const width = image.getWidth();
  const height = image.getHeight();
  const [tw, th] = target;
  const sampler = createGaussianDownsampler(width, height, tw, th, 3);
  readAhead(image);
  // Rows are read in bands aligned to the file's strips or tiles, at most BAND_BYTES decoded; a
  // band no output row reaches is skipped. Every row the Gaussian reaches is read.
  const block = Math.max(1, image.getTileHeight?.() || 1);
  const bandRows = Math.max(block, Math.floor(BAND_BYTES / (width * 6) / block) * block);
  const blocks = Math.ceil(height / block);
  const from = Math.min(height, Math.floor((blocks * part) / parts) * block);
  const to = Math.min(height, Math.floor((blocks * (part + 1)) / parts) * block);
  for (let y0 = from; y0 < to; y0 += bandRows) {
    signal?.throwIfAborted();
    const y1 = Math.min(to, y0 + bandRows);
    let needed = false;
    for (let y = y0; y < y1 && !needed; y++) needed = sampler.used(y);
    if (!needed) continue;
    const band = await image.readRGB({ window: [0, y0, width, y1], interleave: true, enableAlpha: false, signal });
    sampler.add(band, y0, y1 - y0);
    onProgress?.((y1 - from) / Math.max(1, to - from));
  }
  onProgress?.(1);
  return sampler.result();
}
