// DOM-independent app config, pinned example verification, and parameter validation.
// Kept pure so Node unit tests can exercise it without a browser.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "dental-airway",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const MODES = Object.freeze([
  Object.freeze({ id: "airway", label: "Pharyngeal airway (axial MCA)" }),
  Object.freeze({ id: "sinus", label: "Maxillary sinus (+ virtual graft)" }),
]);

export const MODE_IDS = Object.freeze(MODES.map((m) => m.id));

export const PINNED_EXAMPLE_FILENAME = "synthetic-cbct-airway-sinus.nii.gz";
export const PINNED_EXAMPLE_SHA256 =
  "9c5c7d5a4432dbc283be1caa1f07cc78c9b7c44a46370fbf5b25f57332e7d574";

export const PINNED_REFERENCE = Object.freeze({
  airwaySeedMm: Object.freeze([0, -16, 36]),
  airwayZRangeMm: Object.freeze([10, 62]),
  rightSinusSeedMm: Object.freeze([22, 12, 44]),
  leftSinusSeedMm: Object.freeze([-22, 12, 44]),
});

export const DEFAULTS = Object.freeze({
  mode: "airway",
  maxIntensity: -450,
  graftLiftMm: 8,
  windowWidth: 2200,
  windowCenter: 200,
});

export const LIMITS = Object.freeze({
  maxIntensityMin: -1500,
  maxIntensityMax: 4000,
  graftLiftMin: 0,
  graftLiftMax: 15,
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

/**
 * Reference seeds and Z-bounds are auto-applied ONLY when BOTH the exact filename
 * and exact SHA-256 digest match the pinned synthetic airway/sinus phantom.
 */
export function isVerifiedPinnedExample(filename, sha256) {
  return (
    String(filename || "") === PINNED_EXAMPLE_FILENAME &&
    String(sha256 || "").toLowerCase() === PINNED_EXAMPLE_SHA256
  );
}

export function parseSeedMmJson(rawSeed) {
  if (rawSeed === undefined || rawSeed === null || rawSeed === "") return null;
  let parsed;
  if (typeof rawSeed === "string") {
    try {
      parsed = JSON.parse(rawSeed);
    } catch {
      throw new SettingsError("mode", "seedMmJson must be valid JSON ([x, y, z] or {x, y, z}).");
    }
  } else {
    parsed = rawSeed;
  }

  let x;
  let y;
  let z;
  if (Array.isArray(parsed) && parsed.length === 3) {
    [x, y, z] = parsed.map(Number);
  } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    x = Number(parsed.x);
    y = Number(parsed.y);
    z = Number(parsed.z);
  } else {
    throw new SettingsError("mode", "Seed point must be [x, y, z] or {x, y, z} in mm.");
  }

  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new SettingsError("mode", "Seed coordinates must be finite numbers in mm.");
  }
  return [x, y, z];
}

function parseOptionalNumber(raw, field, label) {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new SettingsError(field, `${label} must be a finite number.`);
  }
  return n;
}

export function readSettings(raw = {}) {
  const mode = String(raw.mode ?? DEFAULTS.mode);
  if (!MODE_IDS.includes(mode)) {
    throw new SettingsError("mode", `Unsupported analysis mode "${mode}".`);
  }

  const maxIntensityRaw =
    raw.maxIntensity === undefined || raw.maxIntensity === null || raw.maxIntensity === ""
      ? DEFAULTS.maxIntensity
      : Number(raw.maxIntensity);
  if (
    !Number.isFinite(maxIntensityRaw) ||
    maxIntensityRaw < LIMITS.maxIntensityMin ||
    maxIntensityRaw > LIMITS.maxIntensityMax
  ) {
    throw new SettingsError(
      "maxIntensity",
      `Upper threshold must be between ${LIMITS.maxIntensityMin} and ${LIMITS.maxIntensityMax}.`,
    );
  }

  const zMinMm = parseOptionalNumber(raw.zMinMm, "zMinMm", "Inferior Z bound");
  const zMaxMm = parseOptionalNumber(raw.zMaxMm, "zMaxMm", "Superior Z bound");
  if (zMinMm !== null && zMaxMm !== null && zMinMm >= zMaxMm) {
    throw new SettingsError(
      "zMinMm",
      "Inferior Z bound (zMinMm) must be strictly less than superior Z bound (zMaxMm).",
    );
  }

  const graftLiftRaw =
    raw.graftLiftMm === undefined || raw.graftLiftMm === null || raw.graftLiftMm === ""
      ? DEFAULTS.graftLiftMm
      : Number(raw.graftLiftMm);
  if (
    !Number.isFinite(graftLiftRaw) ||
    graftLiftRaw < LIMITS.graftLiftMin ||
    graftLiftRaw > LIMITS.graftLiftMax
  ) {
    throw new SettingsError(
      "graftLiftMm",
      `Virtual graft elevation height must be between ${LIMITS.graftLiftMin} and ${LIMITS.graftLiftMax} mm.`,
    );
  }

  const seedMm =
    raw.seedMmJson !== undefined && raw.seedMmJson !== null && raw.seedMmJson !== ""
      ? parseSeedMmJson(raw.seedMmJson)
      : parseSeedMmJson(raw.seedMm);

  return {
    mode,
    maxIntensity: maxIntensityRaw,
    zMinMm,
    zMaxMm,
    graftLiftMm: graftLiftRaw,
    seedMm,
  };
}
