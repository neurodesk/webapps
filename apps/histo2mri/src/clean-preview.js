// An approximate cleanslide 0.2.0 on the downsampled preview (histology.js, ≤ 1024 px), so the
// mounting panel can show what --cleanslide will hand to histo2mri. It follows
// cleanslide/stages.py and pipeline.py step by step, with every size converted from µm at the
// preview's own pixel size: grey level (OpenCV RGB2GRAY), background threshold (fixed or the
// "auto" histogram-peak foot), inverted threshold, Gaussian blur + Otsu, square opening, border /
// printed / small component removal, crop to the tissue plus margin, mask-edge smoothing, masked
// RGB, inverted grey, percentile stretch and CLAHE. Bubble inpainting is left out: it only fills
// holes that lie outside the mask. DOM-free and never writes into its input; the original file is
// what cleanslide receives. test/clean-preview.test.js covers it.

/** cleanslide's CleanParams defaults (params.py), in µm, mm² and grey levels. */
export const CLEAN_DEFAULTS = Object.freeze({
  maskBlurUm: 1200,
  maskOpenUm: 1100,
  maxExtent: 0.7,
  minAspect: 1.7,
  printedMaxSd: 45,
  extentMinAreaFraction: 0.05,
  minComponentMm2: 100,
  smoothUm: 150,
  cropMarginUm: 500,
  normaliseLow: 1,
  normaliseHigh: 99,
  claheTileUm: 12000,
  claheClipLimit: 1,
});

/** params.um_to_px: a physical size in pixels, at least one, odd when asked. */
export function umToPx(um, pixelUm, odd = false) {
  if (!(pixelUm > 0)) throw new Error(`The pixel size must be positive, not ${pixelUm}.`);
  let n = Math.max(1, Math.round(um / pixelUm));
  if (odd && n % 2 === 0) n += 1;
  return n;
}

/** OpenCV's 8-bit RGB → grey (fixed point, 14-bit coefficients) of an RGBA buffer. */
export function rgbaToGray(data) {
  const out = new Uint8Array(data.length / 4);
  for (let i = 0, j = 0; j < out.length; i += 4, j++) out[j] = (data[i] * 4899 + data[i + 1] * 9617 + data[i + 2] * 1868 + 8192) >> 14;
  return out;
}

function histogram(values) {
  const hist = new Float64Array(256);
  for (let i = 0; i < values.length; i++) hist[values[i]]++;
  return hist;
}

/** stages.estimate_background_threshold: the foot of the bright background peak. */
export function estimateBackgroundThreshold(gray, shoulder = 0.1) {
  const hist = histogram(gray);
  let mode = 128;
  for (let level = 129; level < 256; level++) if (hist[level] > hist[mode]) mode = level;
  if (hist[mode] <= 0) return 128;
  const floor = hist[mode] * shoulder;
  let level = mode;
  while (level > 1 && hist[level] > floor) level--;
  return level;
}

/** OpenCV's Otsu level for 8-bit data: pixels above it are foreground. */
export function otsuLevel(values) {
  const hist = histogram(values);
  const total = values.length;
  let mu = 0;
  for (let i = 0; i < 256; i++) mu += (i * hist[i]) / total;
  let q1 = 0;
  let mu1 = 0;
  let best = 0;
  let level = 0;
  for (let i = 0; i < 256; i++) {
    const p = hist[i] / total;
    mu1 *= q1;
    q1 += p;
    const q2 = 1 - q1;
    if (Math.min(q1, q2) < 1.1920929e-7 || Math.max(q1, q2) > 1 - 1.1920929e-7) continue;
    mu1 = (mu1 + i * p) / q1;
    const mu2 = (mu - q1 * mu1) / q2;
    const sigma = q1 * q2 * (mu1 - mu2) ** 2;
    if (sigma > best) {
      best = sigma;
      level = i;
    }
  }
  return level;
}

// OpenCV's default border, BORDER_REFLECT_101 (gfedcb|abcdefgh|gfedcba), for any offset.
function reflect101(i, n) {
  if (n === 1) return 0;
  const period = 2 * n - 2;
  const m = ((i % period) + period) % period;
  return m < n ? m : period - m;
}

// OpenCV's fixed kernels for sigma 0 and sizes up to 7 (getGaussianKernel's small_gaussian_tab).
const SMALL_GAUSSIAN = {
  1: [1],
  3: [0.25, 0.5, 0.25],
  5: [0.0625, 0.25, 0.375, 0.25, 0.0625],
  7: [0.03125, 0.109375, 0.21875, 0.28125, 0.21875, 0.109375, 0.03125],
};

/**
 * cv2.GaussianBlur(src, (k, k), 0) on 8-bit data: sigma from the kernel size, reflect-101
 * border, rounded. A kernel far wider than the image is capped (it is near uniform by then).
 */
export function gaussianBlur(src, width, height, size) {
  const k = Math.min(size, 4 * Math.max(width, height) + 1) | 1;
  const half = (k - 1) / 2;
  let weights = SMALL_GAUSSIAN[k];
  if (!weights) {
    const sigma = 0.3 * ((k - 1) * 0.5 - 1) + 0.8;
    weights = new Float64Array(k);
    let sum = 0;
    for (let i = 0; i < k; i++) sum += weights[i] = Math.exp(-((i - half) ** 2) / (2 * sigma * sigma));
    for (let i = 0; i < k; i++) weights[i] /= sum;
  }
  const pass = (input, length, lines, stride, step) => {
    const out = new Float64Array(input.length);
    const index = Int32Array.from({ length: length + k - 1 }, (_, i) => reflect101(i - half, length));
    for (let line = 0; line < lines; line++) {
      const base = line * stride;
      for (let i = 0; i < length; i++) {
        let value = 0;
        for (let t = 0; t < k; t++) value += weights[t] * input[base + index[i + t] * step];
        out[base + i * step] = value;
      }
    }
    return out;
  };
  const rows = pass(src, width, height, width, 1);
  const both = pass(rows, height, width, 1, width);
  const out = new Uint8Array(both.length);
  for (let i = 0; i < both.length; i++) out[i] = Math.min(255, Math.max(0, Math.round(both[i])));
  return out;
}

// Sliding min or max over a window of `size` with OpenCV's anchor (size >> 1), clipped to the
// image: erode and dilate ignore pixels beyond the border.
function slide(input, length, lines, stride, step, size, max) {
  const out = new Uint8Array(input.length);
  const anchor = size >> 1;
  const queue = new Int32Array(length);
  for (let line = 0; line < lines; line++) {
    const base = line * stride;
    let head = 0;
    let tail = 0;
    let next = 0;
    for (let i = 0; i < length; i++) {
      const last = Math.min(length - 1, i + size - 1 - anchor);
      for (; next <= last; next++) {
        const value = input[base + next * step];
        while (tail > head && (max ? input[base + queue[tail - 1] * step] <= value : input[base + queue[tail - 1] * step] >= value)) tail--;
        queue[tail++] = next;
      }
      while (queue[head] < i - anchor) head++;
      out[base + i * step] = input[base + queue[head] * step];
    }
  }
  return out;
}

/** cv2.morphologyEx(mask, MORPH_OPEN, np.ones((n, n))): erosion then dilation. */
export function openSquare(mask, width, height, size) {
  if (size <= 1) return Uint8Array.from(mask);
  const eroded = slide(slide(mask, width, height, width, 1, size, false), height, width, 1, width, size, false);
  return slide(slide(eroded, width, height, width, 1, size, true), height, width, 1, width, size, true);
}

/** 8-connected components of mask > 0: labels (0 = background) and per-label area and box. */
export function components(mask, width, height) {
  const labels = new Int32Array(mask.length);
  const stats = [null];
  const stack = new Int32Array(mask.length);
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    const label = stats.length;
    const stat = { area: 0, x0: width, y0: height, x1: -1, y1: -1 };
    let top = 0;
    stack[top++] = start;
    labels[start] = label;
    while (top) {
      const i = stack[--top];
      const x = i % width;
      const y = (i - x) / width;
      stat.area++;
      if (x < stat.x0) stat.x0 = x;
      if (x > stat.x1) stat.x1 = x;
      if (y < stat.y0) stat.y0 = y;
      if (y > stat.y1) stat.y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const j = ny * width + nx;
          if (mask[j] && !labels[j]) {
            labels[j] = label;
            stack[top++] = j;
          }
        }
      }
    }
    stats.push(stat);
  }
  return { labels, stats };
}

const largestLabel = (stats) => stats.reduce((best, stat, label) => (label && stat.area > (stats[best]?.area ?? -1) ? label : best), 0);

function dropLabels(mask, labels, drop) {
  if (!drop.size) return { mask, dropped: 0 };
  const out = Uint8Array.from(mask);
  for (let i = 0; i < out.length; i++) if (drop.has(labels[i])) out[i] = 0;
  return { mask: out, dropped: drop.size };
}

/** stages.drop_border_components: components touching the edge go, the largest stays. */
export function dropBorderComponents(mask, width, height) {
  const { labels, stats } = components(mask, width, height);
  if (stats.length <= 2) return { mask, dropped: 0 };
  const largest = largestLabel(stats);
  const touching = new Set();
  for (let x = 0; x < width; x++) touching.add(labels[x]).add(labels[(height - 1) * width + x]);
  for (let y = 0; y < height; y++) touching.add(labels[y * width]).add(labels[y * width + width - 1]);
  touching.delete(0);
  touching.delete(largest);
  return dropLabels(mask, labels, touching);
}

/** stages.drop_rectangular_components: filled, elongated, grey-varied bars are print. */
export function dropRectangularComponents(mask, gray, width, height, { maxExtent, minAspect, extentMinAreaFraction, printedMaxSd }) {
  if (maxExtent > 1) return { mask, dropped: 0 };
  const { labels, stats } = components(mask, width, height);
  if (stats.length <= 1) return { mask, dropped: 0 };
  const largest = largestLabel(stats);
  const minArea = stats[largest].area * extentMinAreaFraction;
  const candidates = new Set();
  for (let label = 1; label < stats.length; label++) {
    const { area, x0, y0, x1, y1 } = stats[label];
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    if (area < minArea) continue;
    if (area / (w * h) > maxExtent && Math.max(w / h, h / w) > minAspect) candidates.add(label);
  }
  if (!candidates.size) return { mask, dropped: 0 };
  const sums = new Map([...candidates].map((label) => [label, [0, 0, 0]]));
  for (let i = 0; i < labels.length; i++) {
    const entry = sums.get(labels[i]);
    if (!entry) continue;
    entry[0]++;
    entry[1] += gray[i];
    entry[2] += gray[i] * gray[i];
  }
  const printed = new Set();
  for (const [label, [n, s, s2]] of sums) {
    const mean = s / n;
    if (Math.sqrt(Math.max(0, s2 / n - mean * mean)) > printedMaxSd) printed.add(label);
  }
  if (printed.size === stats.length - 1) printed.delete(largest);
  return dropLabels(mask, labels, printed);
}

/** stages.drop_small_components: pieces under min_area_mm2 go; all small keeps the largest. */
export function dropSmallComponents(mask, width, height, pixelUm, minAreaMm2) {
  if (minAreaMm2 <= 0) return { mask, dropped: 0 };
  const { labels, stats } = components(mask, width, height);
  if (stats.length <= 1) return { mask, dropped: 0 };
  const mm2 = (pixelUm * 1e-3) ** 2;
  const small = new Set();
  for (let label = 1; label < stats.length; label++) if (stats[label].area * mm2 < minAreaMm2) small.add(label);
  if (small.size === stats.length - 1) small.delete(largestLabel(stats));
  return dropLabels(mask, labels, small);
}

/** stages.tissue_bbox: [y0, y1, x0, x1) around the mask plus a margin, or null. */
export function tissueBox(mask, width, height, marginPx) {
  let y0 = height;
  let y1 = -1;
  let x0 = width;
  let x1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
    }
  }
  if (y1 < 0) return null;
  return [Math.max(0, y0 - marginPx), Math.min(height, y1 + 1 + marginPx), Math.max(0, x0 - marginPx), Math.min(width, x1 + 1 + marginPx)];
}

/** numpy.percentile (linear) of a sorted array. */
function percentile(sorted, q) {
  const position = ((sorted.length - 1) * q) / 100;
  const lo = Math.floor(position);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (position - lo);
}

/** cv2.createCLAHE(clipLimit, tileGridSize=(tilesX, tilesY)).apply on 8-bit data. */
export function clahe(src, width, height, tilesX, tilesY, clipLimit) {
  const paddedWidth = Math.ceil(width / tilesX) * tilesX;
  const paddedHeight = Math.ceil(height / tilesY) * tilesY;
  const tileWidth = paddedWidth / tilesX;
  const tileHeight = paddedHeight / tilesY;
  const area = tileWidth * tileHeight;
  const limit = clipLimit > 0 ? Math.max(1, Math.floor((clipLimit * area) / 256)) : Infinity;
  const scale = 255 / area;
  const luts = new Uint8Array(tilesX * tilesY * 256);
  const hist = new Int32Array(256);
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      hist.fill(0);
      for (let y = ty * tileHeight; y < (ty + 1) * tileHeight; y++) {
        const row = reflect101(y, height) * width;
        for (let x = tx * tileWidth; x < (tx + 1) * tileWidth; x++) hist[src[row + reflect101(x, width)]]++;
      }
      if (limit !== Infinity) {
        let clipped = 0;
        for (let i = 0; i < 256; i++) {
          if (hist[i] > limit) {
            clipped += hist[i] - limit;
            hist[i] = limit;
          }
        }
        const batch = Math.floor(clipped / 256);
        let residual = clipped - batch * 256;
        for (let i = 0; i < 256; i++) hist[i] += batch;
        if (residual) {
          const step = Math.max(Math.floor(256 / residual), 1);
          for (let i = 0; i < 256 && residual > 0; i += step, residual--) hist[i]++;
        }
      }
      const lut = (ty * tilesX + tx) * 256;
      let sum = 0;
      for (let i = 0; i < 256; i++) {
        sum += hist[i];
        luts[lut + i] = Math.min(255, Math.round(sum * scale));
      }
    }
  }
  const out = new Uint8Array(src.length);
  for (let y = 0; y < height; y++) {
    const fy = y / tileHeight - 0.5;
    let ty1 = Math.floor(fy);
    const ya = fy - ty1;
    const ty2 = Math.min(ty1 + 1, tilesY - 1);
    ty1 = Math.max(ty1, 0);
    for (let x = 0; x < width; x++) {
      const fx = x / tileWidth - 0.5;
      let tx1 = Math.floor(fx);
      const xa = fx - tx1;
      const tx2 = Math.min(tx1 + 1, tilesX - 1);
      tx1 = Math.max(tx1, 0);
      const v = src[y * width + x];
      const at = (ty, tx) => luts[(ty * tilesX + tx) * 256 + v];
      const value = (at(ty1, tx1) * (1 - xa) + at(ty1, tx2) * xa) * (1 - ya) + (at(ty2, tx1) * (1 - xa) + at(ty2, tx2) * xa) * ya;
      out[y * width + x] = Math.min(255, Math.max(0, Math.round(value)));
    }
  }
  return out;
}

/**
 * The cleaned section from a preview buffer.
 * @param {{ width: number, height: number, data: Uint8ClampedArray }} preview RGBA, never written to
 * @param {{ pixelUm: number, fullWidth: number, fullHeight: number, threshold: number|"auto" }} options
 *   the full-resolution pixel size and size of the slide the preview was taken from
 * @returns {{ width: number, height: number, origin: [number, number], rgb: Uint8ClampedArray,
 *   grey: Uint8ClampedArray, mask: Uint8Array, info: object }} RGBA images of the cropped section
 *   (origin in preview pixels), background black
 */
export function cleanPreview(preview, { pixelUm, fullWidth = preview.width, fullHeight = preview.height, threshold = 240, params = CLEAN_DEFAULTS } = {}) {
  const { width, height, data } = preview;
  // One pixel size, as cleanslide takes it, at the preview's scale.
  const previewUm = pixelUm * ((fullWidth / width + fullHeight / height) / 2);
  const gray = rgbaToGray(data);
  const level = threshold === "auto" ? estimateBackgroundThreshold(gray) : Number(threshold);
  if (!Number.isInteger(level) || level < 0 || level > 255) throw new Error(`Background threshold ${threshold} is not 0–255 or auto.`);
  const coarse = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) coarse[i] = gray[i] > level ? 0 : 255;
  const blurPx = umToPx(params.maskBlurUm, previewUm, true);
  const blurred = gaussianBlur(coarse, width, height, blurPx);
  const otsu = otsuLevel(blurred);
  let mask = blurred;
  for (let i = 0; i < mask.length; i++) mask[i] = mask[i] > otsu ? 255 : 0;
  const openPx = umToPx(params.maskOpenUm, previewUm);
  mask = openSquare(mask, width, height, openPx);
  const border = dropBorderComponents(mask, width, height);
  const printed = dropRectangularComponents(border.mask, gray, width, height, params);
  const small = dropSmallComponents(printed.mask, width, height, previewUm, params.minComponentMm2);
  mask = small.mask;

  // Crop after the mask is finished, as cleanslide does, then smooth the outline.
  const box = tissueBox(mask, width, height, params.cropMarginUm > 0 ? umToPx(params.cropMarginUm, previewUm) : 0) ?? [0, height, 0, width];
  const [y0, y1, x0, x1] = box;
  const w = x1 - x0;
  const h = y1 - y0;
  let cropped = new Uint8Array(w * h);
  const rgbSource = new Uint8Array(w * h * 3);
  const graySource = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = (y + y0) * width + x + x0;
      const to = y * w + x;
      cropped[to] = mask[from];
      graySource[to] = gray[from];
      rgbSource[3 * to] = data[4 * from];
      rgbSource[3 * to + 1] = data[4 * from + 1];
      rgbSource[3 * to + 2] = data[4 * from + 2];
    }
  }
  const smoothPx = params.smoothUm > 0 ? umToPx(params.smoothUm, previewUm, true) : 0;
  if (smoothPx >= 3) {
    cropped = gaussianBlur(cropped, w, h, smoothPx);
    for (let i = 0; i < cropped.length; i++) cropped[i] = cropped[i] > 127 ? 255 : 0;
  }

  // Masked colour, and the inverted grey stretched and equalised inside the tissue.
  const rgb = new Uint8ClampedArray(w * h * 4);
  let inverted = new Uint8Array(w * h);
  let count = 0;
  for (let i = 0; i < w * h; i++) {
    rgb[4 * i + 3] = 255;
    if (!cropped[i]) continue;
    rgb[4 * i] = rgbSource[3 * i];
    rgb[4 * i + 1] = rgbSource[3 * i + 1];
    rgb[4 * i + 2] = rgbSource[3 * i + 2];
    inverted[i] = 255 - graySource[i];
    count++;
  }
  let normalise = null;
  if (count) {
    const inside = new Uint8Array(count);
    for (let i = 0, n = 0; i < w * h; i++) if (cropped[i]) inside[n++] = inverted[i];
    inside.sort();
    const low = percentile(inside, params.normaliseLow);
    const high = percentile(inside, params.normaliseHigh);
    normalise = [low, high];
    if (high > low) {
      const scale = 255 / (high - low);
      for (let i = 0; i < inverted.length; i++) inverted[i] = cropped[i] ? Math.trunc(Math.min(255, Math.max(0, (inverted[i] - low) * scale))) : 0;
    }
  }
  const tilePx = umToPx(params.claheTileUm, previewUm);
  const equalised = clahe(inverted, w, h, Math.max(1, Math.floor(w / tilePx)), Math.max(1, Math.floor(h / tilePx)), params.claheClipLimit);
  const grey = new Uint8ClampedArray(w * h * 4);
  let area = 0;
  for (let i = 0; i < w * h; i++) {
    const value = cropped[i] ? equalised[i] : 0;
    if (cropped[i]) area++;
    grey[4 * i] = grey[4 * i + 1] = grey[4 * i + 2] = value;
    grey[4 * i + 3] = 255;
  }
  return {
    width: w,
    height: h,
    origin: [x0, y0],
    rgb,
    grey,
    mask: cropped,
    info: {
      backgroundThreshold: level,
      previewPixelUm: previewUm,
      maskBlurPx: blurPx,
      maskOpenPx: openPx,
      borderComponentsDropped: border.dropped,
      printedComponentsDropped: printed.dropped,
      smallComponentsDropped: small.dropped,
      maskAreaPx: area,
      normalise,
    },
  };
}
