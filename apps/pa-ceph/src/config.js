// DOM-independent app configuration, parameter validation, and PA landmark
// definitions for PA Ceph. Pure so Node unit tests run without a browser.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "pa-ceph",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const SYNTHETIC_EXAMPLE_FILENAME = "synthetic-pa-ceph.png";
export const SYNTHETIC_EXAMPLE_SHA256 =
  "beac005fb7822c5f5513968dc0cda698e6a6ac3057cbc2b04adaed5f6aeb7691";

export const MSR_MODES = Object.freeze([
  Object.freeze({
    id: "grummons-z-perp",
    label: "Grummons Z-perpendicular (Cg ⊥ ZR–ZL)",
  }),
  Object.freeze({
    id: "cg-ans",
    label: "Midline axis (Cg–ANS)",
  }),
]);
export const MSR_MODE_IDS = Object.freeze(MSR_MODES.map((m) => m.id));

export const CALIBRATION_MODES = Object.freeze([
  Object.freeze({ id: "auto", label: "Auto (DICOM / uncalibrated)" }),
  Object.freeze({ id: "dicom", label: "DICOM pixel spacing" }),
  Object.freeze({ id: "ruler", label: "2-point ruler" }),
  Object.freeze({ id: "manual", label: "Manual scale (px/mm)" }),
  Object.freeze({ id: "none", label: "Uncalibrated (px only)" }),
]);
export const CALIBRATION_MODE_IDS = Object.freeze(CALIBRATION_MODES.map((m) => m.id));

export const LANDMARK_DEFS = Object.freeze([
  Object.freeze({ id: "Cg", name: "Crista Galli", group: "Midline", side: "midline", description: "Superior midpoint of crista galli; superior MSR anchor" }),
  Object.freeze({ id: "ZR", name: "Right Zygomaticofrontal Suture", group: "Orbital / Z-plane", side: "right", description: "Medial aspect of right zygomaticofrontal suture on orbital rim" }),
  Object.freeze({ id: "ZL", name: "Left Zygomaticofrontal Suture", group: "Orbital / Z-plane", side: "left", description: "Medial aspect of left zygomaticofrontal suture on orbital rim" }),
  Object.freeze({ id: "ZA_R", name: "Right Zygomatic Arch", group: "Cranial / Facial", side: "right", description: "Most lateral point on the right zygomatic arch" }),
  Object.freeze({ id: "ZA_L", name: "Left Zygomatic Arch", group: "Cranial / Facial", side: "left", description: "Most lateral point on the left zygomatic arch" }),
  Object.freeze({ id: "CoR", name: "Right Condylion", group: "Condylar", side: "right", description: "Most superior-lateral point on the right mandibular condyle" }),
  Object.freeze({ id: "CoL", name: "Left Condylion", group: "Condylar", side: "left", description: "Most superior-lateral point on the left mandibular condyle" }),
  Object.freeze({ id: "JR", name: "Right Jugal Process", group: "Maxilla", side: "right", description: "Intersection of right maxillary tuberosity and zygomatic buttress" }),
  Object.freeze({ id: "JL", name: "Left Jugal Process", group: "Maxilla", side: "left", description: "Intersection of left maxillary tuberosity and zygomatic buttress" }),
  Object.freeze({ id: "ANS", name: "Anterior Nasal Spine", group: "Midline", side: "midline", description: "Tip of anterior nasal spine (maxillary midline)" }),
  Object.freeze({ id: "UMR", name: "Right Upper First Molar", group: "Dental", side: "right", description: "Most prominent buccal contour of right maxillary first molar" }),
  Object.freeze({ id: "UML", name: "Left Upper First Molar", group: "Dental", side: "left", description: "Most prominent buccal contour of left maxillary first molar" }),
  Object.freeze({ id: "LMR", name: "Right Lower First Molar", group: "Dental", side: "right", description: "Most prominent buccal contour of right mandibular first molar" }),
  Object.freeze({ id: "LML", name: "Left Lower First Molar", group: "Dental", side: "left", description: "Most prominent buccal contour of left mandibular first molar" }),
  Object.freeze({ id: "U1", name: "Upper Incisor Midline", group: "Midline", side: "midline", description: "Contact point between maxillary central incisors" }),
  Object.freeze({ id: "L1", name: "Lower Incisor Midline", group: "Midline", side: "midline", description: "Contact point between mandibular central incisors" }),
  Object.freeze({ id: "AgR", name: "Right Antegonion", group: "Mandible", side: "right", description: "Deepest point of the right antegonial notch on the mandibular border" }),
  Object.freeze({ id: "AgL", name: "Left Antegonion", group: "Mandible", side: "left", description: "Deepest point of the left antegonial notch on the mandibular border" }),
  Object.freeze({ id: "Me", name: "Menton", group: "Midline", side: "midline", description: "Most inferior midline point on the mandibular symphysis" }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARK_DEFS.map((lm) => lm.id));

// Symmetric normalized template [0, 1] for arbitrary user PA radiographs
// (standard radiographic PA convention: viewer left = Patient Right).
const SYMMETRIC_PROPORTIONAL_TEMPLATE = Object.freeze({
  Cg: { x: 0.5, y: 170 / 720 },
  ZR: { x: 124 / 640, y: 180 / 720 },
  ZL: { x: 516 / 640, y: 180 / 720 },
  ZA_R: { x: 84 / 640, y: 264 / 720 },
  ZA_L: { x: 556 / 640, y: 264 / 720 },
  CoR: { x: 132 / 640, y: 312 / 720 },
  CoL: { x: 508 / 640, y: 312 / 720 },
  JR: { x: 192 / 640, y: 362 / 720 },
  JL: { x: 448 / 640, y: 362 / 720 },
  ANS: { x: 0.5, y: 368 / 720 },
  UMR: { x: 204 / 640, y: 434 / 720 },
  UML: { x: 436 / 640, y: 434 / 720 },
  LMR: { x: 212 / 640, y: 446 / 720 },
  LML: { x: 428 / 640, y: 446 / 720 },
  U1: { x: 0.5, y: 454 / 720 },
  L1: { x: 0.5, y: 462 / 720 },
  AgR: { x: 148 / 640, y: 512 / 720 },
  AgL: { x: 492 / 640, y: 512 / 720 },
  Me: { x: 0.5, y: 604 / 720 },
});

export const DEFAULTS = Object.freeze({
  msrMode: "grummons-z-perp",
  viewerLeftIsPatientRight: true,
  calibrationMode: "auto",
  pixelsPerMm: 0,
  knownMm: 50,
  showTriangles: true,
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

// Strict phantom guard: ONLY returns true when BOTH exact filename AND exact
// SHA-256 match the pinned synthetic PA cephalogram phantom.
export function isVerifiedSyntheticPaPhantom(filename, sha256) {
  if (typeof filename !== "string" || typeof sha256 !== "string") return false;
  const base = filename.replace(/^.*[/\\]/, "").toLowerCase();
  return (
    base === SYNTHETIC_EXAMPLE_FILENAME &&
    sha256.toLowerCase() === SYNTHETIC_EXAMPLE_SHA256
  );
}

export function defaultLandmarksForSize(
  width,
  height,
  { viewerLeftIsPatientRight = true } = {},
) {
  const w = Math.max(1, Number(width) || 640);
  const h = Math.max(1, Number(height) || 720);
  const out = {};
  for (const id of LANDMARK_IDS) {
    const t = SYMMETRIC_PROPORTIONAL_TEMPLATE[id];
    const nx = viewerLeftIsPatientRight ? t.x : 1 - t.x;
    out[id] = {
      x: Math.max(0, Math.min(w - 1, Math.round(nx * w * 10) / 10)),
      y: Math.max(0, Math.min(h - 1, Math.round(t.y * h * 10) / 10)),
    };
  }
  return out;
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

export function parseLandmarkOverrides(rawJson) {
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
      "landmarksJson must be an object keyed by PA landmark ID.",
    );
  }
  const clean = {};
  for (const [id, pt] of Object.entries(parsed)) {
    if (!LANDMARK_IDS.includes(id)) continue;
    clean[id] = parsePoint(pt, "activeLandmark");
  }
  return clean;
}

function parseBool(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  if (raw === "true" || raw === 1 || raw === "1") return true;
  if (raw === "false" || raw === 0 || raw === "0") return false;
  return Boolean(raw);
}

export function readSettings(raw = {}) {
  const msrMode = String(raw.msrMode ?? DEFAULTS.msrMode);
  if (!MSR_MODE_IDS.includes(msrMode)) {
    throw new SettingsError("msrMode", `Unsupported MSR mode "${msrMode}".`);
  }

  const viewerLeftIsPatientRight = parseBool(
    raw.viewerLeftIsPatientRight,
    DEFAULTS.viewerLeftIsPatientRight,
  );

  const calibrationMode = String(raw.calibrationMode ?? DEFAULTS.calibrationMode);
  if (!CALIBRATION_MODE_IDS.includes(calibrationMode)) {
    throw new SettingsError(
      "calibrationMode",
      `Unsupported calibration mode "${calibrationMode}".`,
    );
  }

  const pixelsPerMmRaw =
    raw.pixelsPerMm === "" || raw.pixelsPerMm === undefined || raw.pixelsPerMm === null
      ? 0
      : Number(raw.pixelsPerMm);
  if (!Number.isFinite(pixelsPerMmRaw) || pixelsPerMmRaw < 0 || pixelsPerMmRaw > 1000) {
    throw new SettingsError(
      "pixelsPerMm",
      "Scale (px/mm) must be a number between 0 and 1000.",
    );
  }

  const knownMmRaw =
    raw.knownMm === "" || raw.knownMm === undefined || raw.knownMm === null
      ? 0
      : Number(raw.knownMm);
  if (!Number.isFinite(knownMmRaw) || knownMmRaw < 0 || knownMmRaw > 500) {
    throw new SettingsError(
      "knownMm",
      "Known ruler length (mm) must be between 0 and 500.",
    );
  }

  const rulerP1 = parsePoint(raw.rulerP1, "knownMm");
  const rulerP2 = parsePoint(raw.rulerP2, "knownMm");
  if ((rulerP1 && !rulerP2) || (!rulerP1 && rulerP2)) {
    throw new SettingsError(
      "knownMm",
      "Both ruler endpoints (R1 and R2) are required for ruler calibration.",
    );
  }
  if (calibrationMode === "ruler") {
    if (!rulerP1 || !rulerP2) {
      throw new SettingsError(
        "knownMm",
        "Place both 2-point ruler endpoints (R1 and R2) on the radiograph.",
      );
    }
    if (knownMmRaw <= 0) {
      throw new SettingsError(
        "knownMm",
        "Enter a positive known ruler length (mm) when using 2-point ruler calibration.",
      );
    }
  }
  if (calibrationMode === "manual" && pixelsPerMmRaw <= 0) {
    throw new SettingsError(
      "pixelsPerMm",
      "Enter a positive manual scale (px/mm) or switch calibration mode to Auto or Uncalibrated.",
    );
  }

  const showTriangles = parseBool(raw.showTriangles, DEFAULTS.showTriangles);
  const landmarkOverrides = parseLandmarkOverrides(raw.landmarksJson);

  return {
    msrMode,
    viewerLeftIsPatientRight,
    calibrationMode,
    pixelsPerMm: pixelsPerMmRaw,
    knownMm: knownMmRaw,
    rulerP1,
    rulerP2,
    showTriangles,
    landmarkOverrides,
  };
}
