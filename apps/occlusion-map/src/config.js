// DOM-independent configuration and validated settings for Occlusion Map.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "occlusion-map",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const DEFAULT_SETTINGS = Object.freeze({
  targetArch: "lower",
  contactThresholdMm: 0.25,
  nearThresholdMm: 0.5,
  displayMaxMm: 2.0,
  xAxisConvention: "right-positive",
});

export const PHANTOM_GUARDS = Object.freeze({
  upper: Object.freeze({ name: "synthetic-upper-arch.stl", sha256: "6340b194c3f1e927ceca40d33a826c51ce1f96d8fcfd605c04d09b236e5e2e67" }),
  lower: Object.freeze({ name: "synthetic-lower-arch.stl", sha256: "5bf427d8233102f67cfe90b8785e895046e8a3955ac348415a47eb5c44e5442f" }),
});

export function readOcclusionSettings(raw = {}) {
  const targetArch = raw.targetArch === "upper" ? "upper" : "lower";
  const xAxisConvention = raw.xAxisConvention === "left-positive" ? "left-positive" : "right-positive";
  const contactThresholdMm = Number(raw.contactThresholdMm ?? DEFAULT_SETTINGS.contactThresholdMm);
  const nearThresholdMm = Number(raw.nearThresholdMm ?? DEFAULT_SETTINGS.nearThresholdMm);
  const displayMaxMm = Number(raw.displayMaxMm ?? DEFAULT_SETTINGS.displayMaxMm);

  if (!Number.isFinite(contactThresholdMm) || contactThresholdMm < 0.02 || contactThresholdMm > 2.0) {
    throw new RangeError("contactThresholdMm must be between 0.02 and 2.0 mm.");
  }
  if (!Number.isFinite(nearThresholdMm) || nearThresholdMm < contactThresholdMm || nearThresholdMm > 4.0) {
    throw new RangeError("nearThresholdMm must be >= contactThresholdMm and <= 4.0 mm.");
  }
  if (!Number.isFinite(displayMaxMm) || displayMaxMm < 0.5 || displayMaxMm > 6.0) {
    throw new RangeError("displayMaxMm must be between 0.5 and 6.0 mm.");
  }

  return { targetArch, contactThresholdMm, nearThresholdMm, displayMaxMm, xAxisConvention };
}
