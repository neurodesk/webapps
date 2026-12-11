// DOM-independent app configuration, landmark catalog, Rood & Shehab 7-sign checklist,
// pinned synthetic CBCT phantom reference landmarks, and parameter parsing for Third Molar Risk.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "third-molar",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const TOOTH_FDI_OPTIONS = Object.freeze([
  Object.freeze({ id: "48", label: "FDI #48 — Mandibular right third molar" }),
  Object.freeze({ id: "38", label: "FDI #38 — Mandibular left third molar" }),
]);

export const TOOTH_FDI_IDS = Object.freeze(TOOTH_FDI_OPTIONS.map((opt) => opt.id));

export const POINT_LANDMARK_DEFS = Object.freeze([
  Object.freeze({
    id: "m2OcclusalMm",
    short: "M2-Occ",
    name: "M2 occlusal plane",
    group: "Second molar (M2)",
    description: "Highest occlusal reference point on the adjacent mandibular second molar crown",
  }),
  Object.freeze({
    id: "m2CejMm",
    short: "M2-CEJ",
    name: "M2 cementoenamel junction (CEJ)",
    group: "Second molar (M2)",
    description: "Cervical cementoenamel junction reference on the second molar",
  }),
  Object.freeze({
    id: "m2ApexMm",
    short: "M2-Apex",
    name: "M2 root apex",
    group: "Second molar (M2)",
    description: "Apical root reference establishing the M2 long axis with M2 occlusal",
  }),
  Object.freeze({
    id: "m2DistalMm",
    short: "M2-Dist",
    name: "M2 distal crown margin",
    group: "Retromolar space",
    description: "Most distal contour of the second molar crown",
  }),
  Object.freeze({
    id: "ramusAnteriorMm",
    short: "Ramus",
    name: "Anterior ramus border",
    group: "Retromolar space",
    description: "Anterior border of the ascending mandibular ramus at crown height",
  }),
  Object.freeze({
    id: "m3CrownCenterMm",
    short: "M3-Ctr",
    name: "M3 crown center",
    group: "Third molar (M3)",
    description: "Center of the third molar occlusal crown table (long axis coronal endpoint)",
  }),
  Object.freeze({
    id: "m3CrownMesialMm",
    short: "M3-Mes",
    name: "M3 mesial crown margin",
    group: "Third molar (M3)",
    description: "Most mesial margin of the third molar crown",
  }),
  Object.freeze({
    id: "m3CrownDistalMm",
    short: "M3-Dist",
    name: "M3 distal crown margin",
    group: "Third molar (M3)",
    description: "Most distal margin of the third molar crown",
  }),
  Object.freeze({
    id: "m3ApexMm",
    short: "M3-Apex",
    name: "M3 root apex",
    group: "Third molar (M3)",
    description: "Apical tip of the third molar root closest to the mandibular canal",
  }),
]);

export const POINT_LANDMARK_IDS = Object.freeze(POINT_LANDMARK_DEFS.map((d) => d.id));
export const CANAL_PICKER_ID = "canalPoint";

export const ROOD_SHEHAB_SIGNS = Object.freeze([
  Object.freeze({
    id: "darkening_of_root",
    label: "Darkening of root",
    category: "Root sign",
  }),
  Object.freeze({
    id: "deflection_of_root",
    label: "Deflection of root",
    category: "Root sign",
  }),
  Object.freeze({
    id: "narrowing_of_root",
    label: "Narrowing of root",
    category: "Root sign",
  }),
  Object.freeze({
    id: "dark_bifid_apex",
    label: "Dark & bifid root apex",
    category: "Root sign",
  }),
  Object.freeze({
    id: "interruption_white_line",
    label: "Interruption of white line of canal",
    category: "Canal sign",
  }),
  Object.freeze({
    id: "diversion_of_canal",
    label: "Diversion of canal",
    category: "Canal sign",
  }),
  Object.freeze({
    id: "narrowing_of_canal",
    label: "Narrowing of canal",
    category: "Canal sign",
  }),
]);

export const ROOD_SHEHAB_IDS = Object.freeze(ROOD_SHEHAB_SIGNS.map((s) => s.id));
const ROOD_SHEHAB_ID_SET = new Set(ROOD_SHEHAB_IDS);

export const SYNTHETIC_EXAMPLE_FILENAME = "synthetic-cbct-third-molar.nii.gz";
export const SYNTHETIC_EXAMPLE_SHA256 =
  "0b4f43593d662f4bb491dce7e06e5f624b769f3719fbda905ec48ba863cf2a86";

// Reference FDI #48 / M2 / ramus / canal 3D landmarks (mm) matching the pinned synthetic phantom.
// Applied ONLY when BOTH filename === SYNTHETIC_EXAMPLE_FILENAME AND sha256 === SYNTHETIC_EXAMPLE_SHA256.
export const SYNTHETIC_EXAMPLE_LANDMARKS = Object.freeze({
  m2OcclusalMm: Object.freeze([0, 10, 11.0]),
  m2CejMm: Object.freeze([0, 10, 5.0]),
  m2ApexMm: Object.freeze([0, 10, -4.5]),
  m2DistalMm: Object.freeze([0, 5.2, 7.0]),
  ramusAnteriorMm: Object.freeze([0, -2.0, 7.0]),
  m3CrownMesialMm: Object.freeze([0, 4.2, 8.6]),
  m3CrownDistalMm: Object.freeze([0, -1.8, 2.6]),
  m3CrownCenterMm: Object.freeze([0.0, 1.2, 5.6]),
  m3ApexMm: Object.freeze([0.0, -6.5, -2.1]),
  canalPointsMm: Object.freeze([
    Object.freeze([-1.4, -14, -5.9]),
    Object.freeze([-1.4, -6.5, -5.525]),
    Object.freeze([-1.4, 2, -5.1]),
    Object.freeze([-1.4, 12, -4.6]),
  ]),
});

export const DEFAULTS = Object.freeze({
  toothFdi: "48",
  canalRadiusMm: 1.5,
  windowWidth: 2200,
  windowCenter: 400,
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

export function isPinnedSyntheticExample(filename, sha256) {
  return (
    String(filename || "") === SYNTHETIC_EXAMPLE_FILENAME &&
    String(sha256 || "").toLowerCase() === SYNTHETIC_EXAMPLE_SHA256
  );
}

export function createEmptyLandmarks() {
  const out = { canalPointsMm: [] };
  for (const id of POINT_LANDMARK_IDS) {
    out[id] = null;
  }
  return out;
}

export function cloneLandmarks(src) {
  const out = createEmptyLandmarks();
  if (!src || typeof src !== "object") return out;
  for (const id of POINT_LANDMARK_IDS) {
    const pt = src[id];
    if (Array.isArray(pt) && pt.length === 3 && pt.every(Number.isFinite)) {
      out[id] = [Number(pt[0]), Number(pt[1]), Number(pt[2])];
    }
  }
  if (Array.isArray(src.canalPointsMm)) {
    out.canalPointsMm = src.canalPointsMm
      .filter((pt) => Array.isArray(pt) && pt.length === 3 && pt.every(Number.isFinite))
      .map((pt) => [Number(pt[0]), Number(pt[1]), Number(pt[2])]);
  }
  return out;
}

/**
 * Reconcile 3D landmarks when `toothFdi` changes or WebMCP supplies overrides.
 * Switching away from FDI #48 clears pinned #48 synthetic example landmarks so a #38
 * assessment never reuses #48's reference coordinates.
 */
export function resolveLandmarksForToothFdi({
  landmarks,
  toothFdi = DEFAULTS.toothFdi,
  fromPinnedPreset = false,
  landmarkOverrides = null,
}) {
  const fdi = String(toothFdi ?? DEFAULTS.toothFdi);
  const clearedPinnedPreset = Boolean(fromPinnedPreset && fdi !== DEFAULTS.toothFdi);
  const next = clearedPinnedPreset ? createEmptyLandmarks() : cloneLandmarks(landmarks);
  let nextFromPinnedPreset = clearedPinnedPreset ? false : Boolean(fromPinnedPreset);

  if (landmarkOverrides) {
    for (const id of POINT_LANDMARK_IDS) {
      if (Object.prototype.hasOwnProperty.call(landmarkOverrides, id)) {
        next[id] = landmarkOverrides[id] ? [...landmarkOverrides[id]] : null;
      }
    }
    if (Object.prototype.hasOwnProperty.call(landmarkOverrides, "canalPointsMm")) {
      next.canalPointsMm = Array.isArray(landmarkOverrides.canalPointsMm)
        ? landmarkOverrides.canalPointsMm.map((pt) => [...pt])
        : [];
    }
    const replacesAll =
      POINT_LANDMARK_IDS.every((id) =>
        Object.prototype.hasOwnProperty.call(landmarkOverrides, id),
      ) && Object.prototype.hasOwnProperty.call(landmarkOverrides, "canalPointsMm");
    if (replacesAll) nextFromPinnedPreset = false;
  }

  return {
    landmarks: next,
    fromPinnedPreset: nextFromPinnedPreset,
    clearedPinnedPreset,
  };
}

/**
 * Merge optional WebMCP parameters onto currently loaded UI form values without
 * overwriting existing UI fields when optional keys are omitted, null, or empty.
 */
export function mergeParameters(currentForm = {}, overrides = {}) {
  const merged = { ...currentForm };
  if (overrides && typeof overrides === "object") {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined || value === null || value === "") continue;
      merged[key] = value;
    }
  }
  return merged;
}

function parsePoint3(raw, field, label) {
  if (raw === null || raw === undefined) return null;
  let coords;
  if (Array.isArray(raw) && raw.length === 3) {
    coords = raw.map(Number);
  } else if (typeof raw === "object") {
    coords = [Number(raw.x), Number(raw.y), Number(raw.z)];
  } else {
    throw new SettingsError(field, `${label} must be [x, y, z] coordinates in mm.`);
  }
  if (!coords.every(Number.isFinite)) {
    throw new SettingsError(field, `${label} coordinates must be finite numbers.`);
  }
  return coords;
}

export function parseLandmarksJson(rawJson) {
  if (rawJson === undefined || rawJson === null || rawJson === "") return null;
  let parsed;
  try {
    parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  } catch {
    throw new SettingsError("activeLandmark", "landmarksJson must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SettingsError(
      "activeLandmark",
      "landmarksJson must be a JSON object of 3D landmark coordinates in mm.",
    );
  }
  const clean = {};
  for (const id of POINT_LANDMARK_IDS) {
    if (Object.prototype.hasOwnProperty.call(parsed, id)) {
      clean[id] = parsePoint3(parsed[id], "activeLandmark", id);
    }
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "canalPointsMm")) {
    if (!Array.isArray(parsed.canalPointsMm)) {
      throw new SettingsError("activeLandmark", "canalPointsMm must be an array of [x, y, z] points.");
    }
    clean.canalPointsMm = parsed.canalPointsMm.map((pt, idx) =>
      parsePoint3(pt, "activeLandmark", `canalPointsMm[${idx}]`),
    );
  }
  return clean;
}

export function parseRoodSignsJson(rawJson) {
  if (rawJson === undefined || rawJson === null || rawJson === "") return null;
  let parsed;
  try {
    parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  } catch {
    throw new SettingsError("roodSection", "roodSignsJson must be a valid JSON array of sign IDs.");
  }
  if (!Array.isArray(parsed)) {
    throw new SettingsError("roodSection", "roodSignsJson must be a JSON array of sign IDs.");
  }
  const clean = [];
  for (const rawId of parsed) {
    const id = String(rawId);
    if (!ROOD_SHEHAB_ID_SET.has(id)) {
      throw new SettingsError(
        "roodSection",
        `Unknown Rood & Shehab sign ID "${id}". Allowed: ${ROOD_SHEHAB_IDS.join(", ")}.`,
      );
    }
    if (!clean.includes(id)) clean.push(id);
  }
  return clean;
}

export function readSettings(raw = {}) {
  const toothFdi = String(raw.toothFdi ?? DEFAULTS.toothFdi);
  if (!TOOTH_FDI_IDS.includes(toothFdi)) {
    throw new SettingsError("toothFdi", `Unsupported mandibular third molar FDI "${toothFdi}". Use 38 or 48.`);
  }

  const canalRadiusRaw =
    raw.canalRadiusMm === "" || raw.canalRadiusMm === undefined || raw.canalRadiusMm === null
      ? DEFAULTS.canalRadiusMm
      : Number(raw.canalRadiusMm);
  if (!Number.isFinite(canalRadiusRaw) || canalRadiusRaw < 0.5 || canalRadiusRaw > 5.0) {
    throw new SettingsError(
      "canalRadiusMm",
      "Mandibular canal radius must be between 0.5 and 5.0 mm.",
    );
  }

  const roodSignOverrides = parseRoodSignsJson(raw.roodSignsJson);
  const roodSignIds = roodSignOverrides !== null
    ? roodSignOverrides
    : Array.isArray(raw.roodSignIds)
      ? raw.roodSignIds.filter((id) => ROOD_SHEHAB_ID_SET.has(id))
      : [];

  const landmarkOverrides = parseLandmarksJson(raw.landmarksJson);

  return {
    toothFdi,
    canalRadiusMm: canalRadiusRaw,
    roodSignIds,
    roodSignOverrides,
    landmarkOverrides,
  };
}
