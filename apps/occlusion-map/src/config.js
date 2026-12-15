// DOM-independent configuration and validated settings for Occlusion Map.
import automation from "../automation.json" with { type: "json" };
import examples from "../examples.json" with { type: "json" };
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

const upperAsset = examples[0]?.files?.find((f) => f.role === "upper");
const lowerAsset = examples[0]?.files?.find((f) => f.role === "lower");

export const PHANTOM_GUARDS = Object.freeze({
  upper: Object.freeze({ name: upperAsset?.name ?? "synthetic-upper-arch.stl", sha256: upperAsset?.sha256 ?? "" }),
  lower: Object.freeze({ name: lowerAsset?.name ?? "synthetic-lower-arch.stl", sha256: lowerAsset?.sha256 ?? "" }),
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
