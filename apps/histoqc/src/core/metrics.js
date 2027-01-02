// Brightness, contrast, RGB/YUV channel statistics, and color histogram metrics
// matching HistoQC `BrightContrastModule` and `HistogramModule`.

import { rgbPixelToYuv } from "./color.js";
import { sobelSquared } from "./filters.js";

/**
 * Brightness and contrast metrics within the usable tissue mask (matching
 * `BrightContrastModule.getContrast`, `getBrightnessGray`, and
 * `getBrightnessByChannelinColorSpace` for RGB and YUV).
 */
export function computeBrightnessContrast(rgba, gray, mask, width, height, { limitToMask = true } = {}) {
  const count = width * height;
  const sobelSq = sobelSquared(gray, width, height);

  let n = 0;
  let sobelSum = 0;
  let grayMin = Infinity;
  let grayMax = -Infinity;
  let graySum = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let ySum = 0;
  let uSum = 0;
  let vSum = 0;

  for (let i = 0; i < count; i++) {
    if (limitToMask && !mask[i]) continue;
    n++;
    sobelSum += sobelSq[i];
    const gv = gray[i];
    graySum += gv;
    if (gv < grayMin) grayMin = gv;
    if (gv > grayMax) grayMax = gv;

    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    rSum += r;
    gSum += g;
    bSum += b;

    const [yy, uu, vv] = rgbPixelToYuv(r, g, b);
    ySum += yy;
    uSum += uu;
    vSum += vv;
  }

  if (n === 0) {
    return {
      emptyMask: true,
      tenenGrad_contrast: -100,
      michelson_contrast: -100,
      rms_contrast: -100,
      grayscale_brightness: -100,
      grayscale_brightness_std: 0,
      chan1_brightness: -100,
      chan1_brightness_std: 0,
      chan2_brightness: -100,
      chan2_brightness_std: 0,
      chan3_brightness: -100,
      chan3_brightness_std: 0,
      chan1_brightness_YUV: -100,
      chan1_brightness_std_YUV: 0,
      chan2_brightness_YUV: -100,
      chan2_brightness_std_YUV: 0,
      chan3_brightness_YUV: -100,
      chan3_brightness_std_YUV: 0,
    };
  }

  const grayMean = graySum / n;
  const rMean = rSum / n;
  const gMean = gSum / n;
  const bMean = bSum / n;
  const yMean = ySum / n;
  const uMean = uSum / n;
  const vMean = vSum / n;

  let graySq = 0;
  let rSq = 0;
  let gSq = 0;
  let bSq = 0;
  let ySq = 0;
  let uSq = 0;
  let vSq = 0;

  for (let i = 0; i < count; i++) {
    if (limitToMask && !mask[i]) continue;
    const dg = gray[i] - grayMean;
    graySq += dg * dg;

    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const dr = r - rMean;
    const dgr = g - gMean;
    const db = b - bMean;
    rSq += dr * dr;
    gSq += dgr * dgr;
    bSq += db * db;

    const [yy, uu, vv] = rgbPixelToYuv(r, g, b);
    const dy = yy - yMean;
    const du = uu - uMean;
    const dv = vv - vMean;
    ySq += dy * dy;
    uSq += du * du;
    vSq += dv * dv;
  }

  const rmsContrast = Math.sqrt(graySq / n);
  const tenenGradContrast = Math.sqrt(sobelSum) / n;
  const michelsonDenom = grayMax + grayMin;
  const michelsonContrast = michelsonDenom > 0 ? (grayMax - grayMin) / michelsonDenom : 0;

  return {
    emptyMask: false,
    tenenGrad_contrast: tenenGradContrast,
    michelson_contrast: michelsonContrast,
    rms_contrast: rmsContrast,
    grayscale_brightness: grayMean,
    grayscale_brightness_std: rmsContrast,
    chan1_brightness: rMean,
    chan1_brightness_std: Math.sqrt(rSq / n),
    chan2_brightness: gMean,
    chan2_brightness_std: Math.sqrt(gSq / n),
    chan3_brightness: bMean,
    chan3_brightness_std: Math.sqrt(bSq / n),
    chan1_brightness_YUV: yMean,
    chan1_brightness_std_YUV: Math.sqrt(ySq / n),
    chan2_brightness_YUV: uMean,
    chan2_brightness_std_YUV: Math.sqrt(uSq / n),
    chan3_brightness_YUV: vMean,
    chan3_brightness_std_YUV: Math.sqrt(vSq / n),
  };
}

/**
 * 20-bin normalized RGB density histogram matching `HistogramModule.computeHistogram`.
 */
export function computeRgbHistogram(rgba, mask, width, height, { bins = 20, limitToMask = true } = {}) {
  const count = width * height;
  const rBins = new Float64Array(bins);
  const gBins = new Float64Array(bins);
  const bBins = new Float64Array(bins);
  const binWidth = 255 / bins;
  let total = 0;

  for (let i = 0; i < count; i++) {
    if (limitToMask && !mask[i]) continue;
    total++;
    const o = i * 4;
    const ri = Math.min(bins - 1, Math.floor(rgba[o] / binWidth));
    const gi = Math.min(bins - 1, Math.floor(rgba[o + 1] / binWidth));
    const bi = Math.min(bins - 1, Math.floor(rgba[o + 2] / binWidth));
    rBins[ri]++;
    gBins[gi]++;
    bBins[bi]++;
  }

  if (total > 0) {
    const norm = total * binWidth;
    for (let k = 0; k < bins; k++) {
      rBins[k] /= norm;
      gBins[k] /= norm;
      bBins[k] /= norm;
    }
  }

  return {
    bins,
    binWidth,
    r: Array.from(rBins),
    g: Array.from(gBins),
    b: Array.from(bBins),
  };
}

/**
 * HistoQC `printMaskHelper` metric computation (`relative2mask`, `relative2image`, `absolute`).
 */
export function maskRemovalFraction(prevCount, currCount, totalPixels, mode = "relative2mask") {
  if (mode === "relative2mask") {
    return prevCount === 0 ? -100 : 1 - currCount / prevCount;
  }
  if (mode === "relative2image") {
    return totalPixels === 0 ? 0 : currCount / totalPixels;
  }
  return currCount;
}
