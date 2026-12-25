// DOM-independent configuration and parameter validation for Canal Curvature.
import {
  SUPPORTED_NOTATIONS,
  formatTooth,
  parseTooth,
} from "@neurodesk/dental-core/notation";
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "canal-curvature",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const DEFAULTS = Object.freeze({
  knownFileLengthMm: 21.0,
  pixelsPerMm: 0,
  notation: "fdi",
  toothId: "",
});

export const LANDMARK_DEFS = Object.freeze([
  Object.freeze({
    id: "orifice",
    shortLabel: "A",
    label: "A · Canal orifice",
    role: "canal",
    required: true,
    color: "#22c55e",
  }),
  Object.freeze({
    id: "curveStart",
    shortLabel: "B",
    label: "B · Curve start",
    role: "canal",
    required: true,
    color: "#38bdf8",
  }),
  Object.freeze({
    id: "midCurve",
    shortLabel: "M",
    label: "M · Mid-curve",
    role: "canal",
    required: true,
    color: "#f59e0b",
  }),
  Object.freeze({
    id: "apex",
    shortLabel: "C",
    label: "C · Root apex",
    role: "canal",
    required: true,
    color: "#ef4444",
  }),
  Object.freeze({
    id: "fileStart",
    shortLabel: "F1",
    label: "F1 · File tip (calibration)",
    role: "calibration",
    required: false,
    color: "#a855f7",
  }),
  Object.freeze({
    id: "fileEnd",
    shortLabel: "F2",
    label: "F2 · File stop (calibration)",
    role: "calibration",
    required: false,
    color: "#a855f7",
  }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARK_DEFS.map((d) => d.id));

// Schneider (1971) originally defined non-contiguous severity bands:
// ≤ 5° (straight), 10–20° (moderate), and 25–70° (severe).
// As a documented continuous extension, this app interpolates the 5–10° and
// 20–25° gaps into ≤ 5° (straight), 5–20° (moderate), and > 20° (severe).
export const SCHNEIDER_BAND_EXTENSION_NOTE =
  "Schneider (1971) originally defined non-contiguous bands (≤ 5° straight, 10–20° moderate, 25–70° severe); this app interpolates the 5–10° and 20–25° gaps continuously (≤ 5° straight, 5–20° moderate, > 20° severe) as a documented extension.";

export const SCHNEIDER_BANDS = Object.freeze([
  Object.freeze({
    id: "straight",
    maxDeg: 5,
    originalBand: "≤ 5°",
    label: "Straight (≤ 5°, Schneider 1971)",
  }),
  Object.freeze({
    id: "moderate",
    maxDeg: 20,
    originalBand: "10–20°",
    label: "Moderate (5–20°, continuous extension of Schneider 1971)",
  }),
  Object.freeze({
    id: "severe",
    maxDeg: Infinity,
    originalBand: "25–70°",
    label: "Severe (> 20°, continuous extension of Schneider 1971)",
  }),
]);

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

export function parsePointInput(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    if (value.length !== 2) {
      throw new SettingsError(fieldName, `${fieldName} must be an [x, y] coordinate pair.`);
    }
    const x = Number(value[0]);
    const y = Number(value[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new SettingsError(fieldName, `${fieldName} coordinates must be finite numbers.`);
    }
    return { x, y };
  }
  if (typeof value === "object") {
    const x = Number(value.x);
    const y = Number(value.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new SettingsError(fieldName, `${fieldName} coordinates must be finite numbers.`);
    }
    return { x, y };
  }
  throw new SettingsError(fieldName, `${fieldName} must be an [x, y] coordinate pair.`);
}

export function readSettings(raw = {}) {
  const knownFileRaw = raw.knownFileLengthMm ?? DEFAULTS.knownFileLengthMm;
  const knownFileLengthMm = Number(knownFileRaw);
  if (!Number.isFinite(knownFileLengthMm) || knownFileLengthMm < 5 || knownFileLengthMm > 40) {
    throw new SettingsError(
      "knownFileLengthMm",
      "Reference file length must be between 5 and 40 mm.",
    );
  }

  const pxRaw = raw.pixelsPerMm === "" || raw.pixelsPerMm === undefined || raw.pixelsPerMm === null
    ? DEFAULTS.pixelsPerMm
    : Number(raw.pixelsPerMm);
  if (!Number.isFinite(pxRaw) || pxRaw < 0 || pxRaw > 1000) {
    throw new SettingsError(
      "pixelsPerMm",
      "Manual scale must be between 0 and 1000 px/mm (0 disables manual override).",
    );
  }

  const notation = String(raw.notation ?? DEFAULTS.notation).trim().toLowerCase();
  if (!SUPPORTED_NOTATIONS.includes(notation)) {
    throw new SettingsError(
      "notation",
      `Unsupported tooth notation "${notation}". Expected one of: ${SUPPORTED_NOTATIONS.join(", ")}.`,
    );
  }

  const toothRaw = String(raw.toothId ?? DEFAULTS.toothId).trim();
  let toothFdi = null;
  let toothDisplay = "";
  if (toothRaw) {
    try {
      toothFdi = parseTooth(toothRaw, notation);
      toothDisplay = formatTooth(toothFdi, notation);
    } catch (error) {
      throw new SettingsError("toothId", error.message);
    }
  }

  const landmarkOverrides = {};
  for (const id of LANDMARK_IDS) {
    if (raw[id] !== undefined && raw[id] !== null) {
      landmarkOverrides[id] = parsePointInput(raw[id], id);
    }
  }

  return Object.freeze({
    knownFileLengthMm,
    pixelsPerMm: pxRaw,
    notation,
    toothId: toothDisplay,
    toothFdi,
    landmarkOverrides,
  });
}

// Calibrated maxillary anterior starter landmarks for the shipped periapical-101.png
// radiograph (1145×1400 px, maxillary central incisor FDI 21; orifice lower, apex up).
export const CLINICAL_PERIAPICAL_101 = Object.freeze({
  filename: "periapical-101.png",
  sha256: "59c34c9635f7053306b1c252be4012bc48d7f64143e6825363284f487af11406",
  landmarks: Object.freeze({
    orifice: Object.freeze({ x: 572, y: 875 }),
    curveStart: Object.freeze({ x: 584, y: 680 }),
    midCurve: Object.freeze({ x: 590, y: 518 }),
    apex: Object.freeze({ x: 596, y: 356 }),
    fileStart: null,
    fileEnd: null,
  }),
});

export function isVerifiedPeriapical101(filename, sha256) {
  if (!filename || !sha256) return false;
  return (
    String(filename).trim().toLowerCase() === CLINICAL_PERIAPICAL_101.filename &&
    String(sha256).trim().toLowerCase() === CLINICAL_PERIAPICAL_101.sha256
  );
}

export function settingsForLoadedImage({
  currentNotation = DEFAULTS.notation,
  exampleParameters = null,
  presetKnownFileLengthMm = null,
} = {}) {
  const base = exampleParameters
    ? readSettings({ ...DEFAULTS, ...exampleParameters })
    : readSettings({
        ...DEFAULTS,
        notation: SUPPORTED_NOTATIONS.includes(currentNotation) ? currentNotation : DEFAULTS.notation,
      });
  if (presetKnownFileLengthMm !== null && presetKnownFileLengthMm !== undefined) {
    return readSettings({
      ...base,
      knownFileLengthMm: presetKnownFileLengthMm,
      pixelsPerMm: 0,
    });
  }
  return base;
}

export function defaultLandmarksForImage(width, height) {
  const w = Math.max(16, Number(width) || 512);
  const h = Math.max(16, Number(height) || 512);
  return {
    orifice: { x: Math.round(w * 0.44), y: Math.round(h * 0.27) },
    curveStart: { x: Math.round(w * 0.44), y: Math.round(h * 0.51) },
    midCurve: { x: Math.round(w * 0.48), y: Math.round(h * 0.62) },
    apex: { x: Math.round(w * 0.56), y: Math.round(h * 0.72) },
    fileStart: null,
    fileEnd: null,
  };
}
