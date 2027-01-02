// Pure DOM-free skin colorimetry: IEC 61966-2-1 sRGB -> CIE XYZ (D65) -> CIE L*a*b*,
// Shades of Gray (p=6) white balance, Individual Typology Angle (ITA°), and exact CIEDE2000.
import {
  D65_WHITE,
  SRGB_TO_LINEAR_LUT,
  ciede2000,
  linearRgbToLab,
  linearRgbToXyz,
  linearToSrgb,
  srgbToLab,
  srgbToLinear,
  xyzToLab,
} from "@neurodesk/dermatology-core/colorimetry";

export {
  D65_WHITE,
  SRGB_TO_LINEAR_LUT,
  ciede2000,
  linearRgbToLab,
  linearRgbToXyz,
  linearToSrgb,
  srgbToLab,
  srgbToLinear,
  xyzToLab,
};

const RAD_TO_DEG = 180 / Math.PI;

/**
 * Shades of Gray (Finlayson & Trezzi 2004) illuminant normalization gains in linear RGB space
 * using the Minkowski p-norm (default p = 6) over valid pixels.
 */
export function computeShadesOfGrayGains(rgba, validMask = null, p = 6) {
  const count = rgba.length >>> 2;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let valid = 0;
  for (let i = 0; i < count; i++) {
    if (validMask && !validMask[i]) continue;
    const base = i << 2;
    const r = SRGB_TO_LINEAR_LUT[rgba[base]];
    const g = SRGB_TO_LINEAR_LUT[rgba[base + 1]];
    const b = SRGB_TO_LINEAR_LUT[rgba[base + 2]];
    sumR += r ** p;
    sumG += g ** p;
    sumB += b ** p;
    valid++;
  }
  if (!valid) return { r: 1, g: 1, b: 1 };
  const eR = (sumR / valid) ** (1 / p);
  const eG = (sumG / valid) ** (1 / p);
  const eB = (sumB / valid) ** (1 / p);
  const meanE = (eR + eG + eB) / 3;
  if (meanE < 1e-6) return { r: 1, g: 1, b: 1 };
  return {
    r: eR > 1e-6 ? meanE / eR : 1,
    g: eG > 1e-6 ? meanE / eG : 1,
    b: eB > 1e-6 ? meanE / eB : 1,
  };
}

/**
 * Six skin typology bands by Individual Typology Angle (Chardon et al. 1991; Del Bino & Bernerd 2013).
 * Ordered from lightest (>55°) to darkest (<=-30°).
 */
export const ITA_BANDS = Object.freeze([
  Object.freeze({ id: "very-light", label: "Very Light", min: 55, max: 90 }),
  Object.freeze({ id: "light", label: "Light", min: 41, max: 55 }),
  Object.freeze({ id: "intermediate", label: "Intermediate", min: 28, max: 41 }),
  Object.freeze({ id: "tan", label: "Tan", min: 10, max: 28 }),
  Object.freeze({ id: "brown", label: "Brown", min: -30, max: 10 }),
  Object.freeze({ id: "dark", label: "Dark", min: -90, max: -30 }),
]);

export const ITA_MIN_B = 1.0;
export const ITA_UNAVAILABLE_BAND = 6;
export const ITA_UNAVAILABLE_LABEL = "Outside skin domain";

/** True when CIE b* lies in the valid yellow-positive skin domain (b* > 1) for ITA°. */
export function isItaValidB(b) {
  return Number.isFinite(b) && b > ITA_MIN_B;
}

/**
 * Individual Typology Angle (ITA°) in degrees: atan((L* - 50) / b*) * 180 / π
 * defined only for yellow-positive skin pixels (b* > 1); returns NaN outside that domain
 * where atan((L* - 50) / b*) flips discontinuously from -90° to +90°.
 */
export function computeIta(L, b) {
  if (!Number.isFinite(L) || !isItaValidB(b)) return Number.NaN;
  return Math.atan((L - 50) / b) * RAD_TO_DEG;
}

/**
 * Band index 0..5 into ITA_BANDS for a valid ITA° angle, or ITA_UNAVAILABLE_BAND (6)
 * when ITA° is non-finite or b* <= 1.
 */
export function itaBandIndex(ita, b = undefined) {
  if (!Number.isFinite(ita) || (b !== undefined && !isItaValidB(b))) {
    return ITA_UNAVAILABLE_BAND;
  }
  if (ita > 55) return 0;
  if (ita > 41) return 1;
  if (ita > 28) return 2;
  if (ita > 10) return 3;
  if (ita > -30) return 4;
  return 5;
}

/** Six-band skin typology classification label from ITA°, or "Outside skin domain". */
export function classifyIta(ita, b = undefined) {
  const idx = itaBandIndex(ita, b);
  return idx === ITA_UNAVAILABLE_BAND ? ITA_UNAVAILABLE_LABEL : ITA_BANDS[idx].label;
}
