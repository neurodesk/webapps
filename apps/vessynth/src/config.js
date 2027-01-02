// DOM-independent app configuration, presets, NiiVue colormap, and LabelLegend adapter for VesSynth.
import { DEFAULT_MODALITY, MODALITIES } from "@neurodesk/vessynth/models";
import { DEFAULT_THRESHOLD } from "@neurodesk/vessynth";

export const APP = Object.freeze({
  id: "vessynth",
  title: "VesSynth",
});

export const PATCH_PRESETS = Object.freeze({
  "64-32": Object.freeze({ patchSize: 64, stepSize: 32, label: "64³ patch, 32 step (8×)" }),
  "128-64": Object.freeze({ patchSize: 128, stepSize: 64, label: "128³ patch, 64 step (8×)" }),
  "128-32": Object.freeze({ patchSize: 128, stepSize: 32, label: "128³ patch, 32 step (64×)" }),
});

export const DEFAULT_PATCH_PRESET = "64-32";

export function normalizeModality(value) {
  return MODALITIES.includes(value) ? value : DEFAULT_MODALITY;
}

export function normalizePatchPreset(value) {
  return Object.hasOwn(PATCH_PRESETS, value) ? value : DEFAULT_PATCH_PRESET;
}

export function normalizeThreshold(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_THRESHOLD;
  return Math.min(0.95, Math.max(0.05, Math.round(n * 100) / 100));
}

export function normalizeBackend(value) {
  return value === "wasm" ? "wasm" : "auto";
}

export function stemName(filename) {
  return String(filename || "scan")
    .replace(/\.nii(?:\.gz)?$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "scan";
}

export function outputName(stem, modality, suffix) {
  return `${stemName(stem)}_vessynth_${modality.toLowerCase()}_${suffix}`;
}

/** NiiVue binary vessel label colormap (0 = transparent, 1 = crimson red vessels). */
export function binaryLabelColormap() {
  return {
    R: [0, 239],
    G: [0, 68],
    B: [0, 68],
    A: [0, 255],
    I: [0, 1],
    labels: ["", "Vessels"],
  };
}

/** Format volume adaptively for both MRI (mm³/mL) and micron-scale microscopy (HiPCT/OCT). */
export function formatVolumeMm3(mm3) {
  if (!Number.isFinite(mm3) || mm3 === 0) return "0 mm³";
  if (mm3 >= 100) return `${mm3.toLocaleString(undefined, { maximumFractionDigits: 1 })} mm³`;
  if (mm3 >= 1) return `${mm3.toFixed(2)} mm³`;
  return `${Number(mm3.toPrecision(3))} mm³`;
}

/** Format voxel spacing adaptively in mm (MRI) or µm (microscopy < 50 µm) so fine spacings never show as 0.00 mm. */
export function formatSpacing(spacingMm) {
  const valid = spacingMm.filter((mm) => Number.isFinite(mm) && mm > 0);
  if (!valid.length) return spacingMm.map(() => "1.00").join(" × ") + " mm";
  if (Math.min(...valid) < 0.05) {
    return `${spacingMm.map((mm) => Number((mm * 1000).toPrecision(3))).join(" × ")} µm`;
  }
  return `${spacingMm.map((mm) => mm.toFixed(2)).join(" × ")} mm`;
}

/**
 * LabelLegend rows and volume for the vessel segmentation mask.
 * Uses `labelVolumes` (mL) for macroscopic MRI volumes (>= 0.05 mL) and embeds formatted mm³
 * in the label name for micron-scale volumes so microscopy never displays as `0.00 ml`.
 */
export function legendOf(summary, modality = DEFAULT_MODALITY) {
  const baseName = modality === "fibers" ? "Segmented fibers" : "Segmented vessels";
  const showMl = summary.vesselVolumeMl >= 0.05 || summary.vesselVolumeMm3 === 0;
  return {
    labels: [{
      index: 1,
      name: showMl ? baseName : `${baseName} (${formatVolumeMm3(summary.vesselVolumeMm3)})`,
      color: [239, 68, 68, 255],
    }],
    metrics: showMl ? { labelVolumes: { 1: summary.vesselVolumeMl } } : {},
  };
}

export function formatVolumeStatus(summary) {
  if (summary.vesselVolumeMl >= 0.05) return `${summary.vesselVolumeMl.toFixed(2)} mL`;
  return formatVolumeMm3(summary.vesselVolumeMm3);
}

export function formatMetricsSummary(summary) {
  const pctLabel = summary.masked ? `${summary.vesselPercent.toFixed(2)}% of ROI` : `${summary.vesselPercent.toFixed(2)}%`;
  return `${summary.vesselVoxels.toLocaleString()} voxels · ${formatVolumeMm3(summary.vesselVolumeMm3)} (${pctLabel}) · mean p=${summary.meanVesselProbability.toFixed(2)}`;
}
