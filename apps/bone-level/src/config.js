// DOM-independent app config and parameter validation for Bone Level.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { SUPPORTED_NOTATIONS, isValidFdi } from "@neurodesk/dental-core/notation";

export const APP = Object.freeze({
  id: "bone-level",
  title: automation.title,
  version: packageJson.version,
});

export const DEFAULTS = Object.freeze({
  toothFdi: 46,
  notation: "fdi",
  pixelsPerMm: 0,
  physiologicAllowanceMm: 0,
  patientAgeYears: 0,
  landmarksJson: "",
});

export const MIN_ROOT_LENGTH_PX = 5;

export const LANDMARK_SPECS = Object.freeze([
  Object.freeze({ id: "M_CEJ", label: "Mesial CEJ", shortLabel: "M-CEJ", surface: "mesial", role: "cej", required: true }),
  Object.freeze({ id: "M_CREST", label: "Mesial crest", shortLabel: "M-Crest", surface: "mesial", role: "crest", required: true }),
  Object.freeze({ id: "M_APEX", label: "Mesial apex", shortLabel: "M-Apex", surface: "mesial", role: "apex", required: true }),
  Object.freeze({ id: "D_CEJ", label: "Distal CEJ", shortLabel: "D-CEJ", surface: "distal", role: "cej", required: true }),
  Object.freeze({ id: "D_CREST", label: "Distal crest", shortLabel: "D-Crest", surface: "distal", role: "crest", required: true }),
  Object.freeze({ id: "D_APEX", label: "Distal apex", shortLabel: "D-Apex", surface: "distal", role: "apex", required: true }),
  Object.freeze({ id: "M_DEFECT", label: "Mesial defect base (optional)", shortLabel: "M-Def", surface: "mesial", role: "defect", required: false }),
  Object.freeze({ id: "D_DEFECT", label: "Distal defect base (optional)", shortLabel: "D-Def", surface: "distal", role: "defect", required: false }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARK_SPECS.map((spec) => spec.id));
const LANDMARK_ID_SET = new Set(LANDMARK_IDS);

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

function parseFiniteNumber(value, field, label, { min, max, defaultValue = 0 } = {}) {
  if (value === "" || value === null || value === undefined) return defaultValue;
  const num = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(num)) {
    throw new SettingsError(field, `${label} must be a finite number.`);
  }
  if (min !== undefined && num < min) {
    throw new SettingsError(field, `${label} must be at least ${min}.`);
  }
  if (max !== undefined && num > max) {
    throw new SettingsError(field, `${label} must be at most ${max}.`);
  }
  return num;
}

export function parseLandmarksJson(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw new SettingsError("activeLandmark", "Landmarks JSON is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SettingsError("activeLandmark", "Landmarks JSON must be an object mapping landmark IDs to { x, y } points.");
  }
  const out = {};
  for (const [id, pt] of Object.entries(parsed)) {
    if (!LANDMARK_ID_SET.has(id)) continue;
    if (pt === null) {
      out[id] = null;
      continue;
    }
    if (!pt || typeof pt !== "object" || !Number.isFinite(Number(pt.x)) || !Number.isFinite(Number(pt.y))) {
      throw new SettingsError("activeLandmark", `Landmark ${id} must have finite numeric x and y coordinates.`);
    }
    out[id] = { x: Number(pt.x), y: Number(pt.y) };
  }
  return out;
}

export function readSettings(raw = {}) {
  const toothFdi = parseFiniteNumber(raw.toothFdi, "toothFdi", "Tooth FDI number", {
    min: 11,
    max: 85,
    defaultValue: DEFAULTS.toothFdi,
  });
  if (!Number.isInteger(toothFdi) || !isValidFdi(toothFdi)) {
    throw new SettingsError("toothFdi", `Tooth ${raw.toothFdi} is not a valid ISO 3950 FDI tooth number.`);
  }

  const notation = String(raw.notation ?? DEFAULTS.notation).trim().toLowerCase();
  if (!SUPPORTED_NOTATIONS.includes(notation)) {
    throw new SettingsError("notation", `Notation must be one of: ${SUPPORTED_NOTATIONS.join(", ")}.`);
  }

  const pixelsPerMm = parseFiniteNumber(raw.pixelsPerMm, "pixelsPerMm", "Scale (px/mm)", {
    min: 0,
    max: 1000,
    defaultValue: DEFAULTS.pixelsPerMm,
  });

  const physiologicAllowanceMm = parseFiniteNumber(
    raw.physiologicAllowanceMm,
    "physiologicAllowanceMm",
    "Physiologic CEJ–crest allowance (mm)",
    {
      min: 0,
      max: 4,
      defaultValue: DEFAULTS.physiologicAllowanceMm,
    },
  );

  const patientAgeYears = parseFiniteNumber(raw.patientAgeYears, "patientAgeYears", "Patient age (years)", {
    min: 0,
    max: 120,
    defaultValue: DEFAULTS.patientAgeYears,
  });

  const landmarksOverride = parseLandmarksJson(raw.landmarksJson);

  return {
    toothFdi,
    notation,
    pixelsPerMm,
    physiologicAllowanceMm,
    patientAgeYears,
    landmarksJson: typeof raw.landmarksJson === "string" ? raw.landmarksJson : "",
    landmarksOverride,
  };
}

// Calibrated maxillary anterior starter landmarks for the shipped periapical-101.png
// radiograph (1145×1400 px, maxillary central incisor FDI 21; crowns at bottom, roots up).
export const CLINICAL_PERIAPICAL_101 = Object.freeze({
  filename: "periapical-101.png",
  sha256: "59c34c9635f7053306b1c252be4012bc48d7f64143e6825363284f487af11406",
  toothFdi: 21,
  landmarks: Object.freeze({
    M_CEJ: Object.freeze({ x: 472, y: 885 }),
    M_CREST: Object.freeze({ x: 455, y: 818 }),
    M_APEX: Object.freeze({ x: 575, y: 350 }),
    D_CEJ: Object.freeze({ x: 680, y: 885 }),
    D_CREST: Object.freeze({ x: 690, y: 822 }),
    D_APEX: Object.freeze({ x: 605, y: 350 }),
  }),
});

export function isVerifiedPeriapical101(filename, sha256) {
  if (!filename || !sha256) return false;
  return (
    String(filename).trim().toLowerCase() === CLINICAL_PERIAPICAL_101.filename &&
    String(sha256).trim().toLowerCase() === CLINICAL_PERIAPICAL_101.sha256
  );
}

export function buildDefaultLandmarks(width, height) {
  return {
    M_CEJ: { x: Math.round(width * 0.36), y: Math.round(height * 0.41) },
    M_CREST: { x: Math.round(width * 0.36), y: Math.round(height * 0.49) },
    M_APEX: { x: Math.round(width * 0.36), y: Math.round(height * 0.69) },
    D_CEJ: { x: Math.round(width * 0.56), y: Math.round(height * 0.41) },
    D_CREST: { x: Math.round(width * 0.56), y: Math.round(height * 0.52) },
    D_APEX: { x: Math.round(width * 0.56), y: Math.round(height * 0.69) },
  };
}
