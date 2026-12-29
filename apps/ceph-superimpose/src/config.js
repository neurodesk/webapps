// DOM-independent configuration, landmark registry, and validated settings parser
// for Ceph Superimpose.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "ceph-superimpose",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});


export const PHANTOM_GUARDS = Object.freeze({
  t1: Object.freeze({
    name: "synthetic-ceph-t1.png",
    sha256: "aff6d9cee8aa1d6518e26120f9f0d79005a2b9e4b12699dfe35fd72892421b95",
    pxPerMm: 3.0,
  }),
  t2: Object.freeze({
    name: "synthetic-ceph-t2.png",
    sha256: "ebf015f6e82bad2572f46c21e8f1559e690872932db44ae088a1f45d6ad67486",
    pxPerMm: 3.0,
  }),
});

export const REGISTRATION_METHODS = Object.freeze([
  Object.freeze({
    id: "cranial-base-kabsch",
    label: "Cranial-base landmark Kabsch (S, N, Se, AW)",
    landmarks: Object.freeze(["S", "N", "Se", "AW"]),
    citation: "Kabsch (1976) landmark approximation (Nasion remodels with growth; not Björk structural)",
  }),
  Object.freeze({
    id: "sn-at-sella",
    label: "S–N registered at Sella (Steiner)",
    landmarks: Object.freeze(["S", "N"]),
    citation: "Steiner (1953)",
  }),
  Object.freeze({
    id: "maxillary-regional",
    label: "Maxillary landmark fit (ANS–PNS)",
    landmarks: Object.freeze(["ANS", "PNS"]),
    citation: "Palatal-plane landmark approximation (ANS/PNS remodel; not Björk structural)",
  }),
  Object.freeze({
    id: "mandibular-regional",
    label: "Mandibular landmark fit (Pg–Me–Go)",
    landmarks: Object.freeze(["Pg", "Me", "Go"]),
    citation: "Mandibular-border landmark approximation (Me/Go remodel; not Björk structural)",
  }),
]);

export const METHOD_IDS = Object.freeze(REGISTRATION_METHODS.map((m) => m.id));
export const METHOD_MAP = Object.freeze(
  Object.fromEntries(REGISTRATION_METHODS.map((m) => [m.id, m])),
);

export const LANDMARK_DEFS = Object.freeze([
  Object.freeze({ id: "S", name: "Sella", group: "Cranial base", relX: 0.328, relY: 0.3 }),
  Object.freeze({ id: "N", name: "Nasion", group: "Cranial base", relX: 0.656, relY: 0.29 }),
  Object.freeze({ id: "Se", name: "Sphenoethmoidale", group: "Cranial base", relX: 0.459, relY: 0.297 }),
  Object.freeze({ id: "AW", name: "Anterior wall of sella", group: "Cranial base", relX: 0.356, relY: 0.303 }),
  Object.freeze({ id: "Po", name: "Porion", group: "Cranial base", relX: 0.234, relY: 0.365 }),
  Object.freeze({ id: "Or", name: "Orbitale", group: "Cranial base", relX: 0.614, relY: 0.365 }),
  Object.freeze({ id: "ANS", name: "Anterior nasal spine", group: "Maxilla", relX: 0.67, relY: 0.525 }),
  Object.freeze({ id: "PNS", name: "Posterior nasal spine", group: "Maxilla", relX: 0.436, relY: 0.525 }),
  Object.freeze({ id: "A", name: "Point A (Subspinale)", group: "Maxilla", relX: 0.647, relY: 0.56 }),
  Object.freeze({ id: "B", name: "Point B (Supramentale)", group: "Mandible", relX: 0.619, relY: 0.725 }),
  Object.freeze({ id: "Pg", name: "Pogonion", group: "Mandible", relX: 0.628, relY: 0.78 }),
  Object.freeze({ id: "Me", name: "Menton", group: "Mandible", relX: 0.6, relY: 0.81 }),
  Object.freeze({ id: "Go", name: "Gonion", group: "Mandible", relX: 0.338, relY: 0.715 }),
  Object.freeze({ id: "U1", name: "Upper incisor edge", group: "Dental", relX: 0.675, relY: 0.66 }),
  Object.freeze({ id: "U1a", name: "Upper incisor apex", group: "Dental", relX: 0.614, relY: 0.555 }),
  Object.freeze({ id: "L1", name: "Lower incisor edge", group: "Dental", relX: 0.656, relY: 0.665 }),
  Object.freeze({ id: "L1a", name: "Lower incisor apex", group: "Dental", relX: 0.605, relY: 0.76 }),
  Object.freeze({ id: "U6", name: "Upper first molar cusp", group: "Dental", relX: 0.52, relY: 0.655 }),
  Object.freeze({ id: "L6", name: "Lower first molar cusp", group: "Dental", relX: 0.516, relY: 0.66 }),
]);

export const LANDMARK_IDS = Object.freeze(LANDMARK_DEFS.map((d) => d.id));
export const LANDMARK_MAP = Object.freeze(
  Object.fromEntries(LANDMARK_DEFS.map((d) => [d.id, d])),
);

export const DEFAULT_SETTINGS = Object.freeze({
  method: "cranial-base-kabsch",
  pxPerMmT1: 0,
  pxPerMmT2: 0,
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

export function defaultLandmarksForSize(width, height) {
  const w = Math.max(1, Number(width) || 640);
  const h = Math.max(1, Number(height) || 600);
  const out = {};
  for (const def of LANDMARK_DEFS) {
    out[def.id] = {
      x: Number((def.relX * w).toFixed(2)),
      y: Number((def.relY * h).toFixed(2)),
    };
  }
  return out;
}

export function cloneLandmarks(map) {
  const out = {};
  for (const id of LANDMARK_IDS) {
    const pt = map?.[id];
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      out[id] = { x: Number(pt.x), y: Number(pt.y) };
    }
  }
  return out;
}

function parseNonNegativeScale(raw, field, label) {
  if (raw === undefined || raw === null || raw === "") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1000) {
    throw new SettingsError(field, `${label} must be between 0 and 1000 px/mm.`);
  }
  return value;
}

function parseLandmarksOverride(raw, field) {
  if (raw === undefined || raw === null || raw === "") return null;
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new SettingsError(field, `${field} must be valid JSON.`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SettingsError(field, `${field} must map landmark IDs to { x, y } points.`);
  }
  const overrides = {};
  for (const [id, pt] of Object.entries(parsed)) {
    if (!LANDMARK_IDS.includes(id)) {
      throw new SettingsError(field, `Unknown landmark ID "${id}" in ${field}.`);
    }
    const x = Number(Array.isArray(pt) ? pt[0] : pt?.x);
    const y = Number(Array.isArray(pt) ? pt[1] : pt?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new SettingsError(field, `Landmark "${id}" requires finite x and y coordinates.`);
    }
    overrides[id] = { x, y };
  }
  return overrides;
}

export function readSettings(raw = {}) {
  const method = raw.method ?? DEFAULT_SETTINGS.method;
  if (!METHOD_IDS.includes(method)) {
    throw new SettingsError("method", `Registration method must be one of: ${METHOD_IDS.join(", ")}.`);
  }
  const pxPerMmT1 = parseNonNegativeScale(raw.pxPerMmT1, "pxPerMmT1", "Baseline T1 scale");
  const pxPerMmT2 = parseNonNegativeScale(raw.pxPerMmT2, "pxPerMmT2", "Follow-up T2 scale");
  const landmarksT1Overrides = parseLandmarksOverride(raw.landmarksT1Json, "landmarksT1Json");
  const landmarksT2Overrides = parseLandmarksOverride(raw.landmarksT2Json, "landmarksT2Json");
  return {
    method,
    pxPerMmT1,
    pxPerMmT2,
    landmarksT1Overrides,
    landmarksT2Overrides,
  };
}

export function mirrorLandmarksHorizontal(map, width) {
  const out = {};
  for (const id of LANDMARK_IDS) {
    const pt = map?.[id];
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      out[id] = { x: width - 1 - pt.x, y: pt.y };
    }
  }
  return out;
}

/**
 * Compute landmarks and placed-landmark set when initializing or resetting a slot.
 * If resetting after a horizontal flip, preset coordinates are mirrored to match
 * the flipped raster and marked NOT placed so the user reviews them.
 */
export function resolveSlotLandmarksState({
  presetLandmarks = null,
  width,
  height,
  flippedHorizontal = false,
  fromReset = false,
}) {
  if (presetLandmarks) {
    const base = cloneLandmarks(presetLandmarks);
    return {
      landmarks: flippedHorizontal ? mirrorLandmarksHorizontal(base, width) : base,
      placedIds: fromReset && flippedHorizontal ? new Set() : new Set(LANDMARK_IDS),
    };
  }
  return {
    landmarks: defaultLandmarksForSize(width, height),
    placedIds: new Set(),
  };
}
