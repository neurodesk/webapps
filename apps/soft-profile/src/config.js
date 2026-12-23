// DOM-independent app configuration, landmark catalog, and parameter validation
// for Soft Profile. Kept pure so Node unit tests run without a browser.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "soft-profile",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const PHANTOM_FILENAME = "synthetic-soft-profile.png";
export const PHANTOM_SHA256 =
  "098cc3427256cb86fb03cd411ff0276856372b41f6fcdc4b86e6a9a053294e3f";
export const PHANTOM_PX_PER_MM = 3.0;
export const PHANTOM_BAR_MM = 50;

export const LANDMARK_DEFS = Object.freeze([
  // 12 soft-tissue profile landmarks
  Object.freeze({
    id: "Gp",
    symbol: "G'",
    name: "Glabella",
    group: "Soft tissue",
    optional: false,
    description: "Most prominent anterior point in the midsagittal plane of the forehead",
  }),
  Object.freeze({
    id: "Np",
    symbol: "N'",
    name: "Soft-tissue Nasion",
    group: "Soft tissue",
    optional: false,
    description: "Deepest midline concavity between forehead and nasal bridge",
  }),
  Object.freeze({
    id: "Pn",
    symbol: "Pn",
    name: "Pronasale",
    group: "Soft tissue",
    optional: false,
    description: "Most prominent anterior point of the nasal tip",
  }),
  Object.freeze({
    id: "Cm",
    symbol: "Cm",
    name: "Columella",
    group: "Soft tissue",
    optional: false,
    description: "Most anterior point on the inferior border of the nasal columella",
  }),
  Object.freeze({
    id: "Sn",
    symbol: "Sn",
    name: "Subnasale",
    group: "Soft tissue",
    optional: false,
    description: "Junction of the nasal columella with the upper lip in the midline",
  }),
  Object.freeze({
    id: "Ap",
    symbol: "A'",
    name: "Superior labial sulcus",
    group: "Soft tissue",
    optional: false,
    description: "Deepest concavity on the upper lip between subnasale and labrale superius",
  }),
  Object.freeze({
    id: "Ls",
    symbol: "Ls",
    name: "Labrale superius",
    group: "Soft tissue",
    optional: false,
    description: "Most anterior point on the vermilion border of the upper lip",
  }),
  Object.freeze({
    id: "Stms",
    symbol: "Stms",
    name: "Stomion superius",
    group: "Soft tissue",
    optional: false,
    description: "Most inferior point of the upper lip vermilion border",
  }),
  Object.freeze({
    id: "Li",
    symbol: "Li",
    name: "Labrale inferius",
    group: "Soft tissue",
    optional: false,
    description: "Most anterior point on the vermilion border of the lower lip",
  }),
  Object.freeze({
    id: "Bp",
    symbol: "B'",
    name: "Mentolabial sulcus",
    group: "Soft tissue",
    optional: false,
    description: "Deepest concavity between labrale inferius and soft-tissue pogonion",
  }),
  Object.freeze({
    id: "Pgp",
    symbol: "Pg'",
    name: "Soft-tissue Pogonion",
    group: "Soft tissue",
    optional: false,
    description: "Most anterior point on the soft-tissue chin",
  }),
  Object.freeze({
    id: "Mep",
    symbol: "Me'",
    name: "Soft-tissue Menton",
    group: "Soft tissue",
    optional: false,
    description: "Most inferior point on the soft-tissue chin",
  }),
  // 4 optional skeletal reference landmarks
  Object.freeze({
    id: "Po",
    symbol: "Po",
    name: "Porion (optional skeletal)",
    group: "Skeletal reference",
    optional: true,
    description: "Most superior point of the external auditory meatus (Frankfort Horizontal)",
  }),
  Object.freeze({
    id: "Or",
    symbol: "Or",
    name: "Orbitale (optional skeletal)",
    group: "Skeletal reference",
    optional: true,
    description: "Most inferior point of the orbital rim (Frankfort Horizontal)",
  }),
  Object.freeze({
    id: "N",
    symbol: "N",
    name: "Nasion (optional skeletal)",
    group: "Skeletal reference",
    optional: true,
    description: "Most anterior point of the frontonasal suture",
  }),
  Object.freeze({
    id: "B",
    symbol: "B",
    name: "B-point (optional skeletal)",
    group: "Skeletal reference",
    optional: true,
    description: "Deepest concavity on the anterior mandibular symphysis",
  }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARK_DEFS.map((lm) => lm.id));
export const SOFT_TISSUE_IDS = Object.freeze(
  LANDMARK_DEFS.filter((lm) => !lm.optional).map((lm) => lm.id),
);
export const SKELETAL_IDS = Object.freeze(
  LANDMARK_DEFS.filter((lm) => lm.optional).map((lm) => lm.id),
);

export const SOFT_TISSUE_CHAIN_IDS = Object.freeze([
  "Gp",
  "Np",
  "Pn",
  "Cm",
  "Sn",
  "Ap",
  "Ls",
  "Stms",
  "Li",
  "Bp",
  "Pgp",
  "Mep",
]);

// Calibrated anatomical starter coordinates on the shipped Aariz clinical
// lateral cephalogram (1972×2201 px, 10 px/mm): 12 points on the visible
// soft-tissue facial silhouette + 4 matching skeletal reference landmarks.
export const CLINICAL_AARIZ_LANDMARKS = Object.freeze({
  Gp: Object.freeze({ x: 1542, y: 655 }),
  Np: Object.freeze({ x: 1506, y: 768 }),
  Pn: Object.freeze({ x: 1894, y: 1185 }),
  Cm: Object.freeze({ x: 1815, y: 1265 }),
  Sn: Object.freeze({ x: 1708, y: 1345 }),
  Ap: Object.freeze({ x: 1695, y: 1408 }),
  Ls: Object.freeze({ x: 1712, y: 1485 }),
  Stms: Object.freeze({ x: 1638, y: 1552 }),
  Li: Object.freeze({ x: 1686, y: 1618 }),
  Bp: Object.freeze({ x: 1582, y: 1752 }),
  Pgp: Object.freeze({ x: 1628, y: 1905 }),
  Mep: Object.freeze({ x: 1442, y: 2030 }),
  Po: Object.freeze({ x: 475, y: 1005 }),
  Or: Object.freeze({ x: 1335, y: 1030 }),
  N: Object.freeze({ x: 1442, y: 768 }),
  B: Object.freeze({ x: 1430, y: 1772 }),
});

// Normalized [0, 1] proportional template for arbitrary lateral profiles (facing right).
const PROPORTIONAL_TEMPLATE = Object.freeze({
  Gp: { x: 438 / 640, y: 132 / 640 },
  Np: { x: 434 / 640, y: 176 / 640 },
  Pn: { x: 504 / 640, y: 294 / 640 },
  Cm: { x: 484 / 640, y: 312 / 640 },
  Sn: { x: 458 / 640, y: 320 / 640 },
  Ap: { x: 454 / 640, y: 344 / 640 },
  Ls: { x: 468 / 640, y: 368 / 640 },
  Stms: { x: 452 / 640, y: 386 / 640 },
  Li: { x: 464 / 640, y: 404 / 640 },
  Bp: { x: 436 / 640, y: 440 / 640 },
  Pgp: { x: 450 / 640, y: 480 / 640 },
  Mep: { x: 418 / 640, y: 522 / 640 },
  Po: { x: 162 / 640, y: 230 / 640 },
  Or: { x: 390 / 640, y: 230 / 640 },
  N: { x: 414 / 640, y: 174 / 640 },
  B: { x: 398 / 640, y: 440 / 640 },
});

export const DEFAULTS = Object.freeze({
  pixelsPerMm: 0,
  knownMm: 50,
  showContour: true,
  showELine: true,
  showSLine: true,
  showHLine: true,
  showZLine: true,
  omitSkeletal: false,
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

export function defaultLandmarksForSize(width, height, { includeSkeletal = true } = {}) {
  const w = Math.max(1, Number(width) || 640);
  const h = Math.max(1, Number(height) || 640);
  const ids = includeSkeletal ? LANDMARK_IDS : SOFT_TISSUE_IDS;
  const out = {};
  for (const id of ids) {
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
    clean[id] = pt === null ? null : parsePoint(pt, "activeLandmark");
  }
  return clean;
}

export function readSettings(raw = {}) {
  const hasPixelsPerMm =
    raw.pixelsPerMm !== "" && raw.pixelsPerMm !== undefined && raw.pixelsPerMm !== null;
  const pixelsPerMmRaw = hasPixelsPerMm ? Number(raw.pixelsPerMm) : 0;
  if (!Number.isFinite(pixelsPerMmRaw) || pixelsPerMmRaw < 0 || pixelsPerMmRaw > 1000) {
    throw new SettingsError("pixelsPerMm", "Scale (px/mm) must be a number between 0 and 1000.");
  }

  const hasKnownMm =
    raw.knownMm !== "" && raw.knownMm !== undefined && raw.knownMm !== null;
  const knownMmRaw = hasKnownMm ? Number(raw.knownMm) : 0;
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

  const omitSkeletal = Boolean(raw.omitSkeletal);
  const landmarkOverrides = parseLandmarkOverrides(raw.landmarksJson);

  return {
    pixelsPerMm: pixelsPerMmRaw,
    knownMm: knownMmRaw,
    rulerP1,
    rulerP2,
    omitSkeletal,
    landmarkOverrides,
  };
}
