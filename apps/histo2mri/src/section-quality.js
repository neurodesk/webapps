// Contrast-polarity and registration-quality checks for histo2mri.
// histo2mri matches bright tissue on a dark (T1-like) background. A bright-field
// section supplied with its own tissue mask (without --cleanslide) has dark tissue
// on a bright background and can align onto a wrong, tilted plane with few inliers.
import { rgbaToGray } from "./clean-preview.js";

// Bare bright-field slide glass sits near 200-255 (cleanslide default threshold is 240);
// dark-field, fluorescence, and cleanslide-cleaned backgrounds sit near 0-40.
export const BRIGHT_BACKGROUND_MIN = 160;
// Clear dark-on-bright separation (about 8% of 8-bit dynamic range, well above noise).
export const INVERTED_CONTRAST_MARGIN = 20;
// Minimum valid pixels inside and outside the mask (at least 1% of image, floor 50)
// so tightly cropped sections with almost no background never trigger noise warnings.
const MIN_REGION_PIXELS = 50;
const MIN_REGION_FRACTION = 0.01;

// Minimum pixels on the registered sheet to compute intensity correlation reliably.
const MIN_SHEET_PIXELS = 100;
// Positive patch correlation drives histo2mri; a sheet with near-zero or negative
// correlation (r < 0.05) failed to match tissue contrast to the T1w MRI.
export const LOW_SHEET_CORRELATION = 0.05;
// When input contrast was already flagged as inverted, require clearer agreement.
export const INVERTED_INPUT_CORRELATION = 0.15;
// Sparse inlier threshold only paired with weak correlation (note: valid small sections
// such as NextBrain P2.3 can succeed with 11 inliers when correlation and tilt are good).
export const SPARSE_INLIERS_MAX = 9;

export const CONTRAST_WARNING_TEXT =
  "Dark tissue on bright background: histo2mri expects bright tissue on dark, or cleanslide.";

/**
 * Check whether a histology section paired with a tissue mask (when --cleanslide is off)
 * has dark tissue on a bright background rather than bright tissue on a dark background.
 *
 * Returns null for normal fluorescence sections, cleaned bright-field sections, missing
 * previews, or masks that cover almost the entire frame.
 */
export function assessSectionContrast(histologyPreview, maskPreview) {
  if (!histologyPreview?.data || !maskPreview?.data) return null;
  if (
    histologyPreview.width !== maskPreview.width ||
    histologyPreview.height !== maskPreview.height
  ) {
    return null;
  }
  const pixelCount = histologyPreview.width * histologyPreview.height;
  if (pixelCount <= 0) return null;

  const gray = rgbaToGray(histologyPreview.data);
  const mask = rgbaToGray(maskPreview.data);
  let maxMask = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] > maxMask) maxMask = mask[i];
  }
  if (maxMask <= 0) return null;

  const insideFloor = maxMask * 0.8;
  const outsideCeiling = maxMask * 0.2;
  let insideSum = 0;
  let insideCount = 0;
  let outsideSum = 0;
  let outsideCount = 0;
  for (let i = 0; i < pixelCount; i++) {
    const m = mask[i];
    if (m >= insideFloor) {
      insideSum += gray[i];
      insideCount += 1;
    } else if (m <= outsideCeiling) {
      outsideSum += gray[i];
      outsideCount += 1;
    }
  }

  const minPixels = Math.max(MIN_REGION_PIXELS, Math.floor(pixelCount * MIN_REGION_FRACTION));
  if (insideCount < minPixels || outsideCount < minPixels) return null;

  const insideMean = insideSum / insideCount;
  const outsideMean = outsideSum / outsideCount;
  const inverted =
    outsideMean >= BRIGHT_BACKGROUND_MIN &&
    outsideMean - insideMean >= INVERTED_CONTRAST_MARGIN;
  if (!inverted) return null;

  return {
    inverted: true,
    insideMean,
    outsideMean,
    message: CONTRAST_WARNING_TEXT,
  };
}

/**
 * Pearson correlation between histology and MRI intensities on valid tissue pixels
 * of the registered sheet (`grid.valid && histo > 0 && mri > 0`).
 * Returns null if too few pixels or either image is constant.
 */
export function sheetIntensityCorrelation(grid) {
  if (!grid?.valid || !grid?.histo || !grid?.mri) return null;
  const n = Math.min(grid.valid.length, grid.histo.length, grid.mri.length);
  let count = 0;
  let sumH = 0;
  let sumM = 0;
  for (let i = 0; i < n; i++) {
    if (!grid.valid[i]) continue;
    const h = grid.histo[i];
    const m = grid.mri[i];
    if (!(h > 0 && m > 0 && Number.isFinite(h) && Number.isFinite(m))) continue;
    count += 1;
    sumH += h;
    sumM += m;
  }
  if (count < MIN_SHEET_PIXELS) return null;

  const meanH = sumH / count;
  const meanM = sumM / count;
  let cov = 0;
  let varH = 0;
  let varM = 0;
  for (let i = 0; i < n; i++) {
    if (!grid.valid[i]) continue;
    const h = grid.histo[i];
    const m = grid.mri[i];
    if (!(h > 0 && m > 0 && Number.isFinite(h) && Number.isFinite(m))) continue;
    const dh = h - meanH;
    const dm = m - meanM;
    cov += dh * dm;
    varH += dh * dh;
    varM += dm * dm;
  }
  const denom = Math.sqrt(varH * varM);
  if (!(denom > 0)) return null;
  return cov / denom;
}

/**
 * Assess registration quality from the engine's stage summary, the registered sheet
 * intensities, and whether the input contrast was flagged as dark-on-bright.
 * Stays silent (`lowConfidence: false`) on ordinary good registrations.
 */
export function assessRegistrationQuality({ record, grid = null, contrastWarning = null }) {
  const plane = record?.results?.plane ?? {};
  const matches = record?.results?.matches ?? {};
  const engineWarnings = Array.isArray(plane.warnings) ? plane.warnings.filter(Boolean) : [];
  const inliers = Array.isArray(plane.inPlaneKept) && Number.isFinite(plane.inPlaneKept[0])
    ? plane.inPlaneKept[0]
    : Number.isFinite(matches.clean)
      ? matches.clean
      : null;
  const inliersTotal = Array.isArray(plane.inPlaneKept) && Number.isFinite(plane.inPlaneKept[1])
    ? plane.inPlaneKept[1]
    : null;
  const tiltDeg = Number.isFinite(plane.tiltDeg) ? plane.tiltDeg : null;
  const sheetCorrelation = sheetIntensityCorrelation(grid);
  const inputContrastInverted = Boolean(contrastWarning?.inverted);

  const reasons = [];
  for (const warning of engineWarnings) reasons.push(warning);
  if (inputContrastInverted && (sheetCorrelation === null || sheetCorrelation < INVERTED_INPUT_CORRELATION)) {
    reasons.push("Section has dark tissue on a bright background; histo2mri expects bright tissue on dark (or --cleanslide).");
  }
  if (sheetCorrelation !== null && sheetCorrelation < LOW_SHEET_CORRELATION) {
    reasons.push(`Registered sheet intensity correlation with the MRI is very low (r = ${sheetCorrelation.toFixed(2)}).`);
  }
  if (
    inliers !== null &&
    inliers <= SPARSE_INLIERS_MAX &&
    sheetCorrelation !== null &&
    sheetCorrelation < INVERTED_INPUT_CORRELATION
  ) {
    reasons.push(`Only ${inliers} matching point${inliers === 1 ? "" : "s"} found. Check the section orientation, rotation and flip before using this result.`);
  }

  const lowConfidence = reasons.length > 0;
  if (!lowConfidence) {
    return {
      lowConfidence: false,
      inliers,
      inliersTotal,
      tiltDeg,
      sheetCorrelation,
      inputContrastInverted,
      reasons: [],
      statusMessage: null,
      resultMessage: null,
      logMessage: null,
    };
  }

  const parts = [];
  if (inliers !== null) parts.push(`${inliers} match${inliers === 1 ? "" : "es"}`);
  if (sheetCorrelation !== null) parts.push(`r=${sheetCorrelation.toFixed(2)}`);
  const metrics = parts.length ? ` (${parts.join(", ")})` : "";
  const advice = inputContrastInverted
    ? "invert contrast or turn on cleanslide"
    : "check contrast, rotation and flip";
  const statusMessage = `Low-confidence match${metrics} — ${advice}`;
  const resultMessage = `Low-confidence registration${metrics}: ${advice}.`;
  const logMessage = `Low-confidence registration${metrics}${tiltDeg !== null ? `, plane tilt ${tiltDeg.toFixed(1)}°` : ""}: ${reasons.join(" ")}`;

  return {
    lowConfidence: true,
    inliers,
    inliersTotal,
    tiltDeg,
    sheetCorrelation,
    inputContrastInverted,
    reasons,
    statusMessage,
    resultMessage,
    logMessage,
  };
}
