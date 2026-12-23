// DOM-independent app configuration, parameter validation, strict phantom guard,
// and C2–C4 landmark templates for CVM Staging.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "cvm-staging",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const PINNED_EXAMPLE = Object.freeze({
  id: "synthetic-cvm-ceph",
  filename: "synthetic-cvm-ceph.png",
  sha256: "daf1597be6c88dc9cd0da5a3bbccbf00b9c7331b67a7e35513b227d0e26003b5",
  bytes: 236341,
  pixelsPerMm: 5.0,
  knownMm: 20,
});

/**
 * Strict phantom guard: ONLY returns true when BOTH exact filename (case-insensitive)
 * AND exact SHA-256 digest match the pinned synthetic CVM cephalogram phantom.
 */
export function matchesPinnedExample(filename, digest) {
  if (!filename || !digest) return false;
  return (
    String(filename).trim().toLowerCase() === PINNED_EXAMPLE.filename &&
    String(digest).trim().toLowerCase() === PINNED_EXAMPLE.sha256
  );
}

export const LANDMARK_DEFS = Object.freeze([
  Object.freeze({
    id: "C2p",
    name: "C2 Posterior-Inferior",
    vertebra: "C2",
    description: "Most posterior-inferior corner of the C2 vertebral body",
  }),
  Object.freeze({
    id: "C2m",
    name: "C2 Inferior Midpoint",
    vertebra: "C2",
    description: "Deepest point along the inferior border concavity of C2",
  }),
  Object.freeze({
    id: "C2a",
    name: "C2 Anterior-Inferior",
    vertebra: "C2",
    description: "Most anterior-inferior corner of the C2 vertebral body",
  }),
  Object.freeze({
    id: "C3up",
    name: "C3 Posterior-Superior",
    vertebra: "C3",
    description: "Most posterior-superior corner of the C3 vertebral body",
  }),
  Object.freeze({
    id: "C3ua",
    name: "C3 Anterior-Superior",
    vertebra: "C3",
    description: "Most anterior-superior corner of the C3 vertebral body",
  }),
  Object.freeze({
    id: "C3lp",
    name: "C3 Posterior-Inferior",
    vertebra: "C3",
    description: "Most posterior-inferior corner of the C3 vertebral body",
  }),
  Object.freeze({
    id: "C3m",
    name: "C3 Inferior Midpoint",
    vertebra: "C3",
    description: "Deepest point along the inferior border concavity of C3",
  }),
  Object.freeze({
    id: "C3la",
    name: "C3 Anterior-Inferior",
    vertebra: "C3",
    description: "Most anterior-inferior corner of the C3 vertebral body",
  }),
  Object.freeze({
    id: "C4up",
    name: "C4 Posterior-Superior",
    vertebra: "C4",
    description: "Most posterior-superior corner of the C4 vertebral body",
  }),
  Object.freeze({
    id: "C4ua",
    name: "C4 Anterior-Superior",
    vertebra: "C4",
    description: "Most anterior-superior corner of the C4 vertebral body",
  }),
  Object.freeze({
    id: "C4lp",
    name: "C4 Posterior-Inferior",
    vertebra: "C4",
    description: "Most posterior-inferior corner of the C4 vertebral body",
  }),
  Object.freeze({
    id: "C4m",
    name: "C4 Inferior Midpoint",
    vertebra: "C4",
    description: "Deepest point along the inferior border concavity of C4",
  }),
  Object.freeze({
    id: "C4la",
    name: "C4 Anterior-Inferior",
    vertebra: "C4",
    description: "Most anterior-inferior corner of the C4 vertebral body",
  }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARK_DEFS.map((lm) => lm.id));

export const PATIENT_SEX_OPTIONS = Object.freeze([
  Object.freeze({ id: "unspecified", label: "Unspecified" }),
  Object.freeze({ id: "female", label: "Female (Mito 2002 cohort)" }),
  Object.freeze({ id: "male", label: "Male (not calibrated for Mito 2002)" }),
]);

export const PATIENT_SEX_IDS = Object.freeze(PATIENT_SEX_OPTIONS.map((o) => o.id));

export const CLINICIAN_STAGE_OPTIONS = Object.freeze([
  Object.freeze({ id: "auto", label: "Auto (use rule-based stage)" }),
  Object.freeze({ id: "CS1", label: "CS1 (Clinician confirmed)" }),
  Object.freeze({ id: "CS2", label: "CS2 (Clinician confirmed)" }),
  Object.freeze({ id: "CS3", label: "CS3 (Clinician confirmed)" }),
  Object.freeze({ id: "CS4", label: "CS4 (Clinician confirmed)" }),
  Object.freeze({ id: "CS5", label: "CS5 (Clinician confirmed)" }),
  Object.freeze({ id: "CS6", label: "CS6 (Clinician confirmed)" }),
]);

export const CLINICIAN_STAGE_IDS = Object.freeze(CLINICIAN_STAGE_OPTIONS.map((o) => o.id));

// Calibrated anatomical starter coordinates on the shipped Aariz CS5 clinical
// lateral cephalogram (1972×2201 px, 10 px/mm) placing C2–C4 accurately on the
// cervical vertebral bodies in the lower-left spine.
export const CLINICAL_AARIZ_LANDMARKS = Object.freeze({
  C2p: Object.freeze({ x: 385, y: 1662 }),
  C2m: Object.freeze({ x: 448, y: 1626 }),
  C2a: Object.freeze({ x: 526, y: 1685 }),
  C3up: Object.freeze({ x: 382, y: 1712 }),
  C3ua: Object.freeze({ x: 520, y: 1736 }),
  C3lp: Object.freeze({ x: 378, y: 1846 }),
  C3m: Object.freeze({ x: 446, y: 1826 }),
  C3la: Object.freeze({ x: 524, y: 1864 }),
  C4up: Object.freeze({ x: 375, y: 1892 }),
  C4ua: Object.freeze({ x: 518, y: 1916 }),
  C4lp: Object.freeze({ x: 378, y: 2036 }),
  C4m: Object.freeze({ x: 448, y: 2024 }),
  C4la: Object.freeze({ x: 530, y: 2056 }),
});

// Proportional template coordinates normalized to [0, 1] for initializing arbitrary
// lateral cephalograms so all 13 C2–C4 landmarks sit neatly inside image bounds.
const PROPORTIONAL_TEMPLATE = Object.freeze({
  C2p: { x: 0.30, y: 0.32 },
  C2m: { x: 0.39, y: 0.30 },
  C2a: { x: 0.49, y: 0.32 },
  C3up: { x: 0.29, y: 0.43 },
  C3ua: { x: 0.48, y: 0.45 },
  C3lp: { x: 0.29, y: 0.57 },
  C3m: { x: 0.385, y: 0.555 },
  C3la: { x: 0.48, y: 0.57 },
  C4up: { x: 0.29, y: 0.65 },
  C4ua: { x: 0.48, y: 0.67 },
  C4lp: { x: 0.29, y: 0.79 },
  C4m: { x: 0.385, y: 0.788 },
  C4la: { x: 0.48, y: 0.79 },
});

export const DEFAULTS = Object.freeze({
  patientSex: "unspecified",
  clinicianStage: "auto",
  concavityThresholdMm: 1.0,
  concavityThresholdPct: 8.0,
  pixelsPerMm: 0,
  knownMm: 20,
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

function parsePoint(raw, field) {
  if (raw === null || raw === undefined) return null;
  let x;
  let y;
  if (Array.isArray(raw) && raw.length === 2) {
    [x, y] = raw.map(Number);
  } else if (typeof raw === "object" && raw !== null) {
    x = Number(raw.x);
    y = Number(raw.y);
  } else {
    throw new SettingsError(field, `${field} must be [x, y] or {x, y} coordinates.`);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new SettingsError(field, `${field} coordinates must be finite numbers.`);
  }
  return { x, y };
}

export function defaultLandmarksForSize(width, height) {
  const w = Math.max(1, Number(width) || 512);
  const h = Math.max(1, Number(height) || 512);
  const out = {};
  for (const id of LANDMARK_IDS) {
    const t = PROPORTIONAL_TEMPLATE[id];
    out[id] = {
      x: Math.max(0, Math.min(w - 1, Math.round(t.x * w * 10) / 10)),
      y: Math.max(0, Math.min(h - 1, Math.round(t.y * h * 10) / 10)),
    };
  }
  return out;
}

export function parseLandmarkOverrides(rawJson) {
  if (rawJson === undefined || rawJson === null || rawJson === "") return null;
  let parsed;
  try {
    parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  } catch {
    throw new SettingsError("activeLandmark", "landmarksJson must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SettingsError("activeLandmark", "landmarksJson must be an object keyed by landmark ID.");
  }
  const clean = {};
  for (const [id, pt] of Object.entries(parsed)) {
    if (!LANDMARK_IDS.includes(id)) continue;
    clean[id] = parsePoint(pt, "activeLandmark");
  }
  return clean;
}

export function readSettings(raw = {}) {
  const patientSex = String(raw.patientSex ?? DEFAULTS.patientSex);
  if (!PATIENT_SEX_IDS.includes(patientSex)) {
    throw new SettingsError("patientSex", `Unsupported patient sex "${patientSex}".`);
  }

  const clinicianStage = String(raw.clinicianStage ?? DEFAULTS.clinicianStage);
  if (!CLINICIAN_STAGE_IDS.includes(clinicianStage)) {
    throw new SettingsError("clinicianStage", `Unsupported clinician stage "${clinicianStage}".`);
  }

  const concavityThresholdMmRaw =
    raw.concavityThresholdMm === "" || raw.concavityThresholdMm === undefined || raw.concavityThresholdMm === null
      ? DEFAULTS.concavityThresholdMm
      : Number(raw.concavityThresholdMm);
  if (
    !Number.isFinite(concavityThresholdMmRaw) ||
    concavityThresholdMmRaw < 0.1 ||
    concavityThresholdMmRaw > 5
  ) {
    throw new SettingsError(
      "concavityThresholdMm",
      "Concavity threshold (mm) must be a number between 0.1 and 5.",
    );
  }

  const concavityThresholdPctRaw =
    raw.concavityThresholdPct === "" || raw.concavityThresholdPct === undefined || raw.concavityThresholdPct === null
      ? DEFAULTS.concavityThresholdPct
      : Number(raw.concavityThresholdPct);
  if (
    !Number.isFinite(concavityThresholdPctRaw) ||
    concavityThresholdPctRaw < 1 ||
    concavityThresholdPctRaw > 30
  ) {
    throw new SettingsError(
      "concavityThresholdPct",
      "Uncalibrated concavity threshold (%) must be a number between 1 and 30.",
    );
  }

  const pixelsPerMmRaw =
    raw.pixelsPerMm === "" || raw.pixelsPerMm === undefined || raw.pixelsPerMm === null
      ? 0
      : Number(raw.pixelsPerMm);
  if (!Number.isFinite(pixelsPerMmRaw) || pixelsPerMmRaw < 0 || pixelsPerMmRaw > 1000) {
    throw new SettingsError("pixelsPerMm", "Scale (px/mm) must be a number between 0 and 1000.");
  }

  const knownMmRaw =
    raw.knownMm === "" || raw.knownMm === undefined || raw.knownMm === null
      ? 0
      : Number(raw.knownMm);
  if (!Number.isFinite(knownMmRaw) || knownMmRaw < 0 || knownMmRaw > 500) {
    throw new SettingsError("knownMm", "Known ruler length (mm) must be between 0 and 500.");
  }

  const rulerP1 = parsePoint(raw.rulerP1, "knownMm");
  const rulerP2 = parsePoint(raw.rulerP2, "knownMm");
  if ((rulerP1 && !rulerP2) || (!rulerP1 && rulerP2)) {
    throw new SettingsError("knownMm", "Both ruler endpoints (R1 and R2) are required for ruler calibration.");
  }
  if (rulerP1 && rulerP2 && knownMmRaw <= 0) {
    throw new SettingsError("knownMm", "Enter a positive known ruler length (mm) when using the 2-point ruler.");
  }

  const landmarkOverrides = parseLandmarkOverrides(raw.landmarksJson);

  return {
    patientSex,
    clinicianStage,
    concavityThresholdMm: concavityThresholdMmRaw,
    concavityThresholdPct: concavityThresholdPctRaw,
    pixelsPerMm: pixelsPerMmRaw,
    knownMm: knownMmRaw,
    rulerP1,
    rulerP2,
    landmarkOverrides,
  };
}
