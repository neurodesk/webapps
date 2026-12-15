// DOM-independent configuration, limits, phantom guard, and settings validation for CBCT-to-Ceph.
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "cbct-ceph",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const PHANTOM_FILENAME = "synthetic-cbct-skull.nii.gz";
export const PHANTOM_SHA256 =
  "4050bd0a6b2bc7fe7a5c0fdcf7b67114c04ba7e5efff9dc49799390b0d9cb808";

// Reference RAS mm Frankfort Horizontal landmarks for synthetic-cbct-skull.nii.gz ONLY.
export const DEMO_FRANKFORT_LANDMARKS_RAS = Object.freeze({
  porionRight: Object.freeze([52, -18, 8]),
  porionLeft: Object.freeze([-52, -18, 8]),
  orbitaleRight: Object.freeze([26, 52, 8]),
  orbitaleLeft: Object.freeze([-26, 52, 8]),
});

export const VIEWS = Object.freeze([
  "lateral-right",
  "lateral-left",
  "pa",
  "half-right",
  "half-left",
]);

export const VIEW_LABELS = Object.freeze({
  "lateral-right": "Right Lateral (facing right)",
  "lateral-left": "Left Lateral (facing left)",
  pa: "PA Frontal (viewer left = R)",
  "half-right": "Right Half-Skull (lateral slab)",
  "half-left": "Left Half-Skull (lateral slab)",
});

export const GEOMETRIES = Object.freeze(["perspective", "orthogonal"]);

export const GEOMETRY_LABELS = Object.freeze({
  perspective: "Cone-beam perspective",
  orthogonal: "Orthogonal parallel (1.000×)",
});

export const MODES = Object.freeze(["ray-sum", "mip", "avg"]);

export const MODE_LABELS = Object.freeze({
  "ray-sum": "Ray-sum (Siddon integral)",
  mip: "Maximum intensity (MIP)",
  avg: "Average attenuation (AVG)",
});

export const CITATIONS = Object.freeze([
  Object.freeze({
    id: "kumar-2007",
    reference:
      "Kumar V, Ludlow JB, Mol A, Cevidanes L. Comparison of conventional and cone beam CT synthesized cephalograms. Dentomaxillofacial Radiology. 2007;36(5):263–269.",
    doi: "10.1259/dmfr/98032356",
  }),
  Object.freeze({
    id: "siddon-1985",
    reference:
      "Siddon RL. Fast calculation of the exact radiological path for a three-dimensional CT array. Medical Physics. 1985;12(2):252–255.",
    doi: "10.1118/1.595715",
  }),
]);

export const LIMITS = Object.freeze({
  sourceToMidplaneMm: Object.freeze({ min: 400, max: 5000, default: 1524 }),
  midplaneToDetectorMm: Object.freeze({ min: 0, max: 1000, default: 152 }),
  yawDeg: Object.freeze({ min: -45, max: 45, default: 0 }),
  pitchDeg: Object.freeze({ min: -45, max: 45, default: 0 }),
  rollDeg: Object.freeze({ min: -45, max: 45, default: 0 }),
  detectorMmPerPx: Object.freeze({ min: 0.3, max: 2.0, default: 0.8 }),
  gamma: Object.freeze({ min: 0.5, max: 2.0, default: 1.0 }),
  slabOverlapMm: Object.freeze({ min: 0, max: 30, default: 4 }),
  landmarkCoordMm: Object.freeze({ min: -500, max: 500 }),
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

/**
 * Strict phantom guard: demo Frankfort landmarks are auto-enabled ONLY when BOTH
 * the exact filename and SHA-256 digest match the pinned synthetic skull phantom.
 */
export function isVerifiedSkullPhantom(filename, sha256) {
  return (
    String(filename ?? "").trim().toLowerCase() === PHANTOM_FILENAME &&
    String(sha256 ?? "").trim().toLowerCase() === PHANTOM_SHA256
  );
}

function readBoundedNumber(raw, field, { min, max, default: fallback }, label, unit = "") {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new SettingsError(field, `${label} must be a finite number.`);
  }
  if (value < min || value > max) {
    const suffix = unit ? ` ${unit}` : "";
    throw new SettingsError(field, `${label} must be between ${min} and ${max}${suffix}.`);
  }
  return value;
}

function validateRasPoint(pt, name, field) {
  if (!Array.isArray(pt) || pt.length !== 3) {
    throw new SettingsError(field, `${name} must be an [x, y, z] RAS coordinate array in mm.`);
  }
  const coords = pt.map(Number);
  if (!coords.every(Number.isFinite)) {
    throw new SettingsError(field, `${name} contains non-finite coordinates.`);
  }
  const { min, max } = LIMITS.landmarkCoordMm;
  if (coords.some((c) => c < min || c > max)) {
    throw new SettingsError(field, `${name} coordinates must lie within [${min}, ${max}] mm.`);
  }
  return coords;
}

export function validateFrankfortLandmarks(landmarks, field = "frankfortLandmarksJson") {
  if (!landmarks || typeof landmarks !== "object") {
    throw new SettingsError(field, "Frankfort landmarks must be an object with RAS coordinates.");
  }
  const porionRight = validateRasPoint(landmarks.porionRight, "porionRight", field);
  const porionLeft = validateRasPoint(landmarks.porionLeft, "porionLeft", field);
  const orbitaleRight = landmarks.orbitaleRight
    ? validateRasPoint(landmarks.orbitaleRight, "orbitaleRight", field)
    : null;
  const orbitaleLeft = landmarks.orbitaleLeft
    ? validateRasPoint(landmarks.orbitaleLeft, "orbitaleLeft", field)
    : null;
  if (!orbitaleRight && !orbitaleLeft) {
    throw new SettingsError(
      field,
      "Provide at least one Orbitale landmark (orbitaleRight or orbitaleLeft) in RAS mm.",
    );
  }
  return {
    porionRight,
    porionLeft,
    ...(orbitaleRight ? { orbitaleRight } : {}),
    ...(orbitaleLeft ? { orbitaleLeft } : {}),
  };
}

export function parseFrankfortLandmarksJson(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return null;
  }
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw new SettingsError(
      "frankfortLandmarksJson",
      "frankfortLandmarksJson must be a valid JSON object of RAS landmark coordinates.",
    );
  }
  return validateFrankfortLandmarks(parsed, "frankfortLandmarksJson");
}

function readBoolean(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return Boolean(raw);
}

export function readSettings(raw = {}) {
  const view = String(raw.view ?? "lateral-right").trim().toLowerCase();
  if (!VIEWS.includes(view)) {
    throw new SettingsError("viewSelect", `View must be one of: ${VIEWS.join(", ")}.`);
  }

  const geometry = String(raw.geometry ?? "perspective").trim().toLowerCase();
  if (!GEOMETRIES.includes(geometry)) {
    throw new SettingsError(
      "geometrySelect",
      `Projection geometry must be one of: ${GEOMETRIES.join(", ")}.`,
    );
  }

  const mode = String(raw.mode ?? "ray-sum").trim().toLowerCase();
  if (!MODES.includes(mode)) {
    throw new SettingsError("modeSelect", `Projection mode must be one of: ${MODES.join(", ")}.`);
  }

  const sourceToMidplaneMm = readBoundedNumber(
    raw.sourceToMidplaneMm,
    "sourceToMidplaneMm",
    LIMITS.sourceToMidplaneMm,
    "Source-to-midplane distance",
    "mm",
  );
  const midplaneToDetectorMm = readBoundedNumber(
    raw.midplaneToDetectorMm,
    "midplaneToDetectorMm",
    LIMITS.midplaneToDetectorMm,
    "Midplane-to-detector distance",
    "mm",
  );
  const yawDeg = readBoundedNumber(raw.yawDeg, "yawDeg", LIMITS.yawDeg, "Yaw angle", "°");
  const pitchDeg = readBoundedNumber(raw.pitchDeg, "pitchDeg", LIMITS.pitchDeg, "Pitch angle", "°");
  const rollDeg = readBoundedNumber(raw.rollDeg, "rollDeg", LIMITS.rollDeg, "Roll angle", "°");
  const detectorMmPerPx = readBoundedNumber(
    raw.detectorMmPerPx,
    "detectorMmPerPx",
    LIMITS.detectorMmPerPx,
    "Detector pixel pitch",
    "mm/px",
  );
  const gamma = readBoundedNumber(raw.gamma, "gamma", LIMITS.gamma, "Display gamma");
  const slabOverlapMm = readBoundedNumber(
    raw.slabOverlapMm,
    "slabOverlapMm",
    LIMITS.slabOverlapMm,
    "Half-skull slab overlap",
    "mm",
  );
  const invertPolarity = readBoolean(raw.invertPolarity, false);
  const levelToFrankfort = readBoolean(raw.levelToFrankfort, false);
  const frankfortLandmarks = raw.frankfortLandmarks
    ? validateFrankfortLandmarks(raw.frankfortLandmarks)
    : parseFrankfortLandmarksJson(raw.frankfortLandmarksJson);

  return {
    view,
    geometry,
    mode,
    sourceToMidplaneMm,
    midplaneToDetectorMm,
    yawDeg,
    pitchDeg,
    rollDeg,
    detectorMmPerPx,
    gamma,
    invertPolarity,
    slabOverlapMm,
    levelToFrankfort,
    frankfortLandmarks,
  };
}
