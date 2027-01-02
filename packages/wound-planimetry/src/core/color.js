// Pure DOM-free sRGB <-> CIE L*a*b* (D65) and HSV hue conversions for wound
// planimetry and color-based RYB tissue estimation.
import {
  ALPHA_VALID_THRESHOLD,
  rgbToLab,
  rgbaToLabPlanes,
} from "@neurodesk/dermatology-core/colorimetry";

export const ALPHA_OPAQUE_MIN = ALPHA_VALID_THRESHOLD;
export { rgbToLab };

/**
 * Compute HSV hue in degrees [0, 360) for an sRGB triplet (0–255 per channel).
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {number}
 */
export function rgbToHue(r, g, b) {
  const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const delta = max - min;
  if (delta === 0) return 0;
  let h;
  if (max === r) h = 60 * (((g - b) / delta) % 6);
  else if (max === g) h = 60 * ((b - r) / delta + 2);
  else h = 60 * ((r - g) / delta + 4);
  return h < 0 ? h + 360 : h;
}

/**
 * Convert an sRGB triplet (0–255 per channel) to HSV with H in [0, 360), S in [0, 1], V in [0, 1].
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {[number, number, number]} [H, S, V]
 */
export function rgbToHsv(r, g, b) {
  const rf = r / 255;
  const gf = g / 255;
  const bf = b / 255;
  const max = Math.max(rf, gf, bf);
  const min = Math.min(rf, gf, bf);
  const delta = max - min;
  const h = rgbToHue(r, g, b);
  const s = max === 0 ? 0 : delta / max;
  return [h, s, max];
}

/**
 * Convert an RGBA pixel buffer into CIE L*a*b* Float32Arrays plus an opacity mask
 * (alpha >= 128). Transparent pixels are excluded (opaque[i] = 0) and skipped.
 * Hue is computed on demand for wound-bed pixels in classifyRyb to avoid
 * allocating unused full-image H/S/V arrays.
 *
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @returns {{ L: Float32Array, a: Float32Array, b: Float32Array, opaque: Uint8Array, rgba: Uint8Array | Uint8ClampedArray }}
 */
export function rgbaToColorArrays(rgba, width, height) {
  const { L, a, b, opaque } = rgbaToLabPlanes(rgba, width, height, { alphaThreshold: ALPHA_OPAQUE_MIN });
  return { L, a, b, opaque, rgba };
}
