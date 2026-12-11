// DOM-independent app configuration and parameter validation for Implant Site Planner.
import { describeTooth, formatTooth, isValidFdi, listPermanentFdi } from "@neurodesk/dental-core/notation";
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "implant-planner",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const EXAMPLE_REFERENCE = Object.freeze({
  id: "synthetic-cbct-mandible",
  filename: "synthetic-cbct-mandible.nii.gz",
  sha256: "a132af8aee10528722c42459ceb070168c0b15ec8bbf00c8865ac9428b15cec2",
  bytes: 605873,
  toothFdi: "46",
  crestMm: Object.freeze([20.7, 10.95, 11.0]),
  hazardMm: Object.freeze([20.70447104487299, 10.936301866685593, -1.6725917707412954]),
});

export const PERMANENT_FDI_OPTIONS = Object.freeze(
  listPermanentFdi().map((fdi) => {
    const info = describeTooth(fdi);
    return Object.freeze({
      fdi: String(fdi),
      universal: formatTooth(fdi, "universal"),
      palmer: formatTooth(fdi, "palmer"),
      arch: info.arch,
      side: info.side,
      name: info.name,
      label: `#${fdi} — ${info.name}`,
    });
  }),
);

export const DEFAULTS = Object.freeze({
  toothFdi: "46",
  diameterMm: 4.1,
  lengthMm: 10.0,
  taperRatio: 0.85,
  buccolingualTiltDeg: 0,
  mesiodistalTiltDeg: 0,
  subcrestalDepthMm: 0.5,
  boneThreshold: 250,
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

export function matchesPinnedExample(filename, sha256) {
  return (
    String(filename || "") === EXAMPLE_REFERENCE.filename &&
    String(sha256 || "").toLowerCase() === EXAMPLE_REFERENCE.sha256
  );
}

function readBoundedNumber(raw, field, label, min, max, fallback) {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new SettingsError(field, `${label} must be a valid number.`);
  }
  if (n < min || n > max) {
    throw new SettingsError(field, `${label} must be between ${min} and ${max}.`);
  }
  return n;
}

export function parsePoint3Json(raw, field, label) {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    if (raw.length !== 3 || !raw.every((v) => Number.isFinite(Number(v)))) {
      throw new SettingsError(field, `${label} must be a 3-element [x, y, z] mm array.`);
    }
    return [Number(raw[0]), Number(raw[1]), Number(raw[2])];
  }
  const text = String(raw).trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SettingsError(field, `${label} is not valid JSON.`);
  }
  if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((v) => typeof v === "number" && Number.isFinite(v))) {
    throw new SettingsError(field, `${label} must be a JSON array [x, y, z] of finite numbers in mm.`);
  }
  return [parsed[0], parsed[1], parsed[2]];
}

export function readSettings(raw = {}) {
  const fdiRaw = raw.toothFdi === undefined || raw.toothFdi === null || raw.toothFdi === ""
    ? DEFAULTS.toothFdi
    : String(raw.toothFdi).trim();
  const fdiNum = Number.parseInt(fdiRaw, 10);
  if (!/^\d{2}$/.test(fdiRaw) || !isValidFdi(fdiNum) || fdiNum >= 50) {
    throw new SettingsError("toothFdi", `Tooth FDI "${fdiRaw}" is not a valid permanent FDI code (11–48).`);
  }

  const diameterMm = readBoundedNumber(raw.diameterMm, "diameterMm", "Implant diameter", 3.0, 6.0, DEFAULTS.diameterMm);
  const lengthMm = readBoundedNumber(raw.lengthMm, "lengthMm", "Implant length", 6.0, 16.0, DEFAULTS.lengthMm);
  const taperRatio = readBoundedNumber(raw.taperRatio, "taperRatio", "Apical taper ratio", 0.7, 1.0, DEFAULTS.taperRatio);
  const buccolingualTiltDeg = readBoundedNumber(
    raw.buccolingualTiltDeg,
    "buccolingualTiltDeg",
    "Buccolingual tilt",
    -25,
    25,
    DEFAULTS.buccolingualTiltDeg,
  );
  const mesiodistalTiltDeg = readBoundedNumber(
    raw.mesiodistalTiltDeg,
    "mesiodistalTiltDeg",
    "Mesiodistal tilt",
    -25,
    25,
    DEFAULTS.mesiodistalTiltDeg,
  );
  const subcrestalDepthMm = readBoundedNumber(
    raw.subcrestalDepthMm,
    "subcrestalDepthMm",
    "Subcrestal depth",
    0,
    2,
    DEFAULTS.subcrestalDepthMm,
  );
  const boneThreshold = readBoundedNumber(
    raw.boneThreshold,
    "boneThreshold",
    "Bone threshold",
    -200,
    2000,
    DEFAULTS.boneThreshold,
  );

  const crestOverrideMm = parsePoint3Json(raw.crestMmJson, "crestMmJson", "Crest entry coordinates");
  const hazardOverrideMm = parsePoint3Json(raw.hazardMmJson, "hazardMmJson", "Hazard landmark coordinates");

  return {
    toothFdi: String(fdiNum),
    diameterMm,
    lengthMm,
    taperRatio,
    buccolingualTiltDeg,
    mesiodistalTiltDeg,
    subcrestalDepthMm,
    boneThreshold,
    crestOverrideMm,
    hazardOverrideMm,
  };
}
