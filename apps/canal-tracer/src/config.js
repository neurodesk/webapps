// DOM-independent app configuration, verified phantom metadata, and parameter validation
// for Mandibular Canal Tracer. Kept pure for Node unit tests without a browser.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "canal-tracer",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const SIDES = Object.freeze(["right", "left"]);

// Reference seeds for the pinned synthetic mandible CBCT phantom ONLY.
// Auto-applied strictly when both filename AND SHA-256 match these exact values.
export const VERIFIED_PHANTOM = Object.freeze({
  filename: "synthetic-cbct-mandible.nii.gz",
  sha256: "a132af8aee10528722c42459ceb070168c0b15ec8bbf00c8865ac9428b15cec2",
  bytes: 605873,
  seeds: Object.freeze({
    right: Object.freeze({
      startMm: Object.freeze([25.745615901528566, -2.0927927899613783, 5.5]),
      endMm: Object.freeze([12.504086208141636, 21.633083574818706, 0.7193200768848262]),
    }),
    left: Object.freeze({
      startMm: Object.freeze([-25.745615901528566, -2.092792789961372, 5.5]),
      endMm: Object.freeze([-12.504086208141633, 21.633083574818706, 0.7193200768848262]),
    }),
  }),
});

export const TARGET_INTENSITY_MIN = -1500;
export const TARGET_INTENSITY_MAX = 4000;

export const DEFAULTS = Object.freeze({
  side: "right",
  targetIntensity: -200,
  windowWidth: 2400,
  windowCenter: 350,
  stepMm: 1.0,
});

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

export function isVerifiedMandiblePhantom(filename, sha256) {
  return (
    String(filename || "") === VERIFIED_PHANTOM.filename &&
    String(sha256 || "").toLowerCase() === VERIFIED_PHANTOM.sha256
  );
}

export function referenceSeedsForSide(side) {
  const key = side === "left" ? "left" : "right";
  const pair = VERIFIED_PHANTOM.seeds[key];
  return {
    startMm: [...pair.startMm],
    endMm: [...pair.endMm],
  };
}

/**
 * Resolve seeds when applying a target mandibular side and optional coordinate overrides.
 * Switching sides always clears opposite-side seeds first:
 * - For the verified synthetic mandible phantom, the target side's reference seeds are loaded
 *   before any explicit overrides are applied.
 * - For arbitrary CBCT scans, switching sides clears all prior seeds before applying overrides,
 *   so partial overrides can never mix right and left endpoints.
 */
export function resolveSeedsForSide({
  currentSeeds,
  previousSide,
  nextSide,
  isVerifiedPhantom,
  startMm = null,
  endMm = null,
  rootApexMm = null,
}) {
  const sideChanged = previousSide !== nextSide;
  let base;
  if (sideChanged) {
    if (isVerifiedPhantom) {
      const ref = referenceSeedsForSide(nextSide);
      base = { startMm: ref.startMm, endMm: ref.endMm, rootApexMm: null };
    } else {
      base = { startMm: null, endMm: null, rootApexMm: null };
    }
  } else if (isVerifiedPhantom && (!currentSeeds?.startMm || !currentSeeds?.endMm)) {
    const ref = referenceSeedsForSide(nextSide);
    base = {
      startMm: currentSeeds?.startMm ? [...currentSeeds.startMm] : ref.startMm,
      endMm: currentSeeds?.endMm ? [...currentSeeds.endMm] : ref.endMm,
      rootApexMm: currentSeeds?.rootApexMm ? [...currentSeeds.rootApexMm] : null,
    };
  } else {
    base = {
      startMm: currentSeeds?.startMm ? [...currentSeeds.startMm] : null,
      endMm: currentSeeds?.endMm ? [...currentSeeds.endMm] : null,
      rootApexMm: currentSeeds?.rootApexMm ? [...currentSeeds.rootApexMm] : null,
    };
  }
  return {
    startMm: startMm ? [...startMm] : base.startMm,
    endMm: endMm ? [...endMm] : base.endMm,
    rootApexMm: rootApexMm ? [...rootApexMm] : base.rootApexMm,
  };
}

export function parsePoint3Mm(raw, field) {
  if (raw === undefined || raw === null || raw === "") return null;
  let value = raw;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw new SettingsError(field, `${field} must be valid JSON [x, y, z] coordinates in mm.`);
    }
  }
  let coords;
  if (Array.isArray(value) && value.length === 3) {
    coords = value.map(Number);
  } else if (typeof value === "object" && value !== null) {
    coords = [Number(value.x), Number(value.y), Number(value.z)];
  } else {
    throw new SettingsError(field, `${field} must be [x, y, z] or {x, y, z} coordinates in mm.`);
  }
  if (!coords.every(Number.isFinite)) {
    throw new SettingsError(field, `${field} coordinates must be finite numbers.`);
  }
  return coords;
}

export function readSettings(raw = {}) {
  const side = String(raw.side ?? DEFAULTS.side).toLowerCase();
  if (!SIDES.includes(side)) {
    throw new SettingsError("side", `Side must be "right" or "left" (got "${side}").`);
  }

  const intensityRaw =
    raw.targetIntensity === "" || raw.targetIntensity === undefined || raw.targetIntensity === null
      ? DEFAULTS.targetIntensity
      : Number(raw.targetIntensity);
  if (
    !Number.isFinite(intensityRaw) ||
    intensityRaw < TARGET_INTENSITY_MIN ||
    intensityRaw > TARGET_INTENSITY_MAX
  ) {
    throw new SettingsError(
      "targetIntensity",
      `Target lumen CBCT grey value must be between ${TARGET_INTENSITY_MIN} and ${TARGET_INTENSITY_MAX}.`,
    );
  }

  const startMm =
    raw.startMmJson !== undefined
      ? parsePoint3Mm(raw.startMmJson, "seedMode")
      : parsePoint3Mm(raw.startMm, "seedMode");
  const endMm =
    raw.endMmJson !== undefined
      ? parsePoint3Mm(raw.endMmJson, "seedMode")
      : parsePoint3Mm(raw.endMm, "seedMode");
  const rootApexMm =
    raw.rootApexMmJson !== undefined
      ? parsePoint3Mm(raw.rootApexMmJson, "seedMode")
      : parsePoint3Mm(raw.rootApexMm, "seedMode");

  return {
    side,
    targetIntensity: intensityRaw,
    startMm,
    endMm,
    rootApexMm,
  };
}
