// DOM-independent app configuration and parameter validation for CBCT Panorama.
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "cbct-panorama",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const PHANTOM_FILENAME = "synthetic-cbct-mandible.nii.gz";
export const PHANTOM_SHA256 =
  "a132af8aee10528722c42459ceb070168c0b15ec8bbf00c8865ac9428b15cec2";

// Analytical reference arch control points for synthetic-cbct-mandible.nii.gz
// (right posterior -> anterior -> left posterior at z = 6.0 mm).
export const REFERENCE_MANDIBLE_ARCH_MM = Object.freeze(
  [0.2, 0.55, 1.0, 1.57, 2.14, 2.59, 2.94].map((th) =>
    Object.freeze([
      Number((26 * Math.cos(th)).toFixed(2)),
      Number((28 * Math.sin(th) - 6).toFixed(2)),
      6.0,
    ]),
  ),
);

export const SLAB_MODES = Object.freeze(["raysum", "mean", "mip"]);

export const WL_PRESETS = Object.freeze({
  bone: Object.freeze({ label: "Bone", windowWidth: 2500, windowLevel: 500 }),
  soft: Object.freeze({ label: "Soft tissue", windowWidth: 400, windowLevel: 40 }),
  custom: Object.freeze({ label: "Custom", windowWidth: 2500, windowLevel: 500 }),
});

export const LIMITS = Object.freeze({
  slabThicknessMm: Object.freeze({ min: 1, max: 20, default: 8 }),
  crossSectionSpacingMm: Object.freeze({ min: 1, max: 10, default: 4 }),
  crossSectionWidthMm: Object.freeze({ min: 8, max: 60, default: 24 }),
  crossSectionHeightMm: Object.freeze({ min: 10, max: 80, default: 28 }),
  windowWidth: Object.freeze({ min: 10, max: 12000, default: 2500 }),
  windowLevel: Object.freeze({ min: -2000, max: 4000, default: 500 }),
  archCoordMm: Object.freeze({ min: -500, max: 500 }),
  maxArchPoints: 32,
  maxArchLengthMm: 500,
  maxArchSamples: 1000,
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

function readBoundedNumber(raw, field, { min, max, default: fallback }, label) {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new SettingsError(field, `${label} must be a finite number.`);
  }
  if (value < min || value > max) {
    throw new SettingsError(field, `${label} must be between ${min} and ${max} mm.`);
  }
  return value;
}

export function validateArchControlPoints(points, field = "archPointsJson") {
  if (!Array.isArray(points) || points.length < 2) {
    throw new SettingsError(
      field,
      "Arch spline requires at least 2 [x, y, z] control points in mm.",
    );
  }
  if (points.length > LIMITS.maxArchPoints) {
    throw new SettingsError(
      field,
      `Arch spline supports at most ${LIMITS.maxArchPoints} control points.`,
    );
  }
  const { min: coordMin, max: coordMax } = LIMITS.archCoordMm;
  const normalized = points.map((pt, index) => {
    if (!Array.isArray(pt) || pt.length !== 3) {
      throw new SettingsError(
        field,
        `Arch control point #${index + 1} must be an [x, y, z] array in mm.`,
      );
    }
    const coords = pt.map(Number);
    if (!coords.every(Number.isFinite)) {
      throw new SettingsError(
        field,
        `Arch control point #${index + 1} contains non-finite coordinates.`,
      );
    }
    if (coords.some((c) => c < coordMin || c > coordMax)) {
      throw new SettingsError(
        field,
        `Arch control point #${index + 1} coordinates must be within [${coordMin}, ${coordMax}] mm.`,
      );
    }
    return coords;
  });

  let polylineLengthMm = 0;
  for (let i = 1; i < normalized.length; i++) {
    const a = normalized[i - 1];
    const b = normalized[i];
    polylineLengthMm += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (polylineLengthMm > LIMITS.maxArchLengthMm) {
      throw new SettingsError(
        field,
        `Arch length (${polylineLengthMm.toFixed(1)} mm) exceeds the ${LIMITS.maxArchLengthMm} mm safety limit.`,
      );
    }
  }
  if (polylineLengthMm < 1e-6) {
    throw new SettingsError(field, "Arch control points are collapsed to zero length.");
  }
  return normalized;
}

export function parseArchPointsJson(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return null;
  }
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw new SettingsError(
      "archPointsJson",
      "archPointsJson must be a valid JSON array of [x, y, z] coordinates in mm.",
    );
  }
  return validateArchControlPoints(parsed, "archPointsJson");
}

export function readSettings(raw = {}) {
  const slabThicknessMm = readBoundedNumber(
    raw.slabThicknessMm,
    "slabThicknessMm",
    LIMITS.slabThicknessMm,
    "Slab thickness",
  );
  const slabMode = String(raw.slabMode ?? "raysum").trim().toLowerCase();
  if (!SLAB_MODES.includes(slabMode)) {
    throw new SettingsError(
      "slabMode",
      `Projection mode must be one of: ${SLAB_MODES.join(", ")}.`,
    );
  }
  const crossSectionSpacingMm = readBoundedNumber(
    raw.crossSectionSpacingMm,
    "crossSectionSpacingMm",
    LIMITS.crossSectionSpacingMm,
    "Cross-section spacing",
  );
  const crossSectionWidthMm = readBoundedNumber(
    raw.crossSectionWidthMm,
    "crossSectionWidthMm",
    LIMITS.crossSectionWidthMm,
    "Cross-section width",
  );
  const crossSectionHeightMm = readBoundedNumber(
    raw.crossSectionHeightMm,
    "crossSectionHeightMm",
    LIMITS.crossSectionHeightMm,
    "Cross-section height",
  );
  const archPointsMm = parseArchPointsJson(raw.archPointsJson);

  return {
    slabThicknessMm,
    slabMode,
    crossSectionSpacingMm,
    crossSectionWidthMm,
    crossSectionHeightMm,
    archPointsMm,
  };
}
