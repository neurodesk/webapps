// DOM-independent app configuration, validation, and strict phantom guard for Dental Age.
import { DENTAL_DISCLAIMER, dist2d, summarizeLandmarkReview } from "@neurodesk/dental-core";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "dental-age",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const PHANTOM_SPEC = Object.freeze({
  filename: "synthetic-pediatric-opg.png",
  sha256: "b3e2b9b512c1f5a4b3a6a26d8eff26954b60f04fc8076c20780113eae52650fa",
  bytes: 310228,
});

export const TOOTH_SPECS = Object.freeze([
  Object.freeze({ fdi: "31", shortName: "Central incisor", roots: 1, substituteFdi: "41" }),
  Object.freeze({ fdi: "32", shortName: "Lateral incisor", roots: 1, substituteFdi: "42" }),
  Object.freeze({ fdi: "33", shortName: "Canine", roots: 1, substituteFdi: "43" }),
  Object.freeze({ fdi: "34", shortName: "First premolar", roots: 1, substituteFdi: "44" }),
  Object.freeze({ fdi: "35", shortName: "Second premolar", roots: 1, substituteFdi: "45" }),
  Object.freeze({ fdi: "36", shortName: "First molar", roots: 2, substituteFdi: "46" }),
  Object.freeze({ fdi: "37", shortName: "Second molar", roots: 2, substituteFdi: "47" }),
]);

export const TOOTH_FDIS = Object.freeze(TOOTH_SPECS.map((t) => t.fdi));
export const DEMIRJIAN_STAGES = Object.freeze(["A", "B", "C", "D", "E", "F", "G", "H"]);
export const SEX_VALUES = Object.freeze(["male", "female"]);
export const THIRD_MOLAR_STAGES = Object.freeze(["none", "D", "E", "F", "G", "H"]);
export const THIRD_MOLAR_JAWS = Object.freeze(["mandible", "maxilla"]);

export const LATERALITY = Object.freeze({
  R: Object.freeze({ code: "R", label: "Patient Right (Image Left)" }),
  L: Object.freeze({ code: "L", label: "Patient Left (Image Right)" }),
});

export const CALIPER_STEPS = Object.freeze([
  Object.freeze({ id: "CROWN", label: "Crown tip (L start)" }),
  Object.freeze({ id: "APEX", label: "Apex center (L end)" }),
  Object.freeze({ id: "A1", label: "Open apex edge 1 (A start)" }),
  Object.freeze({ id: "A2", label: "Open apex edge 2 (A end)" }),
]);

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

/**
 * Strict phantom identity guard: returns true ONLY when BOTH the exact filename
 * (case-insensitive) AND SHA-256 digest match the pinned synthetic pediatric OPG.
 */
export function isVerifiedPediatricPhantom(filename, sha256) {
  if (typeof filename !== "string" || typeof sha256 !== "string") return false;
  const base = filename.replace(/^.*[/\\]/, "").toLowerCase();
  return base === PHANTOM_SPEC.filename && sha256.toLowerCase() === PHANTOM_SPEC.sha256;
}

/** Construct symmetric open-apex edge pins around an apex center given an axis and width. */
export function apexEdgesFromWidth(crownTip, apexCenter, openApexPx) {
  const half = Math.max(0, Number(openApexPx) || 0) * 0.5;
  const dx = apexCenter.x - crownTip.x;
  const dy = apexCenter.y - crownTip.y;
  const len = Math.hypot(dx, dy);
  const px = len > 1e-6 ? -dy / len : 1;
  const py = len > 1e-6 ? dx / len : 0;
  return {
    apexLeft: {
      x: Number((apexCenter.x - px * half).toFixed(2)),
      y: Number((apexCenter.y - py * half).toFixed(2)),
    },
    apexRight: {
      x: Number((apexCenter.x + px * half).toFixed(2)),
      y: Number((apexCenter.y + py * half).toFixed(2)),
    },
  };
}

/** Build a single tooth measurement record from pins and/or explicit scalar L/A values. */
export function makeToothRecord(fdi, raw = {}) {
  const stage = DEMIRJIAN_STAGES.includes(raw.stage) ? raw.stage : "F";
  const crownTip =
    raw.crownTip && Number.isFinite(raw.crownTip.x) && Number.isFinite(raw.crownTip.y)
      ? { x: Number(Number(raw.crownTip.x).toFixed(2)), y: Number(Number(raw.crownTip.y).toFixed(2)) }
      : null;
  const apexCenter =
    raw.apexCenter && Number.isFinite(raw.apexCenter.x) && Number.isFinite(raw.apexCenter.y)
      ? { x: Number(Number(raw.apexCenter.x).toFixed(2)), y: Number(Number(raw.apexCenter.y).toFixed(2)) }
      : null;

  const lengthPx = Number.isFinite(Number(raw.lengthPx)) && Number(raw.lengthPx) >= 0
    ? Number(Number(raw.lengthPx).toFixed(2))
    : crownTip && apexCenter
      ? Number(dist2d(crownTip, apexCenter).toFixed(2))
      : 0;

  let closed = Boolean(raw.closed);
  let openApexPx = closed
    ? 0
    : Number.isFinite(Number(raw.openApexPx)) && Number(raw.openApexPx) >= 0
      ? Number(Number(raw.openApexPx).toFixed(2))
      : 0;
  if (openApexPx === 0) {
    closed = true;
  }

  let apexLeft =
    raw.apexLeft && Number.isFinite(raw.apexLeft.x) && Number.isFinite(raw.apexLeft.y)
      ? { x: Number(Number(raw.apexLeft.x).toFixed(2)), y: Number(Number(raw.apexLeft.y).toFixed(2)) }
      : null;
  let apexRight =
    raw.apexRight && Number.isFinite(raw.apexRight.x) && Number.isFinite(raw.apexRight.y)
      ? { x: Number(Number(raw.apexRight.x).toFixed(2)), y: Number(Number(raw.apexRight.y).toFixed(2)) }
      : null;

  if (!closed && (!apexLeft || !apexRight) && crownTip && apexCenter) {
    const edges = apexEdgesFromWidth(crownTip, apexCenter, openApexPx);
    apexLeft = edges.apexLeft;
    apexRight = edges.apexRight;
  }
  if (closed) {
    apexLeft = null;
    apexRight = null;
  }

  return {
    fdi: String(fdi),
    stage,
    closed,
    lengthPx,
    openApexPx,
    crownTip,
    apexCenter,
    apexLeft,
    apexRight,
  };
}

export const CLINICAL_STS2D_OPG_SPEC = Object.freeze({
  filename: "sts2d-clinical-panoramic.png",
  sha256: "e1b2e1a858fbfa21ccd39d2ca0ecfb373cb7d2116698ab39e279b33ce52c9d67",
});

export function isVerifiedClinicalSts2dOpg(filename, sha256) {
  if (typeof filename !== "string" || typeof sha256 !== "string") return false;
  const base = filename.replace(/^.*[/\\]/, "").toLowerCase();
  return (
    base === CLINICAL_STS2D_OPG_SPEC.filename &&
    sha256.toLowerCase() === CLINICAL_STS2D_OPG_SPEC.sha256
  );
}

/**
 * Anatomically aligned starter calipers for the shipped STS-2D-Tooth pediatric
 * mixed-dentition OPG (640×320 px, Patient Left permanent teeth 31–37).
 */
export function clinicalSts2dTeeth() {
  const specs = {
    "31": { stage: "G", closed: false, openApexPx: 3, crownTip: { x: 326, y: 195 }, apexCenter: { x: 326, y: 250 } },
    "32": { stage: "F", closed: false, openApexPx: 5, crownTip: { x: 342, y: 200 }, apexCenter: { x: 342, y: 254 } },
    "33": { stage: "E", closed: false, openApexPx: 14, crownTip: { x: 360, y: 240 }, apexCenter: { x: 356, y: 282 } },
    "34": { stage: "D", closed: false, openApexPx: 12, crownTip: { x: 389, y: 226 }, apexCenter: { x: 386, y: 260 } },
    "35": { stage: "D", closed: false, openApexPx: 12, crownTip: { x: 421, y: 222 }, apexCenter: { x: 421, y: 254 } },
    "36": { stage: "F", closed: false, openApexPx: 9, crownTip: { x: 454, y: 184 }, apexCenter: { x: 460, y: 240 } },
    "37": { stage: "D", closed: false, openApexPx: 16, crownTip: { x: 494, y: 182 }, apexCenter: { x: 485, y: 215 } },
  };
  const out = {};
  for (const fdi of TOOTH_FDIS) {
    out[fdi] = makeToothRecord(fdi, specs[fdi]);
  }
  return out;
}

/**
 * Neutral proportional starter tooth calipers for arbitrary (non-phantom) OPG images.
 * Placed across Patient Left (Image Right, x > width / 2) in the lower mandibular arch region.
 */
export function defaultTeethForSize(width, height) {
  const w = Math.max(100, Number(width) || 840);
  const h = Math.max(100, Number(height) || 420);
  const xFracs = [0.53, 0.58, 0.63, 0.68, 0.74, 0.80, 0.87];
  const crownY = h * 0.54;
  const lenPx = Number((h * 0.19).toFixed(2));
  const openPx = Number((w * 0.015).toFixed(2));
  const out = {};
  TOOTH_FDIS.forEach((fdi, idx) => {
    const cx = Number((w * xFracs[idx]).toFixed(2));
    const cy = Number(crownY.toFixed(2));
    const ay = Number((cy + lenPx).toFixed(2));
    const closed = fdi === "31" || fdi === "32" || fdi === "36";
    const stage = closed ? "G" : "F";
    out[fdi] = makeToothRecord(fdi, {
      stage,
      closed,
      lengthPx: lenPx,
      openApexPx: closed ? 0 : openPx,
      crownTip: { x: cx, y: cy },
      apexCenter: { x: cx, y: ay },
    });
  });
  return out;
}

/** Deep-clone a 7-tooth measurement map. */
export function cloneTeeth(teeth) {
  const out = {};
  for (const fdi of TOOTH_FDIS) {
    const t = teeth?.[fdi];
    if (!t) continue;
    out[fdi] = {
      fdi,
      stage: t.stage,
      closed: Boolean(t.closed),
      lengthPx: Number(t.lengthPx),
      openApexPx: Number(t.openApexPx),
      crownTip: t.crownTip ? { x: t.crownTip.x, y: t.crownTip.y } : null,
      apexCenter: t.apexCenter ? { x: t.apexCenter.x, y: t.apexCenter.y } : null,
      apexLeft: t.apexLeft ? { x: t.apexLeft.x, y: t.apexLeft.y } : null,
      apexRight: t.apexRight ? { x: t.apexRight.x, y: t.apexRight.y } : null,
    };
  }
  return out;
}

/** Parse and validate settings from form inputs or WebMCP parameters. */
export function readSettings(raw = {}) {
  const sex = String(raw.sex ?? "male").trim().toLowerCase();
  if (!SEX_VALUES.includes(sex)) {
    throw new SettingsError("sex", `Sex must be "male" or "female" (got "${raw.sex}").`);
  }

  let chronologicalAgeYears = null;
  const rawAge = raw.chronologicalAgeYears;
  if (rawAge !== undefined && rawAge !== null && String(rawAge).trim() !== "") {
    const parsedAge = Number(rawAge);
    if (!Number.isFinite(parsedAge) || parsedAge <= 0 || parsedAge > 30) {
      throw new SettingsError(
        "chronologicalAge",
        "Chronological age must be a positive number up to 30 years, or left blank.",
      );
    }
    chronologicalAgeYears = parsedAge;
  }

  const thirdMolarStage = String(raw.thirdMolarStage ?? "none").trim();
  if (!THIRD_MOLAR_STAGES.includes(thirdMolarStage)) {
    throw new SettingsError(
      "thirdMolarStage",
      `Third molar stage must be one of ${THIRD_MOLAR_STAGES.join(", ")}.`,
    );
  }

  const thirdMolarJaw = String(raw.thirdMolarJaw ?? "mandible").trim().toLowerCase();
  if (!THIRD_MOLAR_JAWS.includes(thirdMolarJaw)) {
    throw new SettingsError("thirdMolarJaw", 'Third molar jaw must be "mandible" or "maxilla".');
  }

  const teethJson = typeof raw.teethJson === "string" ? raw.teethJson.trim() : "";

  return {
    sex,
    chronologicalAgeYears,
    thirdMolarStage,
    thirdMolarJaw,
    teethJson,
  };
}

/** Parse optional JSON overrides for per-tooth staging/calipers and merge onto base teeth. */
export function mergeTeethOverrides(baseTeeth, overridesRaw) {
  let overrides = overridesRaw;
  if (typeof overridesRaw === "string") {
    const trimmed = overridesRaw.trim();
    if (!trimmed) return cloneTeeth(baseTeeth);
    try {
      overrides = JSON.parse(trimmed);
    } catch {
      throw new SettingsError("activeTooth", "teethJson must be valid JSON.");
    }
  }
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new SettingsError("activeTooth", "teethJson must be a JSON object keyed by FDI 31–37.");
  }

  const merged = cloneTeeth(baseTeeth);
  for (const [key, value] of Object.entries(overrides)) {
    if (!TOOTH_FDIS.includes(key)) {
      throw new SettingsError("activeTooth", `Unsupported tooth key "${key}"; expected FDI 31–37.`);
    }
    if (!value || typeof value !== "object") {
      throw new SettingsError("activeTooth", `Tooth ${key} override must be an object.`);
    }
    const prev = merged[key] || makeToothRecord(key);
    const nextStage = value.stage !== undefined ? String(value.stage).trim().toUpperCase() : prev.stage;
    if (!DEMIRJIAN_STAGES.includes(nextStage)) {
      throw new SettingsError("activeTooth", `Tooth ${key} stage "${value.stage}" must be A–H.`);
    }
    const nextLength = value.lengthPx !== undefined ? Number(value.lengthPx) : prev.lengthPx;
    if (!Number.isFinite(nextLength) || nextLength < 0) {
      throw new SettingsError("activeTooth", `Tooth ${key} lengthPx must be a non-negative number.`);
    }
    const nextOpen = value.openApexPx !== undefined ? Number(value.openApexPx) : prev.openApexPx;
    if (!Number.isFinite(nextOpen) || nextOpen < 0) {
      throw new SettingsError("activeTooth", `Tooth ${key} openApexPx must be a non-negative number.`);
    }
    const nextClosed =
      value.closed !== undefined
        ? Boolean(value.closed)
        : value.openApexPx !== undefined
          ? nextOpen === 0
          : prev.closed;

    const crownTip = value.crownTip ?? prev.crownTip;
    let apexCenter = value.apexCenter ?? prev.apexCenter;
    if (value.lengthPx !== undefined && !value.apexCenter && crownTip && apexCenter) {
      const dx = apexCenter.x - crownTip.x;
      const dy = apexCenter.y - crownTip.y;
      const len = Math.hypot(dx, dy);
      const ux = len > 1e-6 ? dx / len : 0;
      const uy = len > 1e-6 ? dy / len : 1;
      apexCenter = {
        x: Number((crownTip.x + ux * nextLength).toFixed(2)),
        y: Number((crownTip.y + uy * nextLength).toFixed(2)),
      };
    }

    merged[key] = makeToothRecord(key, {
      stage: nextStage,
      closed: nextClosed,
      lengthPx: nextLength,
      openApexPx: nextClosed ? 0 : nextOpen,
      crownTip,
      apexCenter,
      apexLeft: value.apexLeft ?? null,
      apexRight: value.apexRight ?? null,
    });
  }
  return merged;
}

const CALIPER_OVERRIDE_KEYS = [
  "lengthPx",
  "openApexPx",
  "closed",
  "crownTip",
  "apexCenter",
  "apexLeft",
  "apexRight",
];

export const DENTAL_AGE_REVIEW_IDS = Object.freeze(
  TOOTH_FDIS.flatMap((fdi) => [`${fdi}:stage`, `${fdi}:caliper`]),
);

/** Record stage vs caliper review flags from a parsed or serialized teethJson override. */
export function recordTeethJsonReviews(teethJson, { reviewedStages, reviewedCalipers }) {
  if (!teethJson) return;
  const parsed = typeof teethJson === "string" ? JSON.parse(teethJson) : teethJson;
  if (!parsed || typeof parsed !== "object") return;
  for (const [fdi, entry] of Object.entries(parsed)) {
    if (!TOOTH_FDIS.includes(fdi) || !entry || typeof entry !== "object") continue;
    if (entry.stage !== undefined) reviewedStages.add(fdi);
    if (CALIPER_OVERRIDE_KEYS.some((k) => entry[k] !== undefined)) {
      reviewedCalipers.add(fdi);
    }
  }
}

/** Summarize independent review coverage of Demirjian stages and Cameriere calipers. */
export function summarizeDentalAgeReview({ reviewedStages, reviewedCalipers }) {
  const placed = new Set();
  for (const fdi of reviewedStages || []) {
    if (TOOTH_FDIS.includes(fdi)) placed.add(`${fdi}:stage`);
  }
  for (const fdi of reviewedCalipers || []) {
    if (TOOTH_FDIS.includes(fdi)) placed.add(`${fdi}:caliper`);
  }
  return summarizeLandmarkReview(DENTAL_AGE_REVIEW_IDS, placed, {
    itemLabel: "tooth staging/caliper",
    itemPlural: "tooth stagings/calipers",
  });
}
