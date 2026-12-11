// DOM-independent app configuration, literature reference constants, and settings validation.
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "tmj-space",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const PINNED_EXAMPLE = Object.freeze({
  id: "synthetic-cbct-tmj",
  filename: "synthetic-cbct-tmj.nii.gz",
  sha256: "13123d71666c2075292bca6a0a04a68b8fa8a145dd1dff0a465da5acc9e8a1b2",
  bytes: 581337,
  rightCenterMm: Object.freeze([34, 0, -1.5]),
  rightAngleDeg: -20,
  leftCenterMm: Object.freeze([-34, 0, -1.5]),
  leftAngleDeg: 20,
});

export const VALID_SIDES = Object.freeze(["bilateral", "right", "left"]);

export const DEFAULT_BONE_THRESHOLD = 450;
export const MIN_BONE_THRESHOLD = 100;
export const MAX_BONE_THRESHOLD = 1200;
export const MIN_ANGLE_DEG = -60;
export const MAX_ANGLE_DEG = 60;

export const IKEDA_NORM_CAVEAT =
  "Ikeda & Kawamura (2009, 2011) values are adolescent/young-adult CBCT optimal-position reference values, not diagnostic cutoffs.";

export const PULLINGER_BAND_NOTE =
  "Pullinger & Hollender (1986) reference bands: −12% to +12% concentric, > +12% anterior position, < −12% posterior position (reference bands only, not a clinical diagnosis).";

export const IKEDA_NORMS = Object.freeze({
  ajs: Object.freeze({
    id: "ajs",
    shortLabel: "AJS",
    label: "Anterior Joint Space (AJS)",
    plane: "Oblique Sagittal",
    angleDeg: 45,
    angleNote: "45° anterior to superior pole",
    meanMm: 1.3,
    sdMm: 0.2,
    citation: "Ikeda & Kawamura (2009)",
  }),
  sjs: Object.freeze({
    id: "sjs",
    shortLabel: "SJS",
    label: "Superior Joint Space (SJS)",
    plane: "Oblique Sagittal",
    angleDeg: 90,
    angleNote: "90° superior zenith",
    meanMm: 2.5,
    sdMm: 0.5,
    citation: "Ikeda & Kawamura (2009)",
  }),
  pjs: Object.freeze({
    id: "pjs",
    shortLabel: "PJS",
    label: "Posterior Joint Space (PJS)",
    plane: "Oblique Sagittal",
    angleDeg: 45,
    angleNote: "45° posterior to superior pole",
    meanMm: 2.1,
    sdMm: 0.3,
    citation: "Ikeda & Kawamura (2009)",
  }),
  mjs: Object.freeze({
    id: "mjs",
    shortLabel: "MJS",
    label: "Medial Joint Space (MJS)",
    plane: "Oblique Coronal",
    angleDeg: 45,
    angleNote: "45° medial to central superior pole",
    meanMm: 2.4,
    sdMm: 0.5,
    citation: "Ikeda & Kawamura (2011)",
  }),
  cjs: Object.freeze({
    id: "cjs",
    shortLabel: "CJS",
    label: "Central Joint Space (CJS)",
    plane: "Oblique Coronal",
    angleDeg: 90,
    angleNote: "90° central superior pole",
    meanMm: 2.7,
    sdMm: 0.5,
    citation: "Ikeda & Kawamura (2011)",
  }),
  ljs: Object.freeze({
    id: "ljs",
    shortLabel: "LJS",
    label: "Lateral Joint Space (LJS)",
    plane: "Oblique Coronal",
    angleDeg: 45,
    angleNote: "45° lateral to central superior pole",
    meanMm: 1.8,
    sdMm: 0.4,
    citation: "Ikeda & Kawamura (2011)",
  }),
});

export const JOINT_SPACE_KEYS = Object.freeze(["ajs", "sjs", "pjs", "mjs", "cjs", "ljs"]);

export class SettingsError extends Error {
  constructor(message, field = null) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

export function matchesPinnedExample(filename, sha256) {
  const baseName = String(filename || "").replace(/^.*[/\\]/, "");
  return (
    baseName === PINNED_EXAMPLE.filename &&
    typeof sha256 === "string" &&
    sha256.toLowerCase() === PINNED_EXAMPLE.sha256
  );
}

export function parseCenterMm(raw, fieldName) {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new SettingsError(
        `Invalid ${fieldName}: expected a JSON 3-element array [x, y, z] in mm.`,
        fieldName,
      );
    }
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 3 ||
    !parsed.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new SettingsError(
      `Invalid ${fieldName}: expected three finite numbers [x, y, z] in mm.`,
      fieldName,
    );
  }
  return [Number(parsed[0]), Number(parsed[1]), Number(parsed[2])];
}

export function formatCenterMmJson(centerMm) {
  if (!Array.isArray(centerMm) || centerMm.length !== 3) return "";
  return `[${centerMm.map((v) => Number(v.toFixed(2))).join(", ")}]`;
}

function parseAngleDeg(raw, fallback, fieldName) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < MIN_ANGLE_DEG || num > MAX_ANGLE_DEG) {
    throw new SettingsError(
      `Horizontal condylar angle must be between ${MIN_ANGLE_DEG}° and ${MAX_ANGLE_DEG}°.`,
      fieldName,
    );
  }
  return num;
}

export function readSettings(raw = {}) {
  const side = String(raw.side ?? "bilateral").trim().toLowerCase();
  if (!VALID_SIDES.includes(side)) {
    throw new SettingsError(
      `Invalid side "${side}"; choose bilateral, right, or left.`,
      "side",
    );
  }

  const boneThreshold = Number(raw.boneThreshold ?? DEFAULT_BONE_THRESHOLD);
  if (
    !Number.isFinite(boneThreshold) ||
    boneThreshold < MIN_BONE_THRESHOLD ||
    boneThreshold > MAX_BONE_THRESHOLD
  ) {
    throw new SettingsError(
      `Bone threshold must be between ${MIN_BONE_THRESHOLD} and ${MAX_BONE_THRESHOLD} HU.`,
      "boneThreshold",
    );
  }

  let rightCenterMm = parseCenterMm(
    raw.rightCenterMm ?? raw.rightCenterMmJson,
    "rightCenterMmJson",
  );
  let leftCenterMm = parseCenterMm(
    raw.leftCenterMm ?? raw.leftCenterMmJson,
    "leftCenterMmJson",
  );

  // Allow generic single-side aliases if passed programmatically.
  if (raw.condyleCenterMmJson !== undefined && raw.condyleCenterMmJson !== "") {
    const genericCenter = parseCenterMm(raw.condyleCenterMmJson, "rightCenterMmJson");
    if (side === "right" && !rightCenterMm) rightCenterMm = genericCenter;
    if (side === "left" && !leftCenterMm) leftCenterMm = genericCenter;
  }

  const fallbackRightAngle =
    side === "right" && raw.horizontalAngleDeg !== undefined
      ? Number(raw.horizontalAngleDeg)
      : -20;
  const fallbackLeftAngle =
    side === "left" && raw.horizontalAngleDeg !== undefined
      ? Number(raw.horizontalAngleDeg)
      : 20;

  const rightAngleDeg = parseAngleDeg(raw.rightAngleDeg, fallbackRightAngle, "horizontalAngleDeg");
  const leftAngleDeg = parseAngleDeg(raw.leftAngleDeg, fallbackLeftAngle, "horizontalAngleDeg");

  return {
    side,
    boneThreshold,
    rightCenterMm,
    rightAngleDeg,
    leftCenterMm,
    leftAngleDeg,
    landmarkOverrides: raw.landmarkOverrides ?? null,
  };
}
