// DOM-independent Dental Film Ruler configuration and parameter validation.
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "dental-film-ruler",
  title: automation.title,
  version: packageJson.version,
});

export const DISCLAIMER = DENTAL_DISCLAIMER;

export const CALIBRATION_MODES = Object.freeze([
  "none",
  "ruler",
  "dicom",
  "manual",
]);

export const REFERENCE_PLANES = Object.freeze([
  "object",
  "detector",
]);

export const DEFAULTS = Object.freeze({
  calibrationMode: "none",
  referenceMm: 10.0,
  referencePlane: "object",
  manualPixelsPerMm: 0,
  magnificationFactor: 1.0,
});

export class SettingsError extends RangeError {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

function parsePoint(raw, field) {
  if (raw === undefined || raw === null) return null;
  let x;
  let y;
  if (Array.isArray(raw) && raw.length === 2) {
    x = Number(raw[0]);
    y = Number(raw[1]);
  } else if (typeof raw === "object") {
    x = Number(raw.x);
    y = Number(raw.y);
  } else {
    throw new SettingsError(field, `${field} must be an [x, y] coordinate pair.`);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new SettingsError(field, `${field} coordinates must be finite numbers.`);
  }
  return Object.freeze({ x, y });
}

export function readSettings(raw = {}) {
  const calibrationMode = String(raw.calibrationMode ?? DEFAULTS.calibrationMode).trim();
  if (!CALIBRATION_MODES.includes(calibrationMode)) {
    throw new SettingsError(
      "calibrationMode",
      `Unsupported calibration mode "${calibrationMode}". Expected ruler, dicom, manual, or none.`,
    );
  }

  const referenceMm = Number(raw.referenceMm ?? DEFAULTS.referenceMm);
  if (!Number.isFinite(referenceMm) || referenceMm < 0.1 || referenceMm > 500) {
    throw new SettingsError(
      "referenceMm",
      "Reference length must be between 0.1 mm and 500 mm.",
    );
  }

  const referencePlane = String(raw.referencePlane ?? DEFAULTS.referencePlane).trim();
  if (!REFERENCE_PLANES.includes(referencePlane)) {
    throw new SettingsError(
      "referencePlane",
      `Unsupported reference plane "${referencePlane}". Expected object or detector.`,
    );
  }

  const manualPixelsPerMm = Number(raw.manualPixelsPerMm ?? DEFAULTS.manualPixelsPerMm);
  if (!Number.isFinite(manualPixelsPerMm) || manualPixelsPerMm < 0 || manualPixelsPerMm > 1000) {
    throw new SettingsError(
      "manualPixelsPerMm",
      "Manual scale must be between 0 and 1000 px/mm.",
    );
  }
  if (calibrationMode === "manual" && manualPixelsPerMm <= 0) {
    throw new SettingsError(
      "manualPixelsPerMm",
      "Enter a positive manual scale (px/mm) when using Manual calibration.",
    );
  }

  const magnificationFactor = Number(raw.magnificationFactor ?? DEFAULTS.magnificationFactor);
  if (!Number.isFinite(magnificationFactor) || magnificationFactor < 1.0 || magnificationFactor > 2.0) {
    throw new SettingsError(
      "magnificationFactor",
      "Magnification factor must be between 1.0 and 2.0.",
    );
  }

  return Object.freeze({
    calibrationMode,
    referenceMm,
    referencePlane,
    manualPixelsPerMm,
    magnificationFactor,
    ref1: parsePoint(raw.ref1, "ref1"),
    ref2: parsePoint(raw.ref2, "ref2"),
    p1: parsePoint(raw.p1, "p1"),
    p2: parsePoint(raw.p2, "p2"),
    p3: parsePoint(raw.p3, "p3"),
  });
}
