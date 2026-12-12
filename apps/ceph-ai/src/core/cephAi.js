import { isCalibrated } from '@neurodesk/dental-core';
import { APP, MODEL, validateCephAiOptions } from '../config.js';

export const CEPHA29_LANDMARKS = Object.freeze([
  { index: 0, symbol: 'A', name: 'A-point (Subspinale)', group: 'skeletal' },
  { index: 1, symbol: 'ANS', name: 'Anterior Nasal Spine', group: 'skeletal' },
  { index: 2, symbol: 'Ar', name: 'Articulare', group: 'skeletal' },
  { index: 3, symbol: 'B', name: 'B-point (Supramentale)', group: 'skeletal' },
  { index: 4, symbol: 'Co', name: 'Condylion', group: 'skeletal' },
  { index: 5, symbol: 'Gn', name: 'Gnathion', group: 'skeletal' },
  { index: 6, symbol: 'Go', name: 'Gonion', group: 'skeletal' },
  { index: 7, symbol: 'LIA', name: 'Lower Incisor Apex', group: 'dental' },
  { index: 8, symbol: 'LIT', name: 'Lower Incisor Tip', group: 'dental' },
  { index: 9, symbol: 'LMT', name: 'Lower Molar Cusp Tip', group: 'dental' },
  { index: 10, symbol: 'LPM', name: 'Lower 2nd Premolar Cusp Tip', group: 'dental' },
  { index: 11, symbol: 'Li', name: 'Labrale inferius', group: 'soft-tissue' },
  { index: 12, symbol: 'Ls', name: 'Labrale superius', group: 'soft-tissue' },
  { index: 13, symbol: 'Me', name: 'Menton', group: 'skeletal' },
  { index: 14, symbol: 'N', name: 'Nasion', group: 'skeletal' },
  { index: 15, symbol: 'N`', name: 'Soft Tissue Nasion', group: 'soft-tissue' },
  { index: 16, symbol: 'Or', name: 'Orbitale', group: 'skeletal' },
  { index: 17, symbol: 'PNS', name: 'Posterior Nasal Spine', group: 'skeletal' },
  { index: 18, symbol: 'Pn', name: 'Pronasale', group: 'soft-tissue' },
  { index: 19, symbol: 'Po', name: 'Porion', group: 'skeletal' },
  { index: 20, symbol: 'Pog', name: 'Pogonion', group: 'skeletal' },
  { index: 21, symbol: 'Pog`', name: 'Soft Tissue Pogonion', group: 'soft-tissue' },
  { index: 22, symbol: 'R', name: 'Ramus', group: 'skeletal' },
  { index: 23, symbol: 'S', name: 'Sella', group: 'skeletal' },
  { index: 24, symbol: 'Sn', name: 'Subnasale', group: 'soft-tissue' },
  { index: 25, symbol: 'UIA', name: 'Upper Incisor Apex', group: 'dental' },
  { index: 26, symbol: 'UIT', name: 'Upper Incisor Tip', group: 'dental' },
  { index: 27, symbol: 'UMT', name: 'Upper Molar Cusp Tip', group: 'dental' },
  { index: 28, symbol: 'UPM', name: 'Upper 2nd Premolar Cusp Tip', group: 'dental' },
]);

export const CEPH_TRACING_LINES = Object.freeze([
  ['S', 'N'],
  ['Po', 'Or'],
  ['N', 'A'],
  ['N', 'B'],
  ['Go', 'Gn'],
  ['Go', 'Me'],
  ['Ar', 'Go'],
  ['UIA', 'UIT'],
  ['LIA', 'LIT'],
  ['Pn', 'Pog`'],
  ['S', 'Gn'],
  ['ANS', 'PNS'],
]);

const PRECISION_BITS = 32 - 8 - 2;
const RELIABILITY_LOW_CONF_CUTOFF = 10;

function round(v, dp = 1) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

// Pillow's precompute_coeffs for Image.BILINEAR (triangle filter, support = max(1, scale)),
// normalized to PRECISION_BITS fixed point (Pillow src/libImaging/Resample.c).
function pillowBilinearCoefficients(inSize, outSize) {
  const scale = inSize / outSize;
  const filterScale = Math.max(scale, 1);
  const support = filterScale;
  const ksize = Math.ceil(support) * 2 + 1;
  const bounds = new Int32Array(outSize * 2);
  const weights = new Int32Array(outSize * ksize);
  const raw = new Float64Array(ksize);
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale;
    const xmin = Math.max(0, Math.trunc(center - support + 0.5));
    const xmax = Math.min(inSize, Math.trunc(center + support + 0.5)) - xmin;
    let sum = 0;
    for (let x = 0; x < xmax; x++) {
      const distance = Math.abs((x + xmin - center + 0.5) / filterScale);
      raw[x] = distance < 1 ? 1 - distance : 0;
      sum += raw[x];
    }
    for (let x = 0; x < xmax; x++) {
      const weight = sum !== 0 ? raw[x] / sum : raw[x];
      weights[xx * ksize + x] = Math.trunc((weight < 0 ? -0.5 : 0.5) + weight * (1 << PRECISION_BITS));
    }
    bounds[xx * 2] = xmin;
    bounds[xx * 2 + 1] = xmax;
  }
  return { ksize, bounds, weights };
}

function clip8(value) {
  const shifted = value >> PRECISION_BITS;
  return shifted < 0 ? 0 : shifted > 255 ? 255 : shifted;
}

function horizontalRgba(input, inWidth, rows, firstRow, outWidth, kernel) {
  const out = new Uint8ClampedArray(outWidth * rows * 4);
  const { ksize, bounds, weights } = kernel;
  const half = 1 << (PRECISION_BITS - 1);
  for (let y = 0; y < rows; y++) {
    const srcRowOffset = (y + firstRow) * inWidth;
    const dstRowOffset = y * outWidth;
    for (let xx = 0; xx < outWidth; xx++) {
      const xmin = bounds[xx * 2];
      const xmax = bounds[xx * 2 + 1];
      const wBase = xx * ksize;
      let sumR = half;
      let sumG = half;
      let sumB = half;
      for (let x = 0; x < xmax; x++) {
        const w = weights[wBase + x];
        const srcIdx = (srcRowOffset + xmin + x) * 4;
        sumR += input[srcIdx] * w;
        sumG += input[srcIdx + 1] * w;
        sumB += input[srcIdx + 2] * w;
      }
      const dstIdx = (dstRowOffset + xx) * 4;
      out[dstIdx] = clip8(sumR);
      out[dstIdx + 1] = clip8(sumG);
      out[dstIdx + 2] = clip8(sumB);
      out[dstIdx + 3] = 255;
    }
  }
  return out;
}

function verticalRgba(input, width, outHeight, kernel, offset = 0) {
  const out = new Uint8ClampedArray(width * outHeight * 4);
  const { ksize, bounds, weights } = kernel;
  const half = 1 << (PRECISION_BITS - 1);
  for (let yy = 0; yy < outHeight; yy++) {
    const ymin = bounds[yy * 2] - offset;
    const ymax = bounds[yy * 2 + 1];
    const wBase = yy * ksize;
    const dstRowOffset = yy * width;
    for (let x = 0; x < width; x++) {
      let sumR = half;
      let sumG = half;
      let sumB = half;
      for (let y = 0; y < ymax; y++) {
        const w = weights[wBase + y];
        const srcIdx = ((y + ymin) * width + x) * 4;
        sumR += input[srcIdx] * w;
        sumG += input[srcIdx + 1] * w;
        sumB += input[srcIdx + 2] * w;
      }
      const dstIdx = (dstRowOffset + x) * 4;
      out[dstIdx] = clip8(sumR);
      out[dstIdx + 1] = clip8(sumG);
      out[dstIdx + 2] = clip8(sumB);
      out[dstIdx + 3] = 255;
    }
  }
  return out;
}

/**
 * Exact Pillow antialiased separable bilinear resize (`Image.Resampling.BILINEAR`)
 * with 8-bit fixed-point rounding and clamping per pass.
 */
export function resizeRgbaPillowBilinear(input, width, height, outWidth, outHeight) {
  if (!width || !height || !outWidth || !outHeight) {
    throw new Error('Image dimensions must be positive.');
  }
  const needHorizontal = outWidth !== width;
  const needVertical = outHeight !== height;
  if (!needHorizontal && !needVertical) {
    return new Uint8ClampedArray(input.subarray(0, width * height * 4));
  }
  if (!needVertical) {
    return horizontalRgba(input, width, height, 0, outWidth, pillowBilinearCoefficients(width, outWidth));
  }
  const verticalKernel = pillowBilinearCoefficients(height, outHeight);
  if (!needHorizontal) {
    return verticalRgba(input, width, outHeight, verticalKernel);
  }
  const horizontalKernel = pillowBilinearCoefficients(width, outWidth);
  const horizontalFirst = !(height - outHeight > 0 && height - outHeight > (width - outWidth) * 2);
  if (horizontalFirst) {
    const first = verticalKernel.bounds[0];
    const last = verticalKernel.bounds[outHeight * 2 - 2] + verticalKernel.bounds[outHeight * 2 - 1];
    const rows = horizontalRgba(input, width, last - first, first, outWidth, horizontalKernel);
    return verticalRgba(rows, outWidth, outHeight, verticalKernel, first);
  }
  const columns = verticalRgba(input, width, outHeight, verticalKernel);
  return horizontalRgba(columns, width, outHeight, 0, outWidth, horizontalKernel);
}

function flipRgbaHorizontal(rgba, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const src = (rowOff + (width - 1 - x)) * 4;
      const dst = (rowOff + x) * 4;
      out[dst] = rgba[src];
      out[dst + 1] = rgba[src + 1];
      out[dst + 2] = rgba[src + 2];
      out[dst + 3] = rgba[src + 3];
    }
  }
  return out;
}

/**
 * Exact PIL.Image.BILINEAR resize to [targetSize x targetSize] RGB + ImageNet normalization -> Float32 NCHW.
 * Matches CephaloHRNet `predict.py` (`img.resize((768, 768), Image.BILINEAR)`, `/255.0`, ImageNet mean/std).
 */
export function preprocessCephalogramToTensor(rgba, width, height, {
  targetSize = MODEL.imageSize,
  mean = MODEL.mean,
  std = MODEL.std,
  flipHorizontal = false,
} = {}) {
  if (!rgba || width < 2 || height < 2) {
    throw new Error('Radiograph image is empty or too small for cephalometric inference.');
  }
  const srcRgba = flipHorizontal ? flipRgbaHorizontal(rgba, width, height) : rgba;
  const resized = resizeRgbaPillowBilinear(srcRgba, width, height, targetSize, targetSize);
  const plane = targetSize * targetSize;
  const out = new Float32Array(3 * plane);
  const inv255 = 1 / 255;
  const m0 = mean[0];
  const m1 = mean[1];
  const m2 = mean[2];
  const s0 = 1 / std[0];
  const s1 = 1 / std[1];
  const s2 = 1 / std[2];

  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    out[i] = (resized[p] * inv255 - m0) * s0;
    out[plane + i] = (resized[p + 1] * inv255 - m1) * s1;
    out[2 * plane + i] = (resized[p + 2] * inv255 - m2) * s2;
  }
  return out;
}

/**
 * Decode [29, hmSize, hmSize] HRNet heatmaps to original pixel coordinates with 1D parabolic
 * sub-pixel peak refinement and per-landmark confidence screening.
 */
export function decodeCepha29Heatmaps(heatmaps, origWidth, origHeight, {
  hmSize = MODEL.heatmapSize,
  inputSize = MODEL.imageSize,
  confidenceThreshold = 0.25,
  flipHorizontal = false,
} = {}) {
  const nLandmarks = CEPHA29_LANDMARKS.length;
  const hmPlane = hmSize * hmSize;
  if (!heatmaps || heatmaps.length < nLandmarks * hmPlane) {
    throw new Error(`Invalid CEPHA29 heatmap tensor length (${heatmaps?.length ?? 0}).`);
  }
  const stride = inputSize / hmSize;
  const scaleX = origWidth / inputSize;
  const scaleY = origHeight / inputSize;
  const landmarks = {};
  const landmarkList = [];
  const lowConfidenceSymbols = [];
  let confSum = 0;

  for (let c = 0; c < nLandmarks; c++) {
    const def = CEPHA29_LANDMARKS[c];
    const base = c * hmPlane;
    let peakVal = -Infinity;
    let peakIdx = 0;
    for (let i = 0; i < hmPlane; i++) {
      const v = heatmaps[base + i];
      if (v > peakVal) {
        peakVal = v;
        peakIdx = i;
      }
    }
    const hy = Math.floor(peakIdx / hmSize);
    const hx = peakIdx - hy * hmSize;

    // 1D parabolic sub-pixel refinement along X and Y (only when peak is strictly concave)
    let offX = 0;
    let offY = 0;
    if (hx > 0 && hx < hmSize - 1) {
      const l = heatmaps[base + hy * hmSize + (hx - 1)];
      const m = heatmaps[base + peakIdx];
      const r = heatmaps[base + hy * hmSize + (hx + 1)];
      const denom = l - 2 * m + r;
      if (denom < -1e-6) {
        offX = Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / denom));
      }
    }
    if (hy > 0 && hy < hmSize - 1) {
      const u = heatmaps[base + (hy - 1) * hmSize + hx];
      const m = heatmaps[base + peakIdx];
      const d = heatmaps[base + (hy + 1) * hmSize + hx];
      const denom = u - 2 * m + d;
      if (denom < -1e-6) {
        offY = Math.max(-0.5, Math.min(0.5, (0.5 * (u - d)) / denom));
      }
    }

    let x = (hx + offX) * stride * scaleX;
    const y = Math.max(0, Math.min(origHeight - 1, (hy + offY) * stride * scaleY));
    if (flipHorizontal) {
      x = origWidth - 1 - x;
    }
    x = Math.max(0, Math.min(origWidth - 1, x));

    const confidence = Number.isFinite(peakVal) ? Math.max(0, Math.min(1, peakVal)) : 0;
    confSum += confidence;
    const lowConfidence = confidence < confidenceThreshold;
    if (lowConfidence) lowConfidenceSymbols.push(def.symbol);

    const entry = {
      symbol: def.symbol,
      name: def.name,
      group: def.group,
      x: round(x, 2),
      y: round(y, 2),
      confidence: round(confidence, 3),
      lowConfidence,
      refined: false,
    };
    landmarks[def.symbol] = entry;
    landmarkList.push(entry);
  }

  return {
    landmarks,
    landmarkList,
    lowConfidenceSymbols,
    meanConfidence: round(confSum / nLandmarks, 4),
  };
}

/**
 * Re-evaluate per-landmark lowConfidence flags from stored peak confidence values and the
 * active confidenceThreshold (manually refined landmarks remain verified).
 */
export function applyConfidenceThreshold(landmarksMap, confidenceThreshold = 0.25) {
  const out = {};
  for (const [sym, lm] of Object.entries(landmarksMap || {})) {
    if (!lm) continue;
    const hasConf = Number.isFinite(lm.confidence);
    const lowConfidence = lm.refined
      ? false
      : hasConf
        ? lm.confidence < confidenceThreshold
        : Boolean(lm.lowConfidence);
    out[sym] = { ...lm, symbol: lm.symbol ?? sym, lowConfidence };
  }
  return out;
}

/**
 * Extract anisotropic/isotropic [mmPerPxX, mmPerPxY] spacing from decoded DICOM metadata.
 * DICOM PixelSpacing / ImagerPixelSpacing order is [rowSpacing (Y), colSpacing (X)].
 */
export function extractDicomPixelSpacingXY(meta = null) {
  if (!meta) return null;
  const mag = Number.isFinite(meta.magnificationFactor) && meta.magnificationFactor > 0
    ? meta.magnificationFactor
    : 1;
  if (Array.isArray(meta.pixelSpacing) && meta.pixelSpacing.length >= 2) {
    const [rowMm, colMm] = meta.pixelSpacing;
    if (Number.isFinite(rowMm) && rowMm > 0 && Number.isFinite(colMm) && colMm > 0) {
      const relDiff = Math.abs(rowMm - colMm) / Math.max(rowMm, colMm);
      return {
        mmPerPxX: colMm,
        mmPerPxY: rowMm,
        anisotropic: relDiff > 0.01,
        source: 'dicom-pixel-spacing',
        note: `DICOM PixelSpacing ${rowMm.toFixed(4)}×${colMm.toFixed(4)} mm/px (row×col)`,
      };
    }
  }
  if (Array.isArray(meta.imagerPixelSpacing) && meta.imagerPixelSpacing.length >= 2) {
    const [rowMm, colMm] = meta.imagerPixelSpacing;
    if (Number.isFinite(rowMm) && rowMm > 0 && Number.isFinite(colMm) && colMm > 0) {
      const effY = rowMm / mag;
      const effX = colMm / mag;
      const relDiff = Math.abs(effY - effX) / Math.max(effY, effX);
      return {
        mmPerPxX: effX,
        mmPerPxY: effY,
        anisotropic: relDiff > 0.01,
        source: 'dicom-imager-spacing',
        note: `DICOM ImagerPixelSpacing ${rowMm.toFixed(4)}×${colMm.toFixed(4)} mm/px (mag ${mag.toFixed(3)})`,
      };
    }
  }
  return null;
}

function sub2(a, b) {
  return { x: a.x - b.x, y: a.y - b.y };
}

function len2(v) {
  return Math.hypot(v.x, v.y);
}

function unit2(a, b) {
  const v = sub2(b, a);
  const l = len2(v);
  if (l < 1e-4) return null;
  return { x: v.x / l, y: v.y / l, length: l };
}

function angleBetweenDeg(u, v) {
  if (!u || !v) return null;
  const dot = Math.max(-1, Math.min(1, u.x * v.x + u.y * v.y));
  return (Math.acos(dot) * 180) / Math.PI;
}

function signedAngleDeg(u, v) {
  if (!u || !v) return null;
  return (Math.atan2(u.x * v.y - u.y * v.x, u.x * v.x + u.y * v.y) * 180) / Math.PI;
}

function classifyNorm(value, norm, sd, lowLabel, normalLabel, highLabel) {
  if (!Number.isFinite(value)) return 'Not measured';
  if (value < norm - sd) return lowLabel;
  if (value > norm + sd) return highLabel;
  return normalLabel;
}

/**
 * Compute comprehensive Steiner, Downs, Tweed, McNamara, Jacobson Wits, and Ricketts E-line
 * cephalometric metrics from 29 landmarks.
 * - Geometry is mirror-invariant across right- or left-facing landmark sets; left-facing images
 *   are handled automatically during inference (or explicitly via flipHorizontal).
 * - Preserves anisotropic DICOM pixel spacing in physical mm for both angular and linear metrics,
 *   and withholds angular metrics if anisotropy is indicated without per-axis spacing.
 * - Re-evaluates low-confidence screening from stored confidence and withholds clinical norm
 *   interpretations on metrics depending on unverified low-confidence landmarks.
 */
export function computeCephalometricMeasurements(rawLandmarksMap, calibration = null, options = {}) {
  const validatedOpts = validateCephAiOptions(options);
  const threshold = validatedOpts.confidenceThreshold;
  const landmarksMap = applyConfidenceThreshold(rawLandmarksMap, threshold);
  const warnings = [];

  const spacingXY = options.pixelSpacingXY || calibration?.pixelSpacingXY || null;
  const hasPhysicalXY = Boolean(
    spacingXY
    && Number.isFinite(spacingXY.mmPerPxX)
    && spacingXY.mmPerPxX > 0
    && Number.isFinite(spacingXY.mmPerPxY)
    && spacingXY.mmPerPxY > 0,
  );
  const isAnisotropicXY = hasPhysicalXY
    && (Math.abs(spacingXY.mmPerPxX - spacingXY.mmPerPxY) / Math.max(spacingXY.mmPerPxX, spacingXY.mmPerPxY) > 0.01);
  const unresolvedAnisotropic = !isAnisotropicXY
    && Boolean(calibration?.note && /anisotropic/i.test(calibration.note));

  let coordScaleX = 1;
  let coordScaleY = 1;
  let linearScale = null;
  let calOk = false;
  let mmPerPx = null;

  if (isAnisotropicXY) {
    // Work directly in physical mm coordinates so BOTH angles and distances are physically exact
    coordScaleX = spacingXY.mmPerPxX;
    coordScaleY = spacingXY.mmPerPxY;
    linearScale = 1;
    calOk = true;
    mmPerPx = null;
    warnings.push(
      `Anisotropic DICOM pixel spacing (${spacingXY.mmPerPxY.toFixed(4)} mm/row × ${spacingXY.mmPerPxX.toFixed(4)} mm/col) applied directly to physical coordinates for angular and linear geometry.`,
    );
  } else if (unresolvedAnisotropic) {
    calOk = false;
    mmPerPx = null;
    warnings.push(
      'Anisotropic pixel spacing detected without per-axis spacing values: both angular and linear measurements are withheld because pixel-space angles are distorted.',
    );
  } else if (isCalibrated(calibration)) {
    calOk = true;
    mmPerPx = calibration.mmPerPixel;
    linearScale = calibration.mmPerPixel;
  } else {
    warnings.push(
      'No pixel-spacing calibration supplied: angular metrics assume square pixels, while linear metrics (mm) are withheld until pixel spacing is provided.',
    );
  }

  if (options.autoFlipped) {
    warnings.push(
      'Detected a left-facing lateral cephalogram automatically: mirrored before CEPHA29 inference and mapped all 29 landmarks back to original image coordinates.',
    );
  }

  const S = landmarksMap.S;
  const N = landmarksMap.N;
  if (!S || !N || Math.hypot((N.x - S.x) * coordScaleX, (N.y - S.y) * coordScaleY) < 1e-4) {
    throw new Error('Landmarks Sella (S) and Nasion (N) must be distinct to establish the cranial base reference.');
  }

  // Normalize coordinates into right-facing frame (+x anterior, +y inferior) so signed metrics are mirror-invariant
  const facingSign = N.x >= S.x ? 1 : -1;
  const facingDirection = facingSign > 0 ? 'right' : 'left';
  const pt = (sym) => {
    const p = landmarksMap[sym];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    return { x: p.x * facingSign * coordScaleX, y: p.y * coordScaleY };
  };

  const pS = pt('S');
  const pN = pt('N');
  const pA = pt('A');
  const pB = pt('B');
  const pPo = pt('Po');
  const pOr = pt('Or');
  const pGo = pt('Go');
  const pGn = pt('Gn');
  const pMe = pt('Me');
  const pAr = pt('Ar');
  const pCo = pt('Co');
  const pANS = pt('ANS');
  const pUIT = pt('UIT');
  const pUIA = pt('UIA');
  const pLIT = pt('LIT');
  const pLIA = pt('LIA');
  const pUMT = pt('UMT');
  const pLMT = pt('LMT');
  const pUPM = pt('UPM');
  const pLPM = pt('LPM');
  const pPn = pt('Pn');
  const pSn = pt('Sn');
  const pLs = pt('Ls');
  const pLi = pt('Li');
  const pPogS = pt('Pog`');

  const uNS = !unresolvedAnisotropic && pN && pS ? unit2(pN, pS) : null;
  const uSN = !unresolvedAnisotropic && pS && pN ? unit2(pS, pN) : null;
  const uNA = !unresolvedAnisotropic && pN && pA ? unit2(pN, pA) : null;
  const uNB = !unresolvedAnisotropic && pN && pB ? unit2(pN, pB) : null;
  const uBN = !unresolvedAnisotropic && pB && pN ? unit2(pB, pN) : null;
  const uFH = !unresolvedAnisotropic && pPo && pOr ? unit2(pPo, pOr) : null;
  const uGoGn = !unresolvedAnisotropic && pGo && pGn ? unit2(pGo, pGn) : null;
  const uGoMe = !unresolvedAnisotropic && pGo && pMe ? unit2(pGo, pMe) : null;
  const uMeGo = !unresolvedAnisotropic && pMe && pGo ? unit2(pMe, pGo) : null;
  const uGoAr = !unresolvedAnisotropic && pGo && pAr ? unit2(pGo, pAr) : null;
  const uSGn = !unresolvedAnisotropic && pS && pGn ? unit2(pS, pGn) : null;
  const uU1 = !unresolvedAnisotropic && pUIA && pUIT ? unit2(pUIA, pUIT) : null;
  const uU1Rev = !unresolvedAnisotropic && pUIT && pUIA ? unit2(pUIT, pUIA) : null;
  const uL1 = !unresolvedAnisotropic && pLIA && pLIT ? unit2(pLIA, pLIT) : null;
  const uL1Rev = !unresolvedAnisotropic && pLIT && pLIA ? unit2(pLIT, pLIA) : null;
  const uSnPn = !unresolvedAnisotropic && pSn && pPn ? unit2(pSn, pPn) : null;
  const uSnLs = !unresolvedAnisotropic && pSn && pLs ? unit2(pSn, pLs) : null;

  const snaRaw = uNS && uNA ? -signedAngleDeg(uNS, uNA) : null;
  const snbRaw = uNS && uNB ? -signedAngleDeg(uNS, uNB) : null;
  const anbRaw = Number.isFinite(snaRaw) && Number.isFinite(snbRaw) ? snaRaw - snbRaw : null;
  const snGoGnRaw = uSN && uGoGn ? signedAngleDeg(uSN, uGoGn) : null;
  const fmaRaw = uFH && uGoMe ? signedAngleDeg(uFH, uGoMe) : null;
  const impaRaw = uMeGo && uL1 ? signedAngleDeg(uMeGo, uL1) : null;
  const fmiaRaw = Number.isFinite(fmaRaw) && Number.isFinite(impaRaw) ? 180 - fmaRaw - impaRaw : null;
  const u1SnRaw = uNS && uU1 ? -signedAngleDeg(uNS, uU1) : null;
  const u1NaRaw = uU1 && uNA ? signedAngleDeg(uU1, uNA) : null;
  const l1NbRaw = uBN && uL1 ? signedAngleDeg(uBN, uL1) : null;
  const interincisalRaw = uU1Rev && uL1Rev ? angleBetweenDeg(uU1Rev, uL1Rev) : null;
  const gonialRaw = uGoAr && uGoMe ? angleBetweenDeg(uGoAr, uGoMe) : null;
  const yAxisRaw = uFH && uSGn ? signedAngleDeg(uFH, uSGn) : null;
  const nasolabialProxyRaw = uSnPn && uSnLs ? angleBetweenDeg(uSnPn, uSnLs) : null;

  // Linear metrics (mm — strictly null when uncalibrated)
  let witsRaw = null;
  if (calOk && pA && pB && pUMT && pLMT && pUPM && pLPM) {
    const mMolar = { x: 0.5 * (pUMT.x + pLMT.x), y: 0.5 * (pUMT.y + pLMT.y) };
    const mPremolar = { x: 0.5 * (pUPM.x + pLPM.x), y: 0.5 * (pUPM.y + pLPM.y) };
    const uOP = unit2(mMolar, mPremolar);
    if (uOP) {
      witsRaw = ((pA.x - pB.x) * uOP.x + (pA.y - pB.y) * uOP.y) * linearScale;
    }
  }
  const coARaw = calOk && pCo && pA ? len2(sub2(pA, pCo)) * linearScale : null;
  const coGnRaw = calOk && pCo && pGn ? len2(sub2(pGn, pCo)) * linearScale : null;
  const ansMeRaw = calOk && pANS && pMe ? len2(sub2(pMe, pANS)) * linearScale : null;

  let overjetRaw = null;
  let overbiteRaw = null;
  if (calOk && pUIT && pLIT && uFH) {
    const nFHInf = { x: -uFH.y, y: uFH.x };
    const dInc = sub2(pUIT, pLIT);
    overjetRaw = (dInc.x * uFH.x + dInc.y * uFH.y) * linearScale;
    overbiteRaw = (dInc.x * nFHInf.x + dInc.y * nFHInf.y) * linearScale;
  }

  let lsElineRaw = null;
  let liElineRaw = null;
  if (calOk && pPn && pPogS) {
    const uE = unit2(pPn, pPogS);
    if (uE) {
      const nEAnt = { x: uE.y, y: -uE.x };
      if (pLs) lsElineRaw = ((pLs.x - pPn.x) * nEAnt.x + (pLs.y - pPn.y) * nEAnt.y) * linearScale;
      if (pLi) liElineRaw = ((pLi.x - pPn.x) * nEAnt.x + (pLi.y - pPn.y) * nEAnt.y) * linearScale;
    }
  }

  const lowConfidenceSet = new Set(
    Object.entries(landmarksMap)
      .filter(([, lm]) => lm.lowConfidence && !lm.refined)
      .map(([sym]) => sym),
  );
  const lowConfidenceSymbols = Array.from(lowConfidenceSet);
  const widespreadLowConfidence = lowConfidenceSymbols.length >= RELIABILITY_LOW_CONF_CUTOFF;
  if (widespreadLowConfidence) {
    warnings.push(
      `Widespread low model confidence (${lowConfidenceSymbols.length} landmarks < ${threshold}): clinical norm interpretations are withheld. Confirm the input is a lateral cephalogram or drag markers manually to verify.`,
    );
  } else if (lowConfidenceSymbols.length > 0) {
    warnings.push(
      `Low model confidence (< ${threshold}) on ${lowConfidenceSymbols.length} landmark(s): ${lowConfidenceSymbols.join(', ')}. Drag markers on the radiograph to verify.`,
    );
  }

  const safeInterpret = (requiredLandmarks, rawVal, normalInterpreter) => {
    if (unresolvedAnisotropic) return 'Withheld (anisotropic pixels)';
    if (!Number.isFinite(rawVal)) return 'Not measured';
    if (widespreadLowConfidence || requiredLandmarks.some((sym) => lowConfidenceSet.has(sym))) {
      return 'Unverified (low landmark confidence)';
    }
    return normalInterpreter();
  };

  const measurements = [
    {
      id: 'sna',
      domain: 'Steiner Skeletal',
      label: 'SNA',
      value: round(snaRaw, 1),
      unit: '°',
      norm: '82.0 ± 2.0°',
      interpretation: safeInterpret(['S', 'N', 'A'], snaRaw, () => classifyNorm(snaRaw, 82.0, 2.0, 'Maxillary retrusion', 'Orthognathic maxilla', 'Maxillary protrusion')),
    },
    {
      id: 'snb',
      domain: 'Steiner Skeletal',
      label: 'SNB',
      value: round(snbRaw, 1),
      unit: '°',
      norm: '80.0 ± 2.0°',
      interpretation: safeInterpret(['S', 'N', 'B'], snbRaw, () => classifyNorm(snbRaw, 80.0, 2.0, 'Mandibular retrusion', 'Orthognathic mandible', 'Mandibular protrusion')),
    },
    {
      id: 'anb',
      domain: 'Steiner Skeletal',
      label: 'ANB',
      value: round(anbRaw, 1),
      unit: '°',
      norm: '2.0 ± 2.0°',
      interpretation: safeInterpret(['S', 'N', 'A', 'B'], anbRaw, () => classifyNorm(anbRaw, 2.0, 2.0, 'Skeletal Class III', 'Skeletal Class I', 'Skeletal Class II')),
    },
    {
      id: 'sn_gogn',
      domain: 'Steiner Vertical',
      label: 'SN–GoGn',
      value: round(snGoGnRaw, 1),
      unit: '°',
      norm: '32.0 ± 4.0°',
      interpretation: safeInterpret(['S', 'N', 'Go', 'Gn'], snGoGnRaw, () => classifyNorm(snGoGnRaw, 32.0, 4.0, 'Hypodivergent (low angle)', 'Normodivergent', 'Hyperdivergent (high angle)')),
    },
    {
      id: 'fma',
      domain: 'Tweed Triangle',
      label: 'FMA (FH–GoMe)',
      value: round(fmaRaw, 1),
      unit: '°',
      norm: '25.0 ± 4.0°',
      interpretation: safeInterpret(['Po', 'Or', 'Go', 'Me'], fmaRaw, () => classifyNorm(fmaRaw, 25.0, 4.0, 'Low mandibular plane angle', 'Normodivergent', 'High mandibular plane angle')),
    },
    {
      id: 'impa',
      domain: 'Tweed Triangle',
      label: 'IMPA (L1–GoMe)',
      value: round(impaRaw, 1),
      unit: '°',
      norm: '90.0 ± 5.0°',
      interpretation: safeInterpret(['Go', 'Me', 'LIA', 'LIT'], impaRaw, () => classifyNorm(impaRaw, 90.0, 5.0, 'Retroclined lower incisor', 'Upright lower incisor', 'Proclined lower incisor')),
    },
    {
      id: 'fmia',
      domain: 'Tweed Triangle',
      label: 'FMIA (180° − FMA − IMPA)',
      value: round(fmiaRaw, 1),
      unit: '°',
      norm: '65.0 ± 5.0°',
      interpretation: safeInterpret(['Po', 'Or', 'Go', 'Me', 'LIA', 'LIT'], fmiaRaw, () => classifyNorm(fmiaRaw, 65.0, 5.0, 'Proclined / high-angle', 'Balanced Tweed triangle', 'Retroclined / low-angle')),
    },
    {
      id: 'u1_sn',
      domain: 'Dental Inclination',
      label: 'U1–SN',
      value: round(u1SnRaw, 1),
      unit: '°',
      norm: '103.0 ± 6.0°',
      interpretation: safeInterpret(['S', 'N', 'UIA', 'UIT'], u1SnRaw, () => classifyNorm(u1SnRaw, 103.0, 6.0, 'Retroclined upper incisor', 'Normal inclination', 'Proclined upper incisor')),
    },
    {
      id: 'u1_na',
      domain: 'Dental Inclination',
      label: 'U1–NA',
      value: round(u1NaRaw, 1),
      unit: '°',
      norm: '22.0 ± 5.0°',
      interpretation: safeInterpret(['N', 'A', 'UIA', 'UIT'], u1NaRaw, () => classifyNorm(u1NaRaw, 22.0, 5.0, 'Retroclined U1', 'Normal U1–NA', 'Proclined U1')),
    },
    {
      id: 'l1_nb',
      domain: 'Dental Inclination',
      label: 'L1–NB',
      value: round(l1NbRaw, 1),
      unit: '°',
      norm: '25.0 ± 5.0°',
      interpretation: safeInterpret(['N', 'B', 'LIA', 'LIT'], l1NbRaw, () => classifyNorm(l1NbRaw, 25.0, 5.0, 'Retroclined L1', 'Normal L1–NB', 'Proclined L1')),
    },
    {
      id: 'interincisal',
      domain: 'Downs Dental',
      label: 'Interincisal (U1–L1)',
      value: round(interincisalRaw, 1),
      unit: '°',
      norm: '131.0 ± 6.0°',
      interpretation: safeInterpret(['UIA', 'UIT', 'LIA', 'LIT'], interincisalRaw, () => classifyNorm(interincisalRaw, 131.0, 6.0, 'Bimaxillary protrusion', 'Normal interincisal angle', 'Upright / deep-bite tendency')),
    },
    {
      id: 'gonial',
      domain: 'Mandibular Form',
      label: 'Gonial Angle (Ar–Go–Me)',
      value: round(gonialRaw, 1),
      unit: '°',
      norm: '126.0 ± 6.0°',
      interpretation: safeInterpret(['Ar', 'Go', 'Me'], gonialRaw, () => classifyNorm(gonialRaw, 126.0, 6.0, 'Acute gonial angle', 'Normal gonial angle', 'Obtuse gonial angle')),
    },
    {
      id: 'y_axis',
      domain: 'Downs Growth',
      label: 'Y-Axis (S–Gn to FH)',
      value: round(yAxisRaw, 1),
      unit: '°',
      norm: '59.4 ± 3.8°',
      interpretation: safeInterpret(['Po', 'Or', 'S', 'Gn'], yAxisRaw, () => classifyNorm(yAxisRaw, 59.4, 3.8, 'Horizontal growth pattern', 'Normal growth axis', 'Vertical growth pattern')),
    },
    {
      id: 'nasolabial_proxy',
      domain: 'Soft Tissue (Proxy)',
      label: 'Nasal Tip–Subnasale–Upper Lip (Pn–Sn–Ls proxy)',
      value: round(nasolabialProxyRaw, 1),
      unit: '°',
      norm: 'Proxy only (no columella landmark)',
      interpretation: safeInterpret(
        ['Pn', 'Sn', 'Ls'],
        nasolabialProxyRaw,
        () => 'Nasal-tip proxy (standard columellar NLA withheld: CEPHA29 has no columella point)',
      ),
    },
    {
      id: 'wits',
      domain: 'Jacobson Linear',
      label: 'Wits Appraisal',
      value: round(witsRaw, 1),
      unit: 'mm',
      norm: '0.0 ± 2.0 mm',
      interpretation: calOk
        ? safeInterpret(['A', 'B', 'UMT', 'LMT', 'UPM', 'LPM'], witsRaw, () => classifyNorm(witsRaw, 0.0, 2.0, 'Class III jaw discrepancy', 'Class I jaw relationship', 'Class II jaw discrepancy'))
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
    {
      id: 'co_a',
      domain: 'McNamara Linear',
      label: 'Maxillary Length (Co–A)',
      value: round(coARaw, 1),
      unit: 'mm',
      norm: '91.0 ± 4.0 mm',
      interpretation: calOk
        ? safeInterpret(['Co', 'A'], coARaw, () => 'Measured (age/sex dependent)')
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
    {
      id: 'co_gn',
      domain: 'McNamara Linear',
      label: 'Mandibular Length (Co–Gn)',
      value: round(coGnRaw, 1),
      unit: 'mm',
      norm: '121.0 ± 5.0 mm',
      interpretation: calOk
        ? safeInterpret(['Co', 'Gn'], coGnRaw, () => 'Measured (age/sex dependent)')
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
    {
      id: 'ans_me',
      domain: 'McNamara Linear',
      label: 'Lower Anterior Facial Height (ANS–Me)',
      value: round(ansMeRaw, 1),
      unit: 'mm',
      norm: '66.0 ± 5.0 mm',
      interpretation: calOk
        ? safeInterpret(['ANS', 'Me'], ansMeRaw, () => 'Measured (age/sex dependent)')
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
    {
      id: 'overjet',
      domain: 'Dental Linear',
      label: 'Overjet (FH projection)',
      value: round(overjetRaw, 1),
      unit: 'mm',
      norm: '2.5 ± 1.0 mm',
      interpretation: calOk
        ? safeInterpret(['Po', 'Or', 'UIT', 'LIT'], overjetRaw, () => classifyNorm(overjetRaw, 2.5, 1.0, 'Reduced / reverse overjet', 'Normal overjet', 'Increased overjet'))
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
    {
      id: 'overbite',
      domain: 'Dental Linear',
      label: 'Overbite (FH normal)',
      value: round(overbiteRaw, 1),
      unit: 'mm',
      norm: '2.5 ± 1.0 mm',
      interpretation: calOk
        ? safeInterpret(['Po', 'Or', 'UIT', 'LIT'], overbiteRaw, () => classifyNorm(overbiteRaw, 2.5, 1.0, 'Reduced / open bite', 'Normal overbite', 'Deep overbite'))
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
    {
      id: 'ls_eline',
      domain: 'Ricketts Soft Tissue',
      label: 'Upper Lip to E-line (Ls)',
      value: round(lsElineRaw, 1),
      unit: 'mm',
      norm: '−4.0 ± 2.0 mm',
      interpretation: calOk
        ? safeInterpret(['Pn', 'Pog`', 'Ls'], lsElineRaw, () => classifyNorm(lsElineRaw, -4.0, 2.0, 'Retrusive upper lip', 'Balanced to E-line', 'Protrusive upper lip'))
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
    {
      id: 'li_eline',
      domain: 'Ricketts Soft Tissue',
      label: 'Lower Lip to E-line (Li)',
      value: round(liElineRaw, 1),
      unit: 'mm',
      norm: '−2.0 ± 2.0 mm',
      interpretation: calOk
        ? safeInterpret(['Pn', 'Pog`', 'Li'], liElineRaw, () => classifyNorm(liElineRaw, -2.0, 2.0, 'Retrusive lower lip', 'Balanced to E-line', 'Protrusive lower lip'))
        : (unresolvedAnisotropic ? 'Withheld (anisotropic pixels)' : 'Requires calibration'),
    },
  ];

  const byId = Object.fromEntries(measurements.map((m) => [m.id, m.value]));

  return {
    app: APP,
    model: {
      name: MODEL.name,
      architecture: MODEL.architecture,
      filename: MODEL.filename,
      sha256: MODEL.sha256,
      license: MODEL.license,
    },
    options: validatedOpts,
    facingDirection,
    autoFlipped: Boolean(options.autoFlipped),
    calibrated: calOk,
    mmPerPixel: mmPerPx,
    pixelSpacingXY: isAnisotropicXY
      ? { mmPerPxX: spacingXY.mmPerPxX, mmPerPxY: spacingXY.mmPerPxY, source: spacingXY.source || 'dicom' }
      : null,
    summary: {
      detectedLandmarks: Object.keys(landmarksMap).length,
      lowConfidenceCount: lowConfidenceSymbols.length,
      snaDeg: byId.sna,
      snbDeg: byId.snb,
      anbDeg: byId.anb,
      fmaDeg: byId.fma,
      impaDeg: byId.impa,
      fmiaDeg: byId.fmia,
      witsMm: byId.wits,
      skeletalClass: measurements.find((m) => m.id === 'anb')?.interpretation ?? 'Not measured',
    },
    measurements,
    landmarks: landmarksMap,
    warnings,
  };
}

export function buildCephAiReportJson(result, provenance = {}) {
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      researchOnly: true,
      disclaimer: 'Research and educational automatic cephalometric tracing only — not a cleared clinical diagnostic device. Verify all landmarks visually before clinical use.',
      model: result.model,
      provenance,
      options: result.options,
      facingDirection: result.facingDirection,
      autoFlipped: Boolean(result.autoFlipped),
      calibrated: result.calibrated,
      mmPerPixel: result.mmPerPixel,
      pixelSpacingXY: result.pixelSpacingXY ?? null,
      summary: result.summary,
      measurements: result.measurements,
      landmarks: Object.values(result.landmarks),
      warnings: result.warnings,
    },
    null,
    2,
  );
}

function csvEscape(val) {
  const s = val === null || val === undefined ? '' : String(val);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildCephAiCsv(result) {
  const rows = [
    ['# Research & educational use only — not a medical device; verify all AI landmarks visually.'],
    ['section', 'id', 'label', 'value', 'unit', 'norm', 'note'],
  ];
  for (const m of result.measurements) {
    rows.push(['measurement', m.id, m.label, m.value ?? '', m.unit, m.norm, m.interpretation]);
  }
  for (const lm of Object.values(result.landmarks)) {
    rows.push([
      'landmark',
      lm.symbol,
      lm.name,
      `${lm.x};${lm.y}`,
      'px',
      `conf=${lm.confidence}`,
      lm.refined ? 'manually_refined' : lm.lowConfidence ? 'low_confidence_verify' : 'ai_detected',
    ]);
  }
  return `${rows.map((r) => r.map(csvEscape).join(',')).join('\n')}\n`;
}
