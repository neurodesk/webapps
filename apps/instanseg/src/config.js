// Pure DOM-independent configuration, settings validation, and NiiVue label colormap for InstanSeg.
import { DEFAULTS } from "@neurodesk/instanseg";
import {
  displayLabels as coreDisplayLabels,
  labelColormap as coreLabelColormap,
  MAX_DISPLAY_LABELS,
} from "@neurodesk/microscopy-core/niivue";
import { boundedNumber, outputName as coreOutputName } from "@neurodesk/microscopy-core/segmentation";

export { MAX_DISPLAY_LABELS };

export const APP = Object.freeze({
  id: "instanseg",
  title: "InstanSeg",
});

const bounded = (value, fallback, min, max, label) =>
  boundedNumber(value, fallback, min, max, label, { emptyAsFallback: true });

export function normalizeSettings(raw = {}, imagePixelSize = null) {
  const pixelSize = raw.pixelSize === undefined || raw.pixelSize === null || raw.pixelSize === ""
    ? imagePixelSize
    : bounded(raw.pixelSize, imagePixelSize, 0.05, 2, "Pixel size");
  const tileSize = Math.trunc(bounded(raw.tileSize, DEFAULTS.tileSize, 256, 1024, "Tile size"));
  const backend = raw.backend === "wasm" ? "wasm" : "auto";
  return {
    pixelSize,
    seedThreshold: bounded(raw.seedThreshold, DEFAULTS.seedThreshold, 0.05, 0.95, "Seed threshold"),
    maskThreshold: bounded(raw.maskThreshold, DEFAULTS.maskThreshold, 0.05, 0.95, "Mask threshold"),
    overlapThreshold: bounded(raw.overlapThreshold, DEFAULTS.overlapThreshold, 0.05, 0.95, "Overlap threshold"),
    tileSize,
    backend,
  };
}

export function outputName(stem, suffix) {
  return coreOutputName(stem, "instanseg", suffix);
}

/** Map arbitrary instance IDs into [1, MAX_DISPLAY_LABELS] for NiiVue LUT texture limits (downloads keep exact IDs). */
export function displayLabels(labels) {
  return coreDisplayLabels(labels, MAX_DISPLAY_LABELS);
}

/** Well-separated golden-angle NiiVue instance label colormap (0 = transparent, capped at MAX_DISPLAY_LABELS). */
export function labelColormap(count) {
  return coreLabelColormap(count, { saturation: 0.78, lightness: 0.56, maxLabels: MAX_DISPLAY_LABELS });
}
