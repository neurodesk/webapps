// DOM-independent app configuration, parameter validation, and landmark templates
// for Ceph Tracer. Kept pure so Node unit tests can exercise it without a browser.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "ceph-tracer",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const ANALYSIS_PRESETS = Object.freeze([
  Object.freeze({ id: "all", label: "All analyses (Steiner, Downs, Tweed, McNamara, Jarabak, Wits)" }),
  Object.freeze({ id: "steiner", label: "Steiner (1953) + Wits (1975)" }),
  Object.freeze({ id: "tweed", label: "Tweed (1946, 1954)" }),
  Object.freeze({ id: "downs", label: "Downs (1948)" }),
  Object.freeze({ id: "mcnamara", label: "McNamara (1984)" }),
  Object.freeze({ id: "jarabak", label: "Jarabak & Fizzell (1972)" }),
]);

export const PRESET_IDS = Object.freeze(ANALYSIS_PRESETS.map((p) => p.id));

export const LANDMARK_DEFS = Object.freeze([
  Object.freeze({ id: "S", name: "Sella", group: "Cranial base", description: "Geometric center of the sella turcica" }),
  Object.freeze({ id: "N", name: "Nasion", group: "Cranial base", description: "Most anterior point of the frontonasal suture" }),
  Object.freeze({ id: "Po", name: "Porion", group: "Cranial base", description: "Most superior point of the external auditory meatus" }),
  Object.freeze({ id: "Or", name: "Orbitale", group: "Cranial base", description: "Most inferior point of the orbital rim" }),
  Object.freeze({ id: "Ba", name: "Basion", group: "Cranial base", description: "Most inferior-posterior point on the anterior margin of foramen magnum" }),
  Object.freeze({ id: "Ar", name: "Articulare", group: "Cranial base", description: "Intersection of the posterior border of the mandibular ramus and the inferior border of the cranial base" }),
  Object.freeze({ id: "ANS", name: "Anterior Nasal Spine", group: "Maxilla", description: "Anterior tip of the sharp bony process of the maxilla" }),
  Object.freeze({ id: "PNS", name: "Posterior Nasal Spine", group: "Maxilla", description: "Posterior spine of the palatine bone constituting the hard palate" }),
  Object.freeze({ id: "A", name: "Point A (Subspinale)", group: "Maxilla", description: "Deepest midline concavity on the anterior maxilla" }),
  Object.freeze({ id: "B", name: "Point B (Supramentale)", group: "Mandible", description: "Deepest midline concavity on the anterior mandible" }),
  Object.freeze({ id: "Pg", name: "Pogonion", group: "Mandible", description: "Most anterior point of the bony chin symphysis" }),
  Object.freeze({ id: "Gn", name: "Gnathion", group: "Mandible", description: "Most anteroinferior point on the mandibular symphysis" }),
  Object.freeze({ id: "Me", name: "Menton", group: "Mandible", description: "Most inferior point on the mandibular symphysis" }),
  Object.freeze({ id: "Go", name: "Gonion", group: "Mandible", description: "Most posteroinferior point at the mandibular angle" }),
  Object.freeze({ id: "Co", name: "Condylion", group: "Mandible", description: "Most posterosuperior point on the outline of the mandibular condyle" }),
  Object.freeze({ id: "U1E", name: "Upper Incisor Edge", group: "Dental", description: "Incisal tip of the most prominent maxillary central incisor" }),
  Object.freeze({ id: "U1A", name: "Upper Incisor Apex", group: "Dental", description: "Root apex of the maxillary central incisor" }),
  Object.freeze({ id: "L1E", name: "Lower Incisor Edge", group: "Dental", description: "Incisal tip of the most prominent mandibular central incisor" }),
  Object.freeze({ id: "L1A", name: "Lower Incisor Apex", group: "Dental", description: "Root apex of the mandibular central incisor" }),
  Object.freeze({ id: "OP1", name: "Posterior Occlusal Plane", group: "Occlusal", description: "Posterior occlusal contact point at the first molars" }),
  Object.freeze({ id: "OP2", name: "Anterior Occlusal Plane", group: "Occlusal", description: "Anterior occlusal contact point at the incisors/premolars" }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARK_DEFS.map((lm) => lm.id));

export const SYNTHETIC_EXAMPLE_FILENAME = "synthetic-lateral-ceph-t1.png";

// Calibrated anatomical starter coordinates on the shipped Aariz clinical
// lateral cephalogram (1972×2201 px, 10 px/mm) matching true skeletal & dental structures.
export const CLINICAL_AARIZ_LANDMARKS = Object.freeze({
  S: Object.freeze({ x: 675, y: 845 }),
  N: Object.freeze({ x: 1442, y: 768 }),
  Po: Object.freeze({ x: 475, y: 1005 }),
  Or: Object.freeze({ x: 1335, y: 1030 }),
  Ba: Object.freeze({ x: 512, y: 1185 }),
  Ar: Object.freeze({ x: 588, y: 1142 }),
  ANS: Object.freeze({ x: 1522, y: 1316 }),
  PNS: Object.freeze({ x: 1022, y: 1308 }),
  A: Object.freeze({ x: 1492, y: 1378 }),
  B: Object.freeze({ x: 1430, y: 1772 }),
  Pg: Object.freeze({ x: 1458, y: 1928 }),
  Gn: Object.freeze({ x: 1438, y: 1978 }),
  Me: Object.freeze({ x: 1385, y: 1995 }),
  Go: Object.freeze({ x: 700, y: 1782 }),
  Co: Object.freeze({ x: 590, y: 1058 }),
  U1E: Object.freeze({ x: 1536, y: 1622 }),
  U1A: Object.freeze({ x: 1425, y: 1385 }),
  L1E: Object.freeze({ x: 1502, y: 1588 }),
  L1A: Object.freeze({ x: 1395, y: 1810 }),
  OP1: Object.freeze({ x: 1135, y: 1572 }),
  OP2: Object.freeze({ x: 1475, y: 1594 }),
});

// Proportional template coordinates normalized to [0, 1] for initializing arbitrary
// lateral cephalograms (patient facing right) so all 21 landmarks sit inside bounds.
const PROPORTIONAL_TEMPLATE = Object.freeze({
  S: { x: 210 / 512, y: 175 / 512 },
  N: { x: 345 / 512, y: 165 / 512 },
  Po: { x: 165 / 512, y: 200 / 512 },
  Or: { x: 325 / 512, y: 200 / 512 },
  Ba: { x: 155 / 512, y: 235 / 512 },
  Ar: { x: 184 / 512, y: 230 / 512 },
  ANS: { x: 356 / 512, y: 266 / 512 },
  PNS: { x: 252 / 512, y: 266 / 512 },
  A: { x: 348 / 512, y: 286 / 512 },
  B: { x: 336 / 512, y: 360 / 512 },
  Pg: { x: 342 / 512, y: 394 / 512 },
  Gn: { x: 334 / 512, y: 406 / 512 },
  Me: { x: 320 / 512, y: 412 / 512 },
  Go: { x: 205 / 512, y: 365 / 512 },
  Co: { x: 188 / 512, y: 214 / 512 },
  U1E: { x: 364 / 512, y: 322 / 512 },
  U1A: { x: 336 / 512, y: 274 / 512 },
  L1E: { x: 358 / 512, y: 324 / 512 },
  L1A: { x: 330 / 512, y: 374 / 512 },
  OP1: { x: 268 / 512, y: 318 / 512 },
  OP2: { x: 360 / 512, y: 323 / 512 },
});

export const DEFAULTS = Object.freeze({
  preset: "all",
  pixelsPerMm: 0,
  knownMm: 50,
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
  const preset = String(raw.preset ?? DEFAULTS.preset);
  if (!PRESET_IDS.includes(preset)) {
    throw new SettingsError("preset", `Unsupported analysis preset "${preset}".`);
  }

  const pixelsPerMmRaw = raw.pixelsPerMm === "" || raw.pixelsPerMm === undefined || raw.pixelsPerMm === null
    ? 0
    : Number(raw.pixelsPerMm);
  if (!Number.isFinite(pixelsPerMmRaw) || pixelsPerMmRaw < 0 || pixelsPerMmRaw > 1000) {
    throw new SettingsError("pixelsPerMm", "Scale (px/mm) must be a number between 0 and 1000.");
  }

  const knownMmRaw = raw.knownMm === "" || raw.knownMm === undefined || raw.knownMm === null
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
    preset,
    pixelsPerMm: pixelsPerMmRaw,
    knownMm: knownMmRaw,
    rulerP1,
    rulerP2,
    landmarkOverrides,
  };
}
