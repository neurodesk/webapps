// DOM-independent configuration and validated settings for IOS Superimpose.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "ios-superimpose",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const DEFAULT_SETTINGS = Object.freeze({
  referenceRegion: "trimmed-whole",
  trimFraction: 0.75,
  maxIterations: 80,
  wearThresholdMm: 0.15,
  displayRangeMm: 1.0,
});

export function readSuperimposeSettings(raw = {}) {
  const referenceRegion = ["trimmed-whole", "anterior-half", "posterior-half"].includes(raw.referenceRegion)
    ? raw.referenceRegion
    : DEFAULT_SETTINGS.referenceRegion;
  const trimFraction = Number(raw.trimFraction ?? DEFAULT_SETTINGS.trimFraction);
  const maxIterations = Math.round(Number(raw.maxIterations ?? DEFAULT_SETTINGS.maxIterations));
  const wearThresholdMm = Number(raw.wearThresholdMm ?? DEFAULT_SETTINGS.wearThresholdMm);
  const displayRangeMm = Number(raw.displayRangeMm ?? DEFAULT_SETTINGS.displayRangeMm);

  if (!Number.isFinite(trimFraction) || trimFraction < 0.25 || trimFraction > 1.0) {
    throw new RangeError("trimFraction must be between 0.25 and 1.0.");
  }
  if (!Number.isFinite(maxIterations) || maxIterations < 1 || maxIterations > 150) {
    throw new RangeError("maxIterations must be between 1 and 150.");
  }
  if (!Number.isFinite(wearThresholdMm) || wearThresholdMm < 0.0 || wearThresholdMm > 2.0) {
    throw new RangeError("wearThresholdMm must be between 0.0 and 2.0 mm.");
  }
  if (!Number.isFinite(displayRangeMm) || displayRangeMm < 0.2 || displayRangeMm > 5.0) {
    throw new RangeError("displayRangeMm must be between 0.2 and 5.0 mm.");
  }
  return { referenceRegion, trimFraction, maxIterations, wearThresholdMm, displayRangeMm };
}
