// DOM-independent configuration and validated settings for Prep Checker.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "prep-checker",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

export const DEFAULT_SETTINGS = Object.freeze({
  arch: "mandibular",
  pathTiltXDeg: 0,
  pathTiltYDeg: 0,
  idealTocMinDeg: 10,
  idealTocMaxDeg: 20,
  minClearanceMm: 1.5,
  toothSide: "left",
});

export function readPrepSettings(raw = {}) {
  const arch = raw.arch === "maxillary" ? "maxillary" : "mandibular";
  const pathTiltXDeg = Number(raw.pathTiltXDeg ?? DEFAULT_SETTINGS.pathTiltXDeg);
  const pathTiltYDeg = Number(raw.pathTiltYDeg ?? DEFAULT_SETTINGS.pathTiltYDeg);
  const idealTocMinDeg = Number(raw.idealTocMinDeg ?? DEFAULT_SETTINGS.idealTocMinDeg);
  const idealTocMaxDeg = Number(raw.idealTocMaxDeg ?? DEFAULT_SETTINGS.idealTocMaxDeg);
  const minClearanceMm = Number(raw.minClearanceMm ?? DEFAULT_SETTINGS.minClearanceMm);
  const toothSide = raw.toothSide === "right" ? "right" : "left";

  if (!Number.isFinite(pathTiltXDeg) || Math.abs(pathTiltXDeg) > 20) {
    throw new RangeError("pathTiltXDeg must be between -20 and +20 degrees.");
  }
  if (!Number.isFinite(pathTiltYDeg) || Math.abs(pathTiltYDeg) > 20) {
    throw new RangeError("pathTiltYDeg must be between -20 and +20 degrees.");
  }
  if (!Number.isFinite(idealTocMinDeg) || idealTocMinDeg < 2 || idealTocMinDeg > 30) {
    throw new RangeError("idealTocMinDeg must be between 2 and 30 degrees.");
  }
  if (!Number.isFinite(idealTocMaxDeg) || idealTocMaxDeg <= idealTocMinDeg || idealTocMaxDeg > 45) {
    throw new RangeError("idealTocMaxDeg must exceed idealTocMinDeg and be <= 45 degrees.");
  }
  if (!Number.isFinite(minClearanceMm) || minClearanceMm < 0.3 || minClearanceMm > 4.0) {
    throw new RangeError("minClearanceMm must be between 0.3 and 4.0 mm.");
  }
  return { arch, pathTiltXDeg, pathTiltYDeg, idealTocMinDeg, idealTocMaxDeg, minClearanceMm, toothSide };
}
