// DOM-independent configuration, landmark definitions, Klemetti MCI classes,
// and parameter validation for Mandible Indices.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "mandible-indices",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const LATERALITY = Object.freeze({
  R: Object.freeze({
    code: "R",
    label: "Patient Right (Image Left)",
    shortLabel: "Right (Img L)",
  }),
  L: Object.freeze({
    code: "L",
    label: "Patient Left (Image Right)",
    shortLabel: "Left (Img R)",
  }),
});

export const LANDMARKS = Object.freeze([
  Object.freeze({
    id: "R_CO",
    side: "R",
    shortLabel: "R-Co",
    name: "Right condyle superior pole",
    description: "Superior-most pole of the Patient Right (Image Left) mandibular condyle.",
    defaultFrac: Object.freeze({ x: 0.146, y: 0.203 }),
  }),
  Object.freeze({
    id: "R_GO",
    side: "R",
    shortLabel: "R-Go",
    name: "Right gonion",
    description: "Inferior-posterior mandibular angle (gonion) on Patient Right (Image Left).",
    defaultFrac: Object.freeze({ x: 0.172, y: 0.635 }),
  }),
  Object.freeze({
    id: "R_MF",
    side: "R",
    shortLabel: "R-MF",
    name: "Right mental foramen inferior border",
    description: "Inferior border of the Patient Right (Image Left) mental foramen.",
    defaultFrac: Object.freeze({ x: 0.333, y: 0.714 }),
  }),
  Object.freeze({
    id: "R_MC_IN",
    side: "R",
    shortLabel: "R-MCin",
    name: "Right inner mandibular cortex",
    description: "Endosteal (superior/inner) border of the inferior cortex below R_MF.",
    defaultFrac: Object.freeze({ x: 0.333, y: 0.818 }),
  }),
  Object.freeze({
    id: "R_MC_OUT",
    side: "R",
    shortLabel: "R-MCout",
    name: "Right outer mandibular cortex",
    description: "Periosteal (inferior/outer) border of the inferior cortex below R_MF.",
    defaultFrac: Object.freeze({ x: 0.333, y: 0.849 }),
  }),
  Object.freeze({
    id: "L_CO",
    side: "L",
    shortLabel: "L-Co",
    name: "Left condyle superior pole",
    description: "Superior-most pole of the Patient Left (Image Right) mandibular condyle.",
    defaultFrac: Object.freeze({ x: 0.854, y: 0.172 }),
  }),
  Object.freeze({
    id: "L_GO",
    side: "L",
    shortLabel: "L-Go",
    name: "Left gonion",
    description: "Inferior-posterior mandibular angle (gonion) on Patient Left (Image Right).",
    defaultFrac: Object.freeze({ x: 0.828, y: 0.635 }),
  }),
  Object.freeze({
    id: "L_MF",
    side: "L",
    shortLabel: "L-MF",
    name: "Left mental foramen inferior border",
    description: "Inferior border of the Patient Left (Image Right) mental foramen.",
    defaultFrac: Object.freeze({ x: 0.667, y: 0.714 }),
  }),
  Object.freeze({
    id: "L_MC_IN",
    side: "L",
    shortLabel: "L-MCin",
    name: "Left inner mandibular cortex",
    description: "Endosteal (superior/inner) border of the inferior cortex below L_MF.",
    defaultFrac: Object.freeze({ x: 0.667, y: 0.826 }),
  }),
  Object.freeze({
    id: "L_MC_OUT",
    side: "L",
    shortLabel: "L-MCout",
    name: "Left outer mandibular cortex",
    description: "Periosteal (inferior/outer) border of the inferior cortex below L_MF.",
    defaultFrac: Object.freeze({ x: 0.667, y: 0.849 }),
  }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARKS.map((lm) => lm.id));
export const LANDMARK_BY_ID = Object.freeze(
  Object.fromEntries(LANDMARKS.map((lm) => [lm.id, lm])),
);

export const MCI_CLASSES = Object.freeze({
  unscored: Object.freeze({
    id: "unscored",
    label: "Unscored",
    description: "Klemetti Mandibular Cortical Index not assigned.",
  }),
  C1: Object.freeze({
    id: "C1",
    label: "C1 — Normal even endosteal margin",
    description: "Endosteal margin of the cortex is even and sharp on both sides.",
  }),
  C2: Object.freeze({
    id: "C2",
    label: "C2 — Semilunar defects / lacunar resorption",
    description: "Endosteal margin shows semilunar defects (lacunar resorption) or endosteal cortical residues (1–3 layers).",
  }),
  C3: Object.freeze({
    id: "C3",
    label: "C3 — Heavy cortical residues / porous cortex",
    description: "Cortical layer forms heavy endosteal cortical residues and is clearly porous.",
  }),
});

export const MCI_CLASS_IDS = Object.freeze(Object.keys(MCI_CLASSES));

export const DEFAULTS = Object.freeze({
  autoRefineCortex: false,
  pixelsPerMm: 0,
  mciRight: "unscored",
  mciLeft: "unscored",
  landmarksJson: "",
});

export const REFERENCE_THRESHOLDS = Object.freeze({
  mentalIndexMm: 3.0,
  habetsAsymmetryPct: 3.0,
});

export const PANORAMIC_MAGNIFICATION_CAVEAT =
  "Panoramic magnification varies horizontally across the focal trough; dimensionless ratios (PMI, Ramus height asymmetry (Co–Go, Habets-type index)) are preferred unless an in-image vertical calibration scale is supplied.";

export const HABETS_POSITIONING_CAVEAT =
  "Habets et al. (1988) caveat: panoramic head positioning variation alone can introduce up to ~6% vertical asymmetry.";

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

// Anatomically aligned starter landmarks on the shipped STS-2D-Tooth clinical
// panoramic radiograph (640×320 px), placed along the condyles, gonial angles,
// mental foramen region, and inferior cortical rim.
export const CLINICAL_STS2D_OPG = Object.freeze({
  filename: "sts2d-clinical-panoramic.png",
  sha256: "e1b2e1a858fbfa21ccd39d2ca0ecfb373cb7d2116698ab39e279b33ce52c9d67",
  landmarks: Object.freeze({
    R_CO: Object.freeze({ x: 74, y: 96 }),
    R_GO: Object.freeze({ x: 112, y: 232 }),
    R_MF: Object.freeze({ x: 224, y: 266 }),
    R_MC_IN: Object.freeze({ x: 222, y: 278 }),
    R_MC_OUT: Object.freeze({ x: 218, y: 289 }),
    L_CO: Object.freeze({ x: 564, y: 96 }),
    L_GO: Object.freeze({ x: 534, y: 232 }),
    L_MF: Object.freeze({ x: 412, y: 266 }),
    L_MC_IN: Object.freeze({ x: 416, y: 278 }),
    L_MC_OUT: Object.freeze({ x: 420, y: 289 }),
  }),
});

export function isVerifiedClinicalSts2dOpg(filename, sha256) {
  if (!filename || !sha256) return false;
  return (
    String(filename).trim().toLowerCase() === CLINICAL_STS2D_OPG.filename &&
    String(sha256).trim().toLowerCase() === CLINICAL_STS2D_OPG.sha256
  );
}

export function defaultLandmarksForSize(width, height) {
  const out = {};
  for (const lm of LANDMARKS) {
    out[lm.id] = {
      x: Number((lm.defaultFrac.x * width).toFixed(2)),
      y: Number((lm.defaultFrac.y * height).toFixed(2)),
    };
  }
  return out;
}

export function normalizeLandmarks(raw, { width = Infinity, height = Infinity } = {}) {
  let obj = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new SettingsError("landmarksJson", "Landmarks JSON is not valid JSON.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new SettingsError("landmarksJson", "Landmarks must be an object mapping landmark IDs to { x, y } points.");
  }
  const out = {};
  for (const id of LANDMARK_IDS) {
    const pt = obj[id];
    if (pt === undefined || pt === null) continue;
    const x = Number(pt.x);
    const y = Number(pt.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new SettingsError("landmarksJson", `Landmark ${id} must have finite numeric x and y coordinates.`);
    }
    if (Number.isFinite(width) && (x < 0 || x >= width)) {
      throw new SettingsError("landmarksJson", `Landmark ${id}.x (${x}) is outside image width [0, ${width}).`);
    }
    if (Number.isFinite(height) && (y < 0 || y >= height)) {
      throw new SettingsError("landmarksJson", `Landmark ${id}.y (${y}) is outside image height [0, ${height}).`);
    }
    out[id] = { x, y };
  }
  return out;
}

export function readSettings(raw = {}) {
  const autoRefineCortex = Boolean(raw.autoRefineCortex ?? DEFAULTS.autoRefineCortex);

  const rawScale = raw.pixelsPerMm ?? DEFAULTS.pixelsPerMm;
  const pixelsPerMm = rawScale === "" || rawScale === null || rawScale === undefined ? 0 : Number(rawScale);
  if (!Number.isFinite(pixelsPerMm) || pixelsPerMm < 0 || pixelsPerMm > 1000) {
    throw new SettingsError("pixelsPerMm", "Calibration scale must be between 0 and 1000 px/mm (0 = uncalibrated).");
  }

  const mciRight = String(raw.mciRight ?? DEFAULTS.mciRight);
  if (!MCI_CLASS_IDS.includes(mciRight)) {
    throw new SettingsError("mciRight", `Right Klemetti MCI class must be one of: ${MCI_CLASS_IDS.join(", ")}.`);
  }

  const mciLeft = String(raw.mciLeft ?? DEFAULTS.mciLeft);
  if (!MCI_CLASS_IDS.includes(mciLeft)) {
    throw new SettingsError("mciLeft", `Left Klemetti MCI class must be one of: ${MCI_CLASS_IDS.join(", ")}.`);
  }

  const landmarksJson = typeof raw.landmarksJson === "string" ? raw.landmarksJson : "";

  return Object.freeze({
    autoRefineCortex,
    pixelsPerMm,
    mciRight,
    mciLeft,
    landmarksJson,
  });
}
