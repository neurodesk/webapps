// How a SamSrf map is drawn on the cortex. Pure, so it is tested under Node.
//
// NiiVue (1.0.0-rc.26) colours a mesh layer from calMin to calMax and leaves
// only nonnegative values below calMin transparent; NaN is drawn black. So a
// layer is encoded rather than handed over raw: shown vertices map their value's
// place in the display window onto [1, 2], hidden ones are 0, and the layer is
// drawn with calMin 1 and calMax 2. The window and the R² threshold therefore
// live here, not in NiiVue.

import { findThresholdR2Name, hemisphereOf as fileHemisphere, isRawR2Name, thresholdR2Label } from "@neurodesk/samsrf/inputs";
import { activeSchemeForKind, defaultColourState } from "./colour-schemes.js";

export const POLAR_COLORMAP = "samsrf-romao-rev";

// Kept for backward compatibility with tests that verify a cyclic fallback control-point table.
export const POLAR_COLORMAP_POINTS = Object.freeze({
  I: [0, 43, 85, 128, 170, 213, 255],
  R: [255, 255, 0, 0, 0, 255, 255],
  G: [0, 255, 255, 255, 0, 0, 0],
  B: [0, 0, 0, 255, 255, 255, 0],
  A: [255, 255, 255, 255, 255, 255, 255],
});

/** @typedef {'polar' | 'eccentricity' | 'r2' | 'size' | 'other'} MapKind */

/** @returns {MapKind} */
export function mapKind(name) {
  if (/^polar/i.test(name)) return "polar";
  if (/^eccentricity/i.test(name)) return "eccentricity";
  if (isRawR2Name(name)) return "r2";
  if (/sigma|fwhm|centre|surround|size/i.test(name)) return "size";
  return "other";
}

const LABELS = { polar: "Polar angle", eccentricity: "Eccentricity", r2: "R²" };

export function mapLabel(name) {
  return LABELS[mapKind(name)] ?? name;
}

/**
 * Selects the quality row used to threshold displayed maps (matching MATLAB's `samsrf_surf`,
 * which masks on row 1 of `Srf.Data`: `nR^2` when averaged runs exist, otherwise `R^2`).
 * Delegates to the shared canonical resolver in `@neurodesk/samsrf/inputs`.
 */
export function thresholdRowName(names) {
  return findThresholdR2Name(names);
}

/** Display label for a threshold quality row (`"nR²"` or `"R²"`), or `null` when absent. */
export function thresholdRowLabel(name) {
  return thresholdR2Label(name);
}

/** The order maps are offered in: the four retinotopy maps first. */
export function mapOrder(names) {
  const rank = { polar: 0, eccentricity: 1, size: 2, r2: 3, other: 4 };
  return [...names].sort((a, b) => rank[mapKind(a)] - rank[mapKind(b)]);
}

/**
 * Key under which custom linear colour-scale bounds are stored for a map name.
 * Polar angle uses a cyclic colour wheel (`null`); eccentricity and raw R² share their map kind;
 * all other maps (`Sigma`, `Centre`, `Surround`, `Fwhm`, `x0`, `Beta`, `nR^2`, `RLat`, …) keep
 * independent keys so setting one map's scale never clobbers another.
 */
export function scaleKey(name) {
  const kind = mapKind(name);
  if (kind === "polar") return null;
  if (kind === "eccentricity") return "eccentricity";
  if (kind === "r2") return "r2";
  const normalized = String(name ?? "").trim().normalize("NFC").toLowerCase();
  return normalized ? `map:${normalized}` : "other";
}

/**
 * Resolves an effective `[low, high]` display window from an automatic window and optional
 * user bounds `{ min, max }` (`null` means automatic on that side). Never produces an inverted
 * or degenerate window: if a persisted bound crosses the active automatic endpoint, falls back
 * to `autoWindow` with `conflict: true` while preserving the user's stored preference.
 */
export function resolveWindow(autoWindow, bounds = null) {
  const [autoLow, autoHigh] = autoWindow;
  const min = typeof bounds?.min === "number" && Number.isFinite(bounds.min) ? bounds.min : null;
  const max = typeof bounds?.max === "number" && Number.isFinite(bounds.max) ? bounds.max : null;
  if (min === null && max === null) {
    return { window: [autoLow, autoHigh], custom: { min: null, max: null }, conflict: false };
  }
  const low = min ?? autoLow;
  const high = max ?? autoHigh;
  if (!(low < high) || !Number.isFinite(high - low)) {
    return { window: [autoLow, autoHigh], custom: { min, max }, conflict: true };
  }
  return { window: [low, high], custom: { min, max }, conflict: false };
}

/**
 * Counts finite passing values (`r2 > threshold`) that fall strictly below `low` or strictly
 * above `high` and therefore clamp to the ends of the colour scheme.
 */
export function countClamped(values, r2, threshold, [low, high]) {
  let below = 0;
  let above = 0;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!(Number.isFinite(r2[index]) && r2[index] > threshold) || !Number.isFinite(value)) continue;
    if (value < low) below += 1;
    else if (value > high) above += 1;
  }
  return { below, above };
}

/**
 * The value window and active colour scheme for a map. Uses SamSrf's defaults (`-romao`, `fire`,
 * `hawaii`) and automatic windows unless overridden by `colourState`.
 */
export function mapStyle(name, values, { r2, threshold, scalingFactor, colourState = defaultColourState() }) {
  const kind = mapKind(name);
  const scheme = activeSchemeForKind(colourState, kind);
  const colormap = scheme.nvKey;
  let autoWindow;
  if (kind === "polar") {
    autoWindow = [-180, 180];
  } else if (kind === "r2") {
    autoWindow = [0, 1];
  } else {
    const [low, high] = percentiles(shownValues(values, r2, threshold), 0.02, 0.98);
    if (kind === "eccentricity") {
      autoWindow = [0, Number(scalingFactor) > 0 ? Number(scalingFactor) : Math.max(high, 1e-6)];
    } else if (kind === "size") {
      autoWindow = [0, Math.max(high, 1e-6)];
    } else {
      autoWindow = low < high ? [low, high] : [low - 1, low + 1];
    }
  }
  const key = scaleKey(name);
  const bounds = key && colourState?.scaleBounds && Object.hasOwn(colourState.scaleBounds, key)
    ? colourState.scaleBounds[key]
    : null;
  const resolved = key ? resolveWindow(autoWindow, bounds) : {
    window: autoWindow,
    custom: { min: null, max: null },
    conflict: false,
  };
  return {
    kind,
    colormap,
    scheme,
    window: resolved.window,
    autoWindow,
    scaleKey: key,
    custom: resolved.custom,
    conflict: resolved.conflict,
  };
}

function shownValues(values, r2, threshold) {
  const shown = [];
  for (let index = 0; index < values.length; index++) {
    if (Number.isFinite(r2[index]) && r2[index] > threshold && Number.isFinite(values[index])) shown.push(values[index]);
  }
  return shown;
}

function percentiles(values, low, high) {
  if (!values.length) return [0, 1];
  const sorted = Float64Array.from(values).sort();
  const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)))];
  return [at(low), at(high)];
}

function wrap360(deg) {
  const mod = ((deg % 360) + 360) % 360;
  return mod === 360 ? 0 : mod;
}

/**
 * SamSrf's polar-angle colour wheel position in `[0, 1)` (matching `Render/samsrf_surf.m` lines
 * 327-346):
 * - LH (or visual-field unmirrored): `u = mod(theta + 270, 360) / 360`
 * - RH (mirrored): `u = mod(90 - theta, 360) / 360`
 *
 * Mirror identity: `polarWheelFraction(theta, "rh") === polarWheelFraction(180 - theta, "lh")`.
 * Upper vertical (+90°) -> 0, contralateral horizontal (LH 0°, RH ±180°) -> 0.75,
 * lower vertical (-90°) -> 0.5, ipsilateral horizontal (LH ±180°, RH 0°) -> 0.25.
 */
export function polarWheelFraction(thetaDeg, side = "lh") {
  const wrapped = side === "rh" ? wrap360(90 - thetaDeg) : wrap360(thetaDeg + 270);
  return wrapped / 360;
}

/**
 * Encode a polar-angle map onto `[1, 2]` (0 where masked/below threshold) with optional
 * per-hemisphere mirroring (including per-vertex bilateral mirroring when `nvertLh` is known).
 */
export function encodePolarOverlay(values, r2, threshold, { hemisphere = "lh", nvertLh = null, mirror = true } = {}) {
  const encoded = new Float32Array(values.length);
  const canMirrorBi = hemisphere === "bi" && Number.isInteger(nvertLh) && nvertLh > 0 && nvertLh < values.length;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!(Number.isFinite(r2[index]) && r2[index] > threshold) || !Number.isFinite(value)) continue;
    let side = "lh";
    if (mirror) {
      if (hemisphere === "rh") side = "rh";
      else if (canMirrorBi && index >= nvertLh) side = "rh";
    }
    encoded[index] = 1 + polarWheelFraction(value, side);
  }
  return encoded;
}

/**
 * Encode a scalar map for a NiiVue mesh/volume layer (see the note at the top): a vertex/voxel is
 * shown when its R² is above the threshold, as SamSrf's DisplayMaps does.
 * @returns {Float32Array}
 */
export function encodeOverlay(values, r2, threshold, [low, high]) {
  const encoded = new Float32Array(values.length);
  const span = high - low || 1;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!(Number.isFinite(r2[index]) && r2[index] > threshold) || !Number.isFinite(value)) continue;
    encoded[index] = 1 + Math.min(1, Math.max(0, (value - low) / span));
  }
  return encoded;
}

/** How many vertices a threshold keeps, for the info bar. */
export function countShown(r2, threshold) {
  let count = 0;
  for (const value of r2) if (Number.isFinite(value) && value > threshold) count++;
  return count;
}

/** Camera positions for left, right, and bilateral cortical surfaces. */
export function cameraFor(view, hemisphere) {
  if (hemisphere === "bi") {
    const bilateralViews = {
      posterior: { azimuth: 0, elevation: 0 },
      ventral: { azimuth: 180, elevation: -90 },
      dorsal: { azimuth: 0, elevation: 90 },
      left: { azimuth: 90, elevation: 0 },
      right: { azimuth: 270, elevation: 0 },
    };
    return bilateralViews[view] ?? bilateralViews.posterior;
  }
  const left = hemisphere !== "rh";
  const views = {
    lateral: { azimuth: left ? 90 : 270, elevation: 0 },
    medial: { azimuth: left ? 270 : 90, elevation: 0 },
    posterior: { azimuth: 0, elevation: 0 },
    ventral: { azimuth: 180, elevation: -90 },
  };
  return views[view] ?? views.lateral;
}

/** lh, rh or bi from a file name or iterable of file names such as lh_uBars1.gii, rh.inflated, bi.inflated. */
export function hemisphereOf(names) {
  const list = typeof names === "string" ? [names] : names;
  let sawLh = false;
  let sawRh = false;
  for (const name of list) {
    const side = fileHemisphere(name);
    if (side === "bi") return "bi";
    if (side === "lh") sawLh = true;
    if (side === "rh") sawRh = true;
  }
  if (sawLh && sawRh) return "bi";
  if (sawLh) return "lh";
  if (sawRh) return "rh";
  return null;
}
