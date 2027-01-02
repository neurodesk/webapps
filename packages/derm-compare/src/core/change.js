// Pure DOM-free dermoscopy change quantification:
// - sRGB -> CIE L*a*b* (D65)
// - Exact CIEDE2000 (ΔE2000) per Sharma, Wu & Dalal (2005)
// - Otsu lesion segmentation on skin-contrast score inside the valid FOV+alpha overlap mask
// - Hair-excluded normalized & raw ΔE2000 statistics, FOV-clipping detection, and honest null morphometry.
import {
  ciede2000Scalar,
  fillHoles,
  otsuThresholdRange,
  rgbaToLabPlanes as sharedRgbaToLabPlanes,
  srgbToLab,
} from "@neurodesk/dermatology-core/colorimetry";
import { ALPHA_VALID_THRESHOLD, detectValidFov } from "./preprocess.js";

/** Convert an 8-bit sRGB triple to CIE L*a*b* (D65 illuminant). */
export function rgbToLab(r, g, b) {
  return srgbToLab(r, g, b);
}

/**
 * Exact CIEDE2000 (ΔE2000) color difference formula (Sharma, Wu & Dalal 2005)
 * with parametric weighting factors kL = kC = kH = 1.
 */
export function ciede2000(L1, a1, b1, L2, a2, b2) {
  return ciede2000Scalar(L1, a1, b1, L2, a2, b2);
}

/** Convert an RGBA image buffer to planar Float32 CIE L*a*b* arrays over valid pixels. */
function rgbaToLabPlanes(rgba, validMask, width, height) {
  return sharedRgbaToLabPlanes(rgba, width, height, { validMask });
}

/** Separable box blur over valid pixels. */
function smoothField(src, valid, width, height, radius = 2) {
  const n = width * height;
  const temp = new Float32Array(n);
  const out = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!valid[idx]) continue;
      let sum = 0;
      let cnt = 0;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      for (let kx = x0; kx <= x1; kx++) {
        const k = row + kx;
        if (valid[k]) {
          sum += src[k];
          cnt++;
        }
      }
      temp[idx] = cnt > 0 ? sum / cnt : src[idx];
    }
  }
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!valid[idx]) continue;
      let sum = 0;
      let cnt = 0;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(height - 1, y + radius);
      for (let ky = y0; ky <= y1; ky++) {
        const k = ky * width + x;
        if (valid[k]) {
          sum += temp[k];
          cnt++;
        }
      }
      out[idx] = cnt > 0 ? sum / cnt : temp[idx];
    }
  }
  return out;
}

/**
 * Otsu threshold over 256 histogram bins for valid pixels in `values`.
 * Returns the exact upper boundary of `bestBin` (`min + (bestBin + 1) / invSpan`)
 * so `values[i] >= threshold` partitions bins `0..bestBin` vs `bestBin+1..255` identically
 * to the histogram search.
 */
function otsuThreshold(values, valid) {
  const res = otsuThresholdRange(values, {
    validMask: valid,
    bins: 256,
    minCount: 16,
    minSpan: 4,
    upperBinScale: "binsMinusOne",
    defaultBin: 128,
    returnNullOnDegenerate: true,
  });
  return res ? res.threshold : null;
}

/** Keep the largest 4-connected component and fill interior holes only inside `validMask`. */
function keepLargestComponentAndFill(binary, validMask, width, height) {
  const n = width * height;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let bestPixels = null;

  for (let i = 0; i < n; i++) {
    if (!binary[i] || !validMask[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    visited[i] = 1;
    queue[tail++] = i;
    while (head < tail) {
      const idx = queue[head++];
      const x = idx % width;
      const y = (idx - x) / width;
      if (x > 0 && binary[idx - 1] && validMask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; queue[tail++] = idx - 1; }
      if (x + 1 < width && binary[idx + 1] && validMask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; queue[tail++] = idx + 1; }
      if (y > 0 && binary[idx - width] && validMask[idx - width] && !visited[idx - width]) { visited[idx - width] = 1; queue[tail++] = idx - width; }
      if (y + 1 < height && binary[idx + width] && validMask[idx + width] && !visited[idx + width]) { visited[idx + width] = 1; queue[tail++] = idx + width; }
    }
    if (!bestPixels || tail > bestPixels.length) {
      bestPixels = queue.slice(0, tail);
    }
  }

  const out = new Uint8Array(n);
  if (!bestPixels || bestPixels.length < 4) return out;
  for (let i = 0; i < bestPixels.length; i++) out[bestPixels[i]] = 1;

  // Fill interior holes by flood-filling background from image borders,
  // while strictly respecting `validMask` so excluded/transparent pixels are never filled.
  return fillHoles(out, width, height, { validMask, seedInvalid: false });
}

/**
 * Segment lesion mask inside `validMask` using Otsu thresholding on a CIELAB
 * skin-contrast score relative to surrounding peripheral skin color.
 */
export function segmentLesion(lab, validMask, width, height) {
  const n = width * height;
  let minX = width;
  let maxX = 0;
  let minY = height;
  let maxY = 0;
  let validCount = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (!validMask[row + x]) continue;
      validCount++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (validCount < 16) return new Uint8Array(n);

  const ringX = Math.max(2, Math.round((maxX - minX + 1) * 0.15));
  const ringY = Math.max(2, Math.round((maxY - minY + 1) * 0.15));
  const step = Math.max(1, Math.floor(validCount / 8000));
  const ringSamples = [];
  for (let y = minY; y <= maxY; y++) {
    const onY = y < minY + ringY || y > maxY - ringY;
    const row = y * width;
    for (let x = minX; x <= maxX; x++) {
      if (!onY && x >= minX + ringX && x <= maxX - ringX) continue;
      const idx = row + x;
      if (!validMask[idx] || idx % step !== 0) continue;
      ringSamples.push(idx);
    }
  }
  if (ringSamples.length < 16) {
    for (let i = 0; i < n; i += step) {
      if (validMask[i]) ringSamples.push(i);
    }
  }
  if (!ringSamples.length) return new Uint8Array(n);

  ringSamples.sort((i, j) => lab.L[i] - lab.L[j]);
  // Take upper-half luminance samples in peripheral ring so a border-touching lesion does not bias skin color.
  const start = Math.floor(ringSamples.length * 0.45);
  const bright = ringSamples.slice(start);
  const medianOf = (arr) => {
    arr.sort((x, y) => x - y);
    return arr[Math.floor(arr.length / 2)];
  };
  const Ls = medianOf(bright.map((idx) => lab.L[idx]));
  const as = medianOf(bright.map((idx) => lab.a[idx]));
  const bs = medianOf(bright.map((idx) => lab.b[idx]));

  const contrast = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!validMask[i]) continue;
    const dL = lab.L[i] - Ls;
    const dark = Ls - lab.L[i] > 0 ? Ls - lab.L[i] : 0;
    const da = lab.a[i] - as;
    const db = lab.b[i] - bs;
    contrast[i] = Math.sqrt(dark * dark + 0.5 * dL * dL + da * da + db * db);
  }

  const smoothRadius = Math.max(1, Math.min(3, Math.round(Math.min(width, height) / 180)));
  const smoothed = smoothField(contrast, validMask, width, height, smoothRadius);
  const threshold = otsuThreshold(smoothed, validMask);
  if (threshold === null) return new Uint8Array(n);

  const raw = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (validMask[i] && smoothed[i] >= threshold) raw[i] = 1;
  }
  return keepLargestComponentAndFill(raw, validMask, width, height);
}

/** Detect whether a binary lesion mask touches the outer image frame or any invalid FOV pixel. */
function touchesValidBoundary(mask, validMask, width, height) {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!mask[idx]) continue;
      if (x === 0 || x === width - 1 || y === 0 || y === height - 1) return true;
      if (!validMask[idx - 1] || !validMask[idx + 1] || !validMask[idx - width] || !validMask[idx + width]) {
        return true;
      }
    }
  }
  return false;
}

function summarizeValues(values) {
  if (!values.length) return { mean: null, p95: null, over10Pct: null };
  let sum = 0;
  let over10 = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    sum += v;
    if (v > 10) over10++;
  }
  values.sort((a, b) => a - b);
  const p95Idx = Math.min(values.length - 1, Math.floor(0.95 * (values.length - 1)));
  return {
    mean: sum / values.length,
    p95: values[p95Idx],
    over10Pct: (over10 / values.length) * 100,
  };
}

function roundOrNull(value, digits) {
  return value === null || !Number.isFinite(value) ? null : Number(value.toFixed(digits));
}

/**
 * Compute per-pixel CIEDE2000 color difference and Otsu lesion morphometry between
 * baseline and aligned follow-up RGBA images over the strictly intersected FOV+alpha valid mask.
 *
 * - Never falls back to raw geometric overlap when valid FOV/alpha pixels are insufficient.
 * - Excludes detected hair pixels (`excludedHairMask`) from ΔE2000 statistics instead of
 *   measuring ΔE2000 on synthetic inpainted pixels.
 * - Sets morphometry metrics to `null` (never 0) if either lesion mask is empty.
 * - Reports both normalized and raw mean ΔE2000, FOV clipping flags, and honest `growthStatus`.
 */
export function analyzeChange({
  baselineRgba,
  warpedFollowupRgba,
  baselineColorRgba = null,
  warpedColorRgba = null,
  baselineRawRgba = null,
  warpedRawRgba = null,
  baselineValid = null,
  overlapMask,
  excludedHairMask = null,
  allowScale = false,
  width,
  height,
}) {
  const n = width * height;
  const bFov = baselineValid ?? detectValidFov(baselineRgba, width, height);
  const fFov = detectValidFov(warpedFollowupRgba, width, height);
  const validMask = new Uint8Array(n);
  const deltaEMask = new Uint8Array(n);
  let validCount = 0;
  let hairExcludedPx = 0;

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (
      overlapMask[i]
      && bFov[i]
      && fFov[i]
      && baselineRgba[p + 3] >= ALPHA_VALID_THRESHOLD
      && warpedFollowupRgba[p + 3] >= ALPHA_VALID_THRESHOLD
    ) {
      validMask[i] = 1;
      validCount++;
      if (excludedHairMask && excludedHairMask[i]) {
        hairExcludedPx++;
      } else {
        deltaEMask[i] = 1;
      }
    }
  }

  // Lesion segmentation runs on preprocessed (hair-suppressed) images over validMask.
  const baseSegLab = rgbaToLabPlanes(baselineRgba, validMask, width, height);
  const follSegLab = rgbaToLabPlanes(warpedFollowupRgba, validMask, width, height);
  const baselineMask = segmentLesion(baseSegLab, validMask, width, height);
  const followupMask = segmentLesion(follSegLab, validMask, width, height);

  // Per-pixel CIEDE2000 runs on non-inpainted color images over deltaEMask (excluding hair pixels).
  const bColor = baselineColorRgba ?? baselineRgba;
  const fColor = warpedColorRgba ?? warpedFollowupRgba;
  const baseColorLab = bColor === baselineRgba ? baseSegLab : rgbaToLabPlanes(bColor, deltaEMask, width, height);
  const follColorLab = fColor === warpedFollowupRgba ? follSegLab : rgbaToLabPlanes(fColor, deltaEMask, width, height);

  const deltaEMap = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!deltaEMask[i]) continue;
    deltaEMap[i] = ciede2000(
      baseColorLab.L[i], baseColorLab.a[i], baseColorLab.b[i],
      follColorLab.L[i], follColorLab.a[i], follColorLab.b[i],
    );
  }

  // Optional raw (pre-color-normalization) ΔE2000 comparison when color constancy was applied.
  const hasSeparateRaw = Boolean(
    baselineRawRgba && warpedRawRgba
    && (baselineRawRgba !== bColor || warpedRawRgba !== fColor),
  );
  const baseRawLab = hasSeparateRaw ? rgbaToLabPlanes(baselineRawRgba, deltaEMask, width, height) : null;
  const follRawLab = hasSeparateRaw ? rgbaToLabPlanes(warpedRawRgba, deltaEMask, width, height) : null;

  let baselineAreaPx = 0;
  let followupAreaPx = 0;
  let intersectionPx = 0;
  let unionPx = 0;
  let bxSum = 0;
  let bySum = 0;
  let fxSum = 0;
  let fySum = 0;
  const lesionDeltaE = [];
  const skinDeltaE = [];
  const overlapDeltaE = [];
  let rawLesionSum = 0;
  let rawLesionCount = 0;
  let rawOverlapSum = 0;
  let rawOverlapCount = 0;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      if (!validMask[i]) continue;
      const inB = baselineMask[i] === 1;
      const inF = followupMask[i] === 1;
      if (inB) {
        baselineAreaPx++;
        bxSum += x;
        bySum += y;
      }
      if (inF) {
        followupAreaPx++;
        fxSum += x;
        fySum += y;
      }
      if (inB && inF) intersectionPx++;
      if (inB || inF) unionPx++;

      if (deltaEMask[i]) {
        const dE = deltaEMap[i];
        overlapDeltaE.push(dE);
        if (inB || inF) lesionDeltaE.push(dE);
        else skinDeltaE.push(dE);

        if (hasSeparateRaw) {
          const rawDE = ciede2000(
            baseRawLab.L[i], baseRawLab.a[i], baseRawLab.b[i],
            follRawLab.L[i], follRawLab.a[i], follRawLab.b[i],
          );
          rawOverlapSum += rawDE;
          rawOverlapCount++;
          if (inB || inF) {
            rawLesionSum += rawDE;
            rawLesionCount++;
          }
        }
      }
    }
  }

  let segmentationStatus = "ok";
  if (baselineAreaPx === 0 && followupAreaPx === 0) segmentationStatus = "both-empty";
  else if (baselineAreaPx === 0) segmentationStatus = "baseline-empty";
  else if (followupAreaPx === 0) segmentationStatus = "followup-empty";

  const bothSegmented = segmentationStatus === "ok";
  const areaChangePct = bothSegmented ? ((followupAreaPx - baselineAreaPx) / baselineAreaPx) * 100 : null;
  const dice = bothSegmented ? (2 * intersectionPx) / (baselineAreaPx + followupAreaPx) : null;
  const jaccard = bothSegmented && unionPx > 0 ? intersectionPx / unionPx : null;
  const baselineCentroid = baselineAreaPx > 0 ? [bxSum / baselineAreaPx, bySum / baselineAreaPx] : null;
  const followupCentroid = followupAreaPx > 0 ? [fxSum / followupAreaPx, fySum / followupAreaPx] : null;
  const centroidShiftPx = bothSegmented && baselineCentroid && followupCentroid
    ? Math.hypot(followupCentroid[0] - baselineCentroid[0], followupCentroid[1] - baselineCentroid[1])
    : null;

  const baselineClippedByFov = baselineAreaPx > 0 && touchesValidBoundary(baselineMask, validMask, width, height);
  const followupClippedByFov = followupAreaPx > 0 && touchesValidBoundary(followupMask, validMask, width, height);
  const clippedByFov = baselineClippedByFov || followupClippedByFov;

  let growthStatus = "measured";
  if (!bothSegmented) growthStatus = "unavailable-empty-segmentation";
  else if (allowScale) growthStatus = "indeterminate-scale-fitted";
  else if (clippedByFov) growthStatus = "indeterminate-fov-clipped";

  const lesionStats = summarizeValues(lesionDeltaE);
  const skinStats = summarizeValues(skinDeltaE);
  const overlapStats = summarizeValues(overlapDeltaE);

  const rawLesionMeanDeltaE = hasSeparateRaw
    ? (rawLesionCount > 0 ? rawLesionSum / rawLesionCount : null)
    : lesionStats.mean;
  const rawOverlapMeanDeltaE = hasSeparateRaw
    ? (rawOverlapCount > 0 ? rawOverlapSum / rawOverlapCount : null)
    : overlapStats.mean;

  return {
    deltaEMap,
    deltaEMask,
    baselineMask,
    followupMask,
    validMask,
    metrics: {
      validOverlapPx: validCount,
      hairExcludedPx,
      segmentationStatus,
      growthStatus,
      clippedByFov,
      baselineClippedByFov,
      followupClippedByFov,
      baselineAreaPx,
      followupAreaPx,
      areaChangePct: roundOrNull(areaChangePct, 2),
      intersectionPx,
      unionPx,
      dice: roundOrNull(dice, 4),
      jaccard: roundOrNull(jaccard, 4),
      baselineCentroid: baselineCentroid ? [Number(baselineCentroid[0].toFixed(2)), Number(baselineCentroid[1].toFixed(2))] : null,
      followupCentroid: followupCentroid ? [Number(followupCentroid[0].toFixed(2)), Number(followupCentroid[1].toFixed(2))] : null,
      centroidShiftPx: roundOrNull(centroidShiftPx, 2),
      lesionMeanDeltaE: roundOrNull(lesionStats.mean, 3),
      lesionP95DeltaE: roundOrNull(lesionStats.p95, 3),
      lesionDeltaEOver10Pct: roundOrNull(lesionStats.over10Pct, 2),
      rawLesionMeanDeltaE: roundOrNull(rawLesionMeanDeltaE, 3),
      skinMeanDeltaE: roundOrNull(skinStats.mean, 3),
      skinP95DeltaE: roundOrNull(skinStats.p95, 3),
      overlapMeanDeltaE: roundOrNull(overlapStats.mean, 3),
      overlapP95DeltaE: roundOrNull(overlapStats.p95, 3),
      rawOverlapMeanDeltaE: roundOrNull(rawOverlapMeanDeltaE, 3),
    },
  };
}
