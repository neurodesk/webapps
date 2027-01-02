// Color conversions and Ruifrok & Johnston Beer-Lambert stain deconvolution
// matching scikit-image 0.18.3 / HistoQC 2.0.0 definitions.

/**
 * Stain separation matrices from scikit-image (`skimage.color.*_from_rgb`),
 * applied as `od @ M` where `od = log(max(rgb, 1e-6)) / log(1e-6)`.
 */
export const STAIN_MATRICES = Object.freeze({
  hed_from_rgb: {
    label: "H&E + DAB (HED)",
    channels: ["Hematoxylin", "Eosin", "DAB / Residual"],
    matrix: [
      [1.87798274, -1.00767869, -0.55611582],
      [-0.06590806, 1.13473037, -0.1355218],
      [-0.60190736, -0.48041419, 1.57358807],
    ],
  },
  hdx_from_rgb: {
    label: "Hematoxylin + DAB (HDX)",
    channels: ["Hematoxylin", "DAB", "Residual"],
    matrix: [
      [1.20013702, -0.6897672, 1.05605387],
      [0.68523338, 0.02360991, -1.17857556],
      [-0.91780895, 1.50953603, 0.50098664],
    ],
  },
  hpx_from_rgb: {
    label: "Hematoxylin + PAS (HPX)",
    channels: ["Hematoxylin", "PAS", "Residual"],
    matrix: [
      [1.79624863, -1.35324306, -0.5396002],
      [-0.40217098, 1.31464144, -0.19159602],
      [0.49097939, -0.2632255, 1.81718779],
    ],
  },
});

const LOG_EPS = Math.log(1e-6);

/**
 * Luminance in [0, 1] matching `skimage.color.rgb2gray`
 * (`Y = 0.2125 R + 0.7154 G + 0.0721 B`).
 * @param {Uint8Array | Uint8ClampedArray} rgba interleaved RGBA (length >= count * 4)
 * @param {number} count pixel count
 * @returns {Float64Array}
 */
export function rgbToGray(rgba, count) {
  const out = new Float64Array(count);
  const inv255 = 1 / 255;
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    out[i] =
      0.2125 * (rgba[o] * inv255) +
      0.7154 * (rgba[o + 1] * inv255) +
      0.0721 * (rgba[o + 2] * inv255);
  }
  return out;
}

/**
 * Per-pixel population standard deviation across R, G, B in [0, 255],
 * matching `img.std(axis=2)` on uint8 RGB in HistoQC `LightDarkModule`.
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} count
 * @returns {Float64Array}
 */
export function rgbChannelStd(rgba, count) {
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const mean = (r + g + b) / 3;
    const dr = r - mean;
    const dg = g - mean;
    const db = b - mean;
    out[i] = Math.sqrt((dr * dr + dg * dg + db * db) / 3);
  }
  return out;
}

/**
 * Convert one 8-bit sRGB triplet to HSV with H, S, V in [0, 1].
 */
export function rgbPixelToHsv(r8, g8, b8) {
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const v = max;
  const s = max === 0 ? 0 : delta / max;
  let h = 0;
  if (delta > 0) {
    if (max === r) {
      h = ((g - b) / delta) % 6;
      if (h < 0) h += 6;
    } else if (max === g) {
      h = (b - r) / delta + 2;
    } else {
      h = (r - g) / delta + 4;
    }
    h /= 6;
  }
  return [h, s, v];
}

/**
 * RGB [0, 1] -> YUV matching `skimage.color.colorconv.yuv_from_rgb`.
 * @param {number} r8
 * @param {number} g8
 * @param {number} b8
 */
export function rgbPixelToYuv(r8, g8, b8) {
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  return [
    0.299 * r + 0.587 * g + 0.114 * b,
    -0.14714119 * r - 0.28886916 * g + 0.43601035 * b,
    0.61497538 * r - 0.51496512 * g - 0.10001026 * b,
  ];
}

/**
 * Exact linear-interpolation quantile matching `numpy.quantile(arr, q)`.
 * @param {Float64Array} values
 * @param {number} q in [0, 1]
 */
export function quantile(values, q) {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = Float64Array.from(values);
  sorted.sort();
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Beer-Lambert stain deconvolution matching HistoQC `DeconvolutionModule.separateStains`.
 * Computes `dimg = separate_stains(img, M)`, clips each channel to `[0, quantile(dc, 0.99)]`,
 * reports `mean` and `std` over `mask` (or all pixels if `useMask === false`), and returns
 * normalized uint8 stain maps for visualization/export.
 *
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} mask binary 0/1 mask
 * @param {{ stain?: string, useMask?: boolean }} [options]
 */
export function separateStains(rgba, width, height, mask, { stain = "hed_from_rgb", useMask = true } = {}) {
  const spec = STAIN_MATRICES[stain] ?? STAIN_MATRICES.hed_from_rgb;
  const M = spec.matrix;
  const count = width * height;

  let maskCount = 0;
  if (useMask) {
    for (let i = 0; i < count; i++) {
      if (mask[i]) maskCount++;
    }
    if (maskCount === 0) {
      return {
        stain,
        channels: spec.channels,
        stats: [
          { mean: -100, std: -100 },
          { mean: -100, std: -100 },
          { mean: -100, std: -100 },
        ],
        maps: [new Uint8Array(count), new Uint8Array(count), new Uint8Array(count)],
        emptyMask: true,
      };
    }
  } else {
    maskCount = count;
  }

  const inv255 = 1 / 255;
  const c0 = new Float64Array(count);
  const c1 = new Float64Array(count);
  const c2 = new Float64Array(count);

  const m00 = M[0][0];
  const m01 = M[0][1];
  const m02 = M[0][2];
  const m10 = M[1][0];
  const m11 = M[1][1];
  const m12 = M[1][2];
  const m20 = M[2][0];
  const m21 = M[2][1];
  const m22 = M[2][2];

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const r = Math.max(rgba[o] * inv255, 1e-6);
    const g = Math.max(rgba[o + 1] * inv255, 1e-6);
    const b = Math.max(rgba[o + 2] * inv255, 1e-6);
    const odR = Math.log(r) / LOG_EPS;
    const odG = Math.log(g) / LOG_EPS;
    const odB = Math.log(b) / LOG_EPS;
    c0[i] = odR * m00 + odG * m10 + odB * m20;
    c1[i] = odR * m01 + odG * m11 + odB * m21;
    c2[i] = odR * m02 + odG * m12 + odB * m22;
  }

  const rawChannels = [c0, c1, c2];
  const stats = [];
  const maps = [];

  for (let c = 0; c < 3; c++) {
    const dc = rawChannels[c];
    const clipMax = quantile(dc, 0.99);

    let sum = 0;
    let minVal = Infinity;
    let maxVal = -Infinity;

    for (let i = 0; i < count; i++) {
      // Match numpy.clip(dc, a_min=0, a_max=clipMax) evaluation order
      let v = dc[i];
      if (v < 0) v = 0;
      if (v > clipMax) v = clipMax;
      dc[i] = v;
      if (!useMask || mask[i]) {
        sum += v;
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
    }

    const mean = sum / maskCount;
    let sqSum = 0;
    for (let i = 0; i < count; i++) {
      if (!useMask || mask[i]) {
        const d = dc[i] - mean;
        sqSum += d * d;
      }
    }
    const std = Math.sqrt(sqSum / maskCount);
    stats.push({ mean, std });

    const u8 = new Uint8Array(count);
    const span = maxVal - minVal;
    if (span > 0) {
      const invSpan = 255 / span;
      for (let i = 0; i < count; i++) {
        if (useMask && !mask[i]) continue;
        const scaled = Math.round((dc[i] - minVal) * invSpan);
        u8[i] = scaled < 0 ? 0 : scaled > 255 ? 255 : scaled;
      }
    }
    maps.push(u8);
  }

  return {
    stain,
    channels: spec.channels,
    stats,
    maps,
    emptyMask: false,
  };
}
