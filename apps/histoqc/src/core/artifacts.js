// HistoQC artifact detection modules:
// - Light/Dark background & dark-artifact thresholding (LightDarkModule)
// - Multi-color pen marking detection (green, blue, red, vivid pink)
// - Tissue fold detection (high-OD dark saturated H&E folds)
// - Smooth / coverslip / air-bubble flat region detection (BubbleRegionByRegion)
// - Blur / out-of-focus detection (BlurDetectionModule)
// - Fat-like tissue & morphological cleanup (MorphologyModule + BasicModule)

import { rgbPixelToHsv } from "./color.js";
import { boxMeanZeroPad, gaussianFilter, laplace3x3, otsuThreshold } from "./filters.js";
import {
  binaryDilationSquare,
  binaryOpeningDisk,
  fillSmallHoles,
  removeLargeObjects,
  removeSmallObjects,
} from "./mask-morphology.js";

/**
 * Bright / white background removal matching `LightDarkModule.getIntensityThresholdPercent:tissue`
 * (`gray < upperThreshold && rgbStd > lowerStd`), or Otsu (`gray < threshold_otsu(gray)`).
 * Returns `{ keepMask, removedMask, threshold }`.
 */
export function detectTissueBackground(gray, rgbStd, width, height, options = {}) {
  const {
    method = "threshold",
    upperThreshold = 0.9,
    lowerStd = 10,
  } = options;
  const count = width * height;
  const keepMask = new Uint8Array(count);
  const removedMask = new Uint8Array(count);

  if (method === "otsu") {
    const thresh = otsuThreshold(gray);
    for (let i = 0; i < count; i++) {
      if (gray[i] < thresh) {
        keepMask[i] = 1;
      } else {
        removedMask[i] = 1;
      }
    }
    return { keepMask, removedMask, threshold: thresh };
  }

  for (let i = 0; i < count; i++) {
    if (gray[i] < upperThreshold && rgbStd[i] > lowerStd) {
      keepMask[i] = 1;
    } else {
      removedMask[i] = 1;
    }
  }
  return { keepMask, removedMask, threshold: upperThreshold };
}

/**
 * Dark artifact / black border removal matching `LightDarkModule.getIntensityThresholdPercent:darktissue`
 * (`invert: true`, removes pixels where `gray < darkThreshold`).
 */
export function detectDarkArtifacts(gray, activeMask, width, height, darkThreshold = 0.15) {
  const count = width * height;
  const darkMask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (activeMask[i] && gray[i] < darkThreshold) {
      darkMask[i] = 1;
    }
  }
  return darkMask;
}

/**
 * Deterministic multi-color pen marking detector (green, blue, red, vivid pink)
 * calibrated against HistoQC's real pathologist pen slides while preserving H&E
 * hematoxylin (violet-blue) and eosin (soft pink) tissue staining.
 *
 * Returns `{ mask, countsByColor: { green, blue, red, pink } }`.
 */
export function detectPenMarks(rgba, activeMask, width, height, options = {}) {
  const {
    minArea = 64,
    dilateSize = 3,
    colors = { green: true, blue: true, red: true, pink: true },
  } = options;
  const count = width * height;
  const raw = new Uint8Array(count);
  const colorTag = new Uint8Array(count); // 1=green, 2=blue, 3=red, 4=pink

  for (let i = 0; i < count; i++) {
    if (!activeMask[i]) continue;
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const [h, s, v] = rgbPixelToHsv(r, g, b);

    // 1. Green / teal felt-tip pen (H ~ 75°–195°, strong green dominance over red)
    if (
      colors.green &&
      h >= 0.21 &&
      h <= 0.54 &&
      s >= 0.16 &&
      v >= 0.15 &&
      g > r + 14 &&
      g >= b - 18
    ) {
      raw[i] = 1;
      colorTag[i] = 1;
      continue;
    }

    // 2. Blue felt-tip pen (H ~ 195°–236°, vivid blue dominance;
    // excludes violet-purple hematoxylin counterstain where H > 240° or R >= G)
    if (
      colors.blue &&
      h > 0.54 &&
      h <= 0.655 &&
      s >= 0.36 &&
      v >= 0.35 &&
      b >= 145 &&
      b > r + 45 &&
      b > g + 22
    ) {
      raw[i] = 1;
      colorTag[i] = 2;
      continue;
    }

    // 3. Red / crimson marker pen (H in [0, 0.05] or [0.93, 1.0], bright vivid felt-tip ink;
    // R >= 175 separates bright red marker from darker blood RBCs and brown DAB)
    if (
      colors.red &&
      (h <= 0.05 || h >= 0.93) &&
      s >= 0.42 &&
      v >= 0.68 &&
      r >= 175 &&
      r > g + 68 &&
      r > b + 30
    ) {
      raw[i] = 1;
      colorTag[i] = 3;
      continue;
    }

    // 4. Vivid highlighter pink / neon magenta pen (far higher saturation & R-G gap than eosin)
    if (
      colors.pink &&
      h > 0.80 &&
      h < 0.92 &&
      s >= 0.58 &&
      v >= 0.65 &&
      r > 170 &&
      g < 95 &&
      b > 110
    ) {
      raw[i] = 1;
      colorTag[i] = 4;
    }
  }

  let cleaned = minArea > 1 ? removeSmallObjects(raw, width, height, minArea) : raw;
  if (dilateSize > 1) {
    cleaned = binaryDilationSquare(cleaned, width, height, dilateSize);
    for (let i = 0; i < count; i++) {
      if (!activeMask[i]) cleaned[i] = 0;
    }
  }

  const countsByColor = { green: 0, blue: 0, red: 0, pink: 0 };
  for (let i = 0; i < count; i++) {
    if (!cleaned[i]) continue;
    const tag = colorTag[i];
    if (tag === 1) countsByColor.green++;
    else if (tag === 2) countsByColor.blue++;
    else if (tag === 3) countsByColor.red++;
    else if (tag === 4) countsByColor.pink++;
  }

  return { mask: cleaned, countsByColor };
}

/**
 * Tissue fold detection for H&E slides (Bautista & Yagi 2010 heuristic):
 * detects overlapping folded tissue layers exhibiting abnormally high optical density
 * (low luminance) combined with elevated colour saturation relative to normal stained tissue.
 */
export function detectTissueFolds(rgba, gray, activeMask, width, height, options = {}) {
  const {
    maxLuminance = 0.42,
    minSaturation = 0.34,
    minArea = 64,
  } = options;
  const count = width * height;

  // Estimate active tissue median luminance so normal dark nuclear stains aren't over-flagged
  let sumGray = 0;
  let nActive = 0;
  for (let i = 0; i < count; i++) {
    if (activeMask[i]) {
      sumGray += gray[i];
      nActive++;
    }
  }
  if (nActive === 0) return new Uint8Array(count);
  const meanGray = sumGray / nActive;
  const adaptiveLum = Math.min(maxLuminance, Math.max(0.18, meanGray - 0.16));

  const raw = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (!activeMask[i]) continue;
    const gVal = gray[i];
    if (gVal >= adaptiveLum) continue;
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const [, s, v] = rgbPixelToHsv(r, g, b);
    // Tissue folds have high stain concentration (high S, low V) without being pure neutral black
    if (s >= minSaturation && v < 0.58 && (s - v) > 0.08) {
      raw[i] = 1;
    }
  }

  return minArea > 1 ? removeSmallObjects(raw, width, height, minArea) : raw;
}

/**
 * Smooth / flat region (coverslip, air bubble, glass smear) detection matching
 * `BubbleRegionByRegion.detectSmoothness`:
 * `|boxMean(gray, k) - gray| < threshold` -> `removeSmallObjects` -> `~removeSmallObjects(~m)`.
 */
export function detectSmoothRegions(gray, activeMask, width, height, options = {}) {
  const {
    threshold = 0.01,
    kernelSize = 10,
    minObjectSize = 500,
  } = options;
  const count = width * height;
  const meanImg = boxMeanZeroPad(gray, width, height, kernelSize);
  let flat = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (Math.abs(meanImg[i] - gray[i]) < threshold) {
      flat[i] = 1;
    }
  }
  flat = removeSmallObjects(flat, width, height, minObjectSize);
  flat = fillSmallHoles(flat, width, height, minObjectSize);

  const removed = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (activeMask[i] && flat[i]) removed[i] = 1;
  }
  return { flatMask: flat, removedMask: removed };
}

/**
 * Fat-like / adipose tissue removal matching `MorphologyModule.removeFatlikeTissue`.
 */
export function detectFatlikeTissue(activeMask, width, height, options = {}) {
  const {
    fatCellSize = 64,
    kernelSize = 10,
    maxKeepSize = 1000,
  } = options;
  const count = width * height;
  const filled = fillSmallHoles(activeMask, width, height, fatCellSize);
  let small = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (filled[i] && !activeMask[i]) small[i] = 1;
  }
  // img_small = ~remove_small_holes(~img_small, area_threshold=9) == removeSmallObjects(img_small, 9)
  small = removeSmallObjects(small, width, height, 9);
  const dilated = binaryDilationSquare(small, width, height, kernelSize);
  const keptSmall = removeLargeObjects(dilated, width, height, maxKeepSize);

  const fatMask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (dilated[i] && !keptSmall[i]) fatMask[i] = 1;
  }
  return fatMask;
}

/**
 * Blur / out-of-focus region detection matching `BlurDetectionModule.identifyBlurryRegions`:
 * `gaussian(|laplace(gray, ksize=3)|, sigma=blurRadius) <= blurThreshold`, intersected with `activeMask`.
 * Also returns per-slide Laplacian variance and mean |Laplace| focus scores inside active tissue.
 */
export function detectBlurryRegions(gray, activeMask, width, height, options = {}) {
  const {
    blurRadius = 7,
    blurThreshold = 0.015,
  } = options;
  const count = width * height;
  const lap = laplace3x3(gray, width, height);
  const absLap = new Float64Array(count);

  let activeCount = 0;
  let lapSum = 0;
  let absLapSum = 0;
  for (let i = 0; i < count; i++) {
    const v = lap[i];
    const a = Math.abs(v);
    absLap[i] = a;
    if (activeMask[i]) {
      activeCount++;
      lapSum += v;
      absLapSum += a;
    }
  }

  let lapVariance = 0;
  let meanAbsLaplace = 0;
  if (activeCount > 0) {
    const lapMean = lapSum / activeCount;
    meanAbsLaplace = absLapSum / activeCount;
    let sq = 0;
    for (let i = 0; i < count; i++) {
      if (activeMask[i]) {
        const d = lap[i] - lapMean;
        sq += d * d;
      }
    }
    lapVariance = sq / activeCount;
  }

  const smoothed = gaussianFilter(absLap, width, height, blurRadius);
  const blurMask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (activeMask[i] && smoothed[i] <= blurThreshold) {
      blurMask[i] = 1;
    }
  }

  return { blurMask, lapVariance, meanAbsLaplace };
}

/**
 * Morphological spur removal matching `BasicModule.finalProcessingSpur`.
 */
export function removeSpurs(activeMask, width, height, diskRadius = 5) {
  const opened = binaryOpeningDisk(activeMask, width, height, diskRadius);
  const spurMask = new Uint8Array(activeMask.length);
  for (let i = 0; i < activeMask.length; i++) {
    if (activeMask[i] && !opened[i]) spurMask[i] = 1;
  }
  return { nextMask: opened, spurMask };
}
