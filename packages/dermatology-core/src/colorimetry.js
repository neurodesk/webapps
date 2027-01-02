// Pure DOM-free dermatology colorimetry, luminance, exact CIEDE2000, Otsu thresholding,
// and 2D 3x3 binary morphology + 4-connected hole filling.

export const D65_WHITE = Object.freeze({
  Xn: 0.95047,
  Yn: 1.0,
  Zn: 1.08883,
});

export const ALPHA_VALID_THRESHOLD = 128;

export const LAB_EPSILON = 216 / 24389;
export const LAB_KAPPA = 24389 / 27;
export const LAB_OFFSET = 4 / 29;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const POW_25_7 = 25 ** 7;

/** IEC 61966-2-1 sRGB transfer function: normalized sRGB [0, 1] -> linear RGB [0, 1]. */
export function srgbToLinear(channel) {
  const c = channel <= 0 ? 0 : channel >= 1 ? 1 : channel;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Inverse IEC 61966-2-1 sRGB transfer function: linear RGB [0, 1] -> normalized sRGB [0, 1]. */
export function linearToSrgb(linear) {
  if (linear <= 0) return 0;
  if (linear >= 1) return 1;
  return linear <= 0.0031308 ? 12.92 * linear : 1.055 * (linear ** (1 / 2.4)) - 0.055;
}

/** Precomputed 8-bit sRGB [0..255] -> linear RGB [0, 1] lookup table. */
export const SRGB_TO_LINEAR_LUT = (() => {
  const lut = new Float64Array(256);
  for (let i = 0; i < 256; i++) lut[i] = srgbToLinear(i / 255);
  return lut;
})();

/** CIE L*a*b* cube-root transfer function f(t). */
export function labF(t) {
  return t > LAB_EPSILON ? Math.cbrt(t) : (LAB_KAPPA * t + 16) / 116;
}

/** Linear sRGB [0, 1] -> CIE XYZ (D65, 2° standard observer, IEC 61966-2-1). */
export function linearRgbToXyz(r, g, b) {
  return [
    0.4124564 * r + 0.3575761 * g + 0.1804375 * b,
    0.2126729 * r + 0.7151522 * g + 0.0721750 * b,
    0.0193339 * r + 0.1191920 * g + 0.9503041 * b,
  ];
}

/** CIE XYZ (D65) -> CIE L*a*b* (CIE 1976). */
export function xyzToLab(x, y, z) {
  const fx = labF(x / D65_WHITE.Xn);
  const fy = labF(y / D65_WHITE.Yn);
  const fz = labF(z / D65_WHITE.Zn);
  return [
    116 * fy - 16,
    500 * (fx - fy),
    200 * (fy - fz),
  ];
}

/** Linear RGB [0, 1] -> CIE L*a*b* (D65). */
export function linearRgbToLab(r, g, b) {
  const [x, y, z] = linearRgbToXyz(r, g, b);
  return xyzToLab(x, y, z);
}

/** Fast 8-bit integer sRGB [0..255] -> CIE L*a*b* (D65). */
export function srgbToLab(r8, g8, b8) {
  return linearRgbToLab(
    SRGB_TO_LINEAR_LUT[r8 & 255],
    SRGB_TO_LINEAR_LUT[g8 & 255],
    SRGB_TO_LINEAR_LUT[b8 & 255],
  );
}

function channelByteToLinear(c) {
  if (Number.isInteger(c) && c >= 0 && c <= 255) return SRGB_TO_LINEAR_LUT[c];
  return srgbToLinear(c / 255);
}

/** Convert an sRGB triplet [0..255] (integer or fractional) to CIE L*a*b* (D65). */
export function rgbToLab(r, g, b) {
  return linearRgbToLab(
    channelByteToLinear(r),
    channelByteToLinear(g),
    channelByteToLinear(b),
  );
}

/**
 * Convert an RGBA buffer into separate Float32Array CIE L*a*b* planes.
 * - When `validMask` is provided, pixels where `!validMask[i]` remain 0.
 * - When `alphaThreshold` is a number (e.g. 128), returns an additional `opaque` Uint8Array
 *   mask and skips pixels with alpha < `alphaThreshold`.
 */
export function rgbaToLabPlanes(rgba, width, height, { validMask = null, alphaThreshold = null } = {}) {
  const count = width * height;
  const L = new Float32Array(count);
  const a = new Float32Array(count);
  const b = new Float32Array(count);
  const opaque = alphaThreshold !== null ? new Uint8Array(count) : null;

  for (let i = 0, p = 0; i < count; i++, p += 4) {
    if (validMask && !validMask[i]) continue;
    if (opaque !== null) {
      if (rgba[p + 3] < alphaThreshold) continue;
      opaque[i] = 1;
    }
    const rl = SRGB_TO_LINEAR_LUT[rgba[p]];
    const gl = SRGB_TO_LINEAR_LUT[rgba[p + 1]];
    const bl = SRGB_TO_LINEAR_LUT[rgba[p + 2]];
    const fx = labF((0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / D65_WHITE.Xn);
    const fy = labF((0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl) / D65_WHITE.Yn);
    const fz = labF((0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / D65_WHITE.Zn);
    L[i] = 116 * fy - 16;
    a[i] = 500 * (fx - fy);
    b[i] = 200 * (fy - fz);
  }

  return opaque !== null ? { L, a, b, opaque } : { L, a, b };
}

/**
 * Convert an RGBA buffer into a Float32Array luminance plane in [0, 255].
 * Supports `"rec709"` (0.2126, 0.7152, 0.0722) and `"rec601"` (0.299, 0.587, 0.114).
 */
export function rgbaToLuminance(rgba, width, height, { weights = "rec709" } = {}) {
  const count = width * height;
  const out = new Float32Array(count);
  const [wr, wg, wb] = weights === "rec601"
    ? [0.299, 0.587, 0.114]
    : [0.2126, 0.7152, 0.0722];
  for (let i = 0, p = 0; i < count; i++, p += 4) {
    out[i] = wr * rgba[p] + wg * rgba[p + 1] + wb * rgba[p + 2];
  }
  return out;
}

/**
 * Exact scalar CIEDE2000 (ΔE2000) color difference following Sharma, Wu & Dalal (2005),
 * Color Research & Application 30(1):21-30, DOI 10.1002/col.20070.
 */
export function ciede2000Scalar(L1, a1, b1, L2, a2, b2, kL = 1, kC = 1, kH = 1) {
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = 0.5 * (C1 + C2);
  const Cbar7 = Cbar ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + POW_25_7)));

  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);

  let h1p = C1p === 0 ? 0 : Math.atan2(b1, a1p) * RAD_TO_DEG;
  if (h1p < 0) h1p += 360;
  let h2p = C2p === 0 ? 0 : Math.atan2(b2, a2p) * RAD_TO_DEG;
  if (h2p < 0) h2p += 360;

  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  const Cprod = C1p * C2p;

  let dhp = 0;
  if (Cprod !== 0) {
    const diff = h2p - h1p;
    if (Math.abs(diff) <= 180) dhp = diff;
    else if (diff > 180) dhp = diff - 360;
    else dhp = diff + 360;
  }
  const dHp = 2 * Math.sqrt(Cprod) * Math.sin(0.5 * dhp * DEG_TO_RAD);

  const Lbarp = 0.5 * (L1 + L2);
  const Cbarp = 0.5 * (C1p + C2p);
  let hbarp;
  if (Cprod === 0) {
    hbarp = h1p + h2p;
  } else if (Math.abs(h1p - h2p) <= 180) {
    hbarp = 0.5 * (h1p + h2p);
  } else if (h1p + h2p < 360) {
    hbarp = 0.5 * (h1p + h2p + 360);
  } else {
    hbarp = 0.5 * (h1p + h2p - 360);
  }

  const T = 1
    - 0.17 * Math.cos((hbarp - 30) * DEG_TO_RAD)
    + 0.24 * Math.cos(2 * hbarp * DEG_TO_RAD)
    + 0.32 * Math.cos((3 * hbarp + 6) * DEG_TO_RAD)
    - 0.20 * Math.cos((4 * hbarp - 63) * DEG_TO_RAD);

  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
  const Cbarp7 = Cbarp ** 7;
  const RC = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + POW_25_7));
  const Lm50Sq = (Lbarp - 50) ** 2;
  const SL = 1 + (0.015 * Lm50Sq) / Math.sqrt(20 + Lm50Sq);
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(2 * dTheta * DEG_TO_RAD) * RC;

  const tL = dLp / (kL * SL);
  const tC = dCp / (kC * SC);
  const tH = dHp / (kH * SH);
  const sum = tL * tL + tC * tC + tH * tH + RT * tC * tH;
  return sum > 0 ? Math.sqrt(sum) : 0;
}

/** Exact CIEDE2000 (ΔE2000) color difference for CIE L*a*b* tuples [L*, a*, b*]. */
export function ciede2000(lab1, lab2, { kL = 1, kC = 1, kH = 1 } = {}) {
  return ciede2000Scalar(lab1[0], lab1[1], lab1[2], lab2[0], lab2[1], lab2[2], kL, kC, kH);
}

/**
 * Search a histogram `hist` (with `total` samples) for the bin maximizing Otsu's
 * between-class variance.
 */
export function otsuBinFromHistogram(
  hist,
  total,
  { midpointTieBreak = false, includeLastBin = false, defaultBin = 128 } = {},
) {
  const bins = hist.length;
  let totalSum = 0;
  for (let b = 0; b < bins; b++) totalSum += b * hist[b];

  let wB = 0;
  let sumB = 0;
  let maxVariance = -1;
  let bestStart = defaultBin;
  let bestEnd = defaultBin;
  const limit = includeLastBin ? bins : bins - 1;

  for (let b = 0; b < limit; b++) {
    wB += hist[b];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += b * hist[b];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const diff = mB - mF;
    const variance = wB * wF * diff * diff;
    if (midpointTieBreak) {
      if (variance > maxVariance * (1 + 1e-12)) {
        maxVariance = variance;
        bestStart = b;
        bestEnd = b;
      } else if (maxVariance > 0 && variance >= maxVariance * (1 - 1e-12)) {
        bestEnd = b;
      }
    } else if (variance > maxVariance) {
      maxVariance = variance;
      bestStart = b;
      bestEnd = b;
    }
  }

  return { bestBin: bestStart, bestStart, bestEnd, maxVariance };
}

/**
 * Otsu threshold for a score field in [0, 1], optionally restricted to `validMask`.
 * - `midpointTieBreak: false`: rounds values to 0..255 and returns `bestBin / 255`.
 * - `midpointTieBreak: true`: breaks ties across plateau bins at their midpoint
 *   `(0.5 * (bestStart + bestEnd) + 0.5) / 255`, returning 1 if variance <= 0.
 */
export function otsuThresholdUnit(values, validMask = null, { midpointTieBreak = false } = {}) {
  const bins = 256;
  const hist = new Uint32Array(bins);
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    if (validMask && !validMask[i]) continue;
    const raw = midpointTieBreak ? Math.floor(values[i] * 255 + 0.5) : Math.round(values[i] * 255);
    const bin = raw < 0 ? 0 : raw > 255 ? 255 : raw;
    hist[bin]++;
    total++;
  }
  if (total === 0) return 0.5;

  const { bestBin, bestStart, bestEnd, maxVariance } = otsuBinFromHistogram(hist, total, {
    midpointTieBreak,
    includeLastBin: !midpointTieBreak,
    defaultBin: 128,
  });

  if (midpointTieBreak) {
    if (maxVariance <= 0) return 1;
    return (0.5 * (bestStart + bestEnd) + 0.5) / 255;
  }
  return bestBin / 255;
}

/**
 * Otsu threshold over an arbitrary-range field `values` using either an explicit index array
 * (`indices`) or a binary mask (`validMask`).
 * Returns `{ threshold, min, max }`, or `null` when `count < minCount` or `max - min < minSpan`
 * and `returnNullOnDegenerate` is true.
 */
export function otsuThresholdRange(
  values,
  {
    validMask = null,
    indices = null,
    bins = 256,
    minCount = 1,
    minSpan = 1e-9,
    upperBinScale = "bins",
    defaultBin = 0,
    returnNullOnDegenerate = false,
  } = {},
) {
  let min = Infinity;
  let max = -Infinity;
  let count = 0;

  if (indices) {
    for (let k = 0; k < indices.length; k++) {
      const v = values[indices[k]];
      if (v < min) min = v;
      if (v > max) max = v;
      count++;
    }
  } else {
    for (let i = 0; i < values.length; i++) {
      if (validMask && !validMask[i]) continue;
      const v = values[i];
      if (v < min) min = v;
      if (v > max) max = v;
      count++;
    }
  }

  if (count < minCount) {
    return returnNullOnDegenerate ? null : { threshold: 0, min: 0, max: 0 };
  }
  const span = max - min;
  if (span < minSpan || span <= 0) {
    return returnNullOnDegenerate ? null : { threshold: min, min, max };
  }

  const hist = new Uint32Array(bins);
  const scaleFactor = upperBinScale === "binsMinusOne" ? (bins - 1) / span : bins / span;
  if (indices) {
    for (let k = 0; k < indices.length; k++) {
      const b = Math.min(bins - 1, Math.max(0, Math.floor((values[indices[k]] - min) * scaleFactor)));
      hist[b]++;
    }
  } else {
    for (let i = 0; i < values.length; i++) {
      if (validMask && !validMask[i]) continue;
      const b = Math.min(bins - 1, Math.max(0, Math.floor((values[i] - min) * scaleFactor)));
      hist[b]++;
    }
  }

  const { bestBin } = otsuBinFromHistogram(hist, count, {
    midpointTieBreak: false,
    includeLastBin: false,
    defaultBin,
  });
  const threshold = upperBinScale === "binsMinusOne"
    ? min + (bestBin + 1) / scaleFactor
    : min + ((bestBin + 1) / bins) * span;
  return { threshold, min, max };
}

/** Convenience Otsu threshold dispatcher for unit-range fields. */
export function otsuThreshold(values, validMask = null, options = {}) {
  return otsuThresholdUnit(values, validMask, options);
}

/** 2D 3x3 binary dilation, optionally restricted to `restrictMask`. */
export function dilate3x3(mask, width, height, restrictMask = null) {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (restrictMask && !restrictMask[idx]) continue;
      if (mask[idx]) {
        out[idx] = 1;
        continue;
      }
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let hit = 0;
      for (let ny = y0; ny <= y1 && !hit; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          if (mask[nRow + nx]) {
            hit = 1;
            break;
          }
        }
      }
      out[idx] = hit;
    }
  }
  return out;
}

/**
 * 2D 3x3 binary erosion with configurable boundary handling:
 * - `"zero"`: image-frame pixels are eroded to 0 (out-of-bounds neighbors treated as 0).
 * - `"pad-ones"`: out-of-bounds neighbors are treated as 1 so border rims survive.
 * - `"ignore-masked"`: out-of-bounds and `!restrictMask` neighbors are ignored.
 */
export function erode3x3(
  mask,
  width,
  height,
  { restrictMask = null, borderMode = "zero" } = {},
) {
  const out = new Uint8Array(width * height);
  if (borderMode === "zero") {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (restrictMask && !restrictMask[idx]) continue;
        if (
          mask[idx]
          && mask[idx - 1]
          && mask[idx + 1]
          && mask[idx - width]
          && mask[idx + width]
          && mask[idx - width - 1]
          && mask[idx - width + 1]
          && mask[idx + width - 1]
          && mask[idx + width + 1]
        ) {
          out[idx] = 1;
        }
      }
    }
    return out;
  }

  const ignoreMasked = borderMode === "ignore-masked" && restrictMask !== null;
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!mask[idx] || (restrictMask && !restrictMask[idx])) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let all = 1;
      for (let ny = y0; ny <= y1 && all; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (ignoreMasked && !restrictMask[nIdx]) continue;
          if (!mask[nIdx]) {
            all = 0;
            break;
          }
        }
      }
      out[idx] = all;
    }
  }
  return out;
}

/** 2D 3x3 morphological opening (erode then dilate). */
export function morphOpen3x3(mask, width, height, { restrictMask = null, borderMode = "pad-ones" } = {}) {
  const eroded = erode3x3(mask, width, height, { restrictMask, borderMode });
  return dilate3x3(eroded, width, height, restrictMask);
}

/**
 * 2D 3x3 morphological closing (dilate then erode).
 * When `preserveBorderBackground` is true, image-frame pixels that were background in `mask`
 * stay 0 after closing so near-border specks cannot fuse onto the frame.
 */
export function morphClose3x3(
  mask,
  width,
  height,
  { restrictMask = null, borderMode = "pad-ones", preserveBorderBackground = false } = {},
) {
  const dilated = dilate3x3(mask, width, height, restrictMask);
  if (!preserveBorderBackground) {
    return erode3x3(dilated, width, height, { restrictMask, borderMode });
  }
  const ignoreMasked = borderMode === "ignore-masked" && restrictMask !== null;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const onYBorder = y === 0 || y === height - 1;
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!dilated[idx] || (restrictMask && !restrictMask[idx])) continue;
      if ((onYBorder || x === 0 || x === width - 1) && !mask[idx]) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let all = 1;
      for (let ny = y0; ny <= y1 && all; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (ignoreMasked && !restrictMask[nIdx]) continue;
          if (!dilated[nIdx]) {
            all = 0;
            break;
          }
        }
      }
      out[idx] = all;
    }
  }
  return out;
}

/**
 * Fill interior 4-connected background holes via exterior flood fill.
 * - When `validMask` is provided, filled pixels are constrained to `validMask`.
 * - When `seedInvalid` is true, invalid (`!validMask[i]`) pixels are also treated as exterior
 *   flood-fill seeds so transparent/vignette pockets never bridge interior holes.
 */
export function fillHoles(mask, width, height, { validMask = null, seedInvalid = false } = {}) {
  const count = width * height;
  const exterior = new Uint8Array(count);
  const queue = new Int32Array(count);
  let head = 0;
  let tail = 0;

  const enqueue = (idx) => {
    if (!exterior[idx] && (!mask[idx] || (seedInvalid && validMask && !validMask[idx]))) {
      exterior[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueue(x);
    enqueue((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueue(y * width);
    enqueue(y * width + (width - 1));
  }
  if (seedInvalid && validMask) {
    for (let i = 0; i < count; i++) {
      if (!validMask[i]) enqueue(i);
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(idx - 1);
    if (x + 1 < width) enqueue(idx + 1);
    if (y > 0) enqueue(idx - width);
    if (y + 1 < height) enqueue(idx + width);
  }

  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (!exterior[i] && (!validMask || validMask[i])) out[i] = 1;
  }
  return out;
}
