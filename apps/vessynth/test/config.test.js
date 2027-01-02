import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PATCH_PRESET,
  PATCH_PRESETS,
  binaryLabelColormap,
  formatMetricsSummary,
  formatSpacing,
  formatVolumeMm3,
  formatVolumeStatus,
  legendOf,
  normalizeBackend,
  normalizeModality,
  normalizePatchPreset,
  normalizeThreshold,
  outputName,
  stemName,
} from "../src/config.js";

test("normalizers clamp and sanitize modalities, overlapping presets, thresholds, and backends", () => {
  assert.equal(normalizeModality("T2star"), "T2star");
  assert.equal(normalizeModality("fibers"), "fibers");
  assert.equal(normalizeModality("invalid"), "TOF");

  assert.equal(DEFAULT_PATCH_PRESET, "64-32");
  assert.equal(normalizePatchPreset("64-32"), "64-32");
  assert.equal(normalizePatchPreset("128-64"), "128-64");
  assert.equal(normalizePatchPreset("128-32"), "128-32");
  assert.equal(normalizePatchPreset("64-64"), DEFAULT_PATCH_PRESET);
  assert.equal(normalizePatchPreset("bogus"), DEFAULT_PATCH_PRESET);
  assert.deepEqual(PATCH_PRESETS["64-32"], { patchSize: 64, stepSize: 32, label: "64³ patch, 32 step (8×)" });

  assert.equal(normalizeThreshold(0.37), 0.37);
  assert.equal(normalizeThreshold(0.01), 0.05);
  assert.equal(normalizeThreshold(1.5), 0.95);
  assert.equal(normalizeThreshold("not-a-number"), 0.3);

  assert.equal(normalizeBackend("wasm"), "wasm");
  assert.equal(normalizeBackend("auto"), "auto");
  assert.equal(normalizeBackend("other"), "auto");
});

test("stemName, outputName, colormap, legend, and adaptive MRI/microscopy formatting", () => {
  assert.equal(stemName("sub-000_ses-20110101_desc-cow64_angio.nii.gz"), "sub-000_ses-20110101_desc-cow64_angio");
  assert.equal(stemName("my scan (1).nii"), "my_scan_1");
  assert.equal(outputName("sub-000.nii.gz", "T2star", "vessels_prob.nii.gz"), "sub-000_vessynth_t2star_vessels_prob.nii.gz");

  const cmap = binaryLabelColormap();
  assert.deepEqual(cmap.I, [0, 1]);
  assert.deepEqual(cmap.A, [0, 255]);

  const mriSummary = {
    vesselVoxels: 6695,
    vesselVolumeMm3: 1029.7485,
    vesselVolumeMl: 1.0297485,
    vesselPercent: 2.5539,
    meanVesselProbability: 0.453,
  };
  const mriLegend = legendOf(mriSummary, "TOF");
  assert.equal(mriLegend.labels[0].name, "Segmented vessels");
  assert.equal(mriLegend.metrics.labelVolumes[1], mriSummary.vesselVolumeMl);
  assert.equal(legendOf(mriSummary, "fibers").labels[0].name, "Segmented fibers");
  assert.equal(formatVolumeStatus(mriSummary), "1.03 mL");
  assert.equal(formatSpacing([0.46875, 0.46875, 0.7]), "0.47 × 0.47 × 0.70 mm");
  assert.match(formatMetricsSummary(mriSummary), /6,695 voxels.*1,029\.7 mm³.*2\.55%.*mean p=0\.45/);

  // 20 um microscopy volume (~0.00897 mm^3) must not truncate to 0.00 mL in legend or 0.00 mm in file info
  const microSummary = {
    vesselVoxels: 1121,
    vesselVolumeMm3: 0.008968,
    vesselVolumeMl: 0.000008968,
    vesselPercent: 0.427,
    meanVesselProbability: 0.61,
    masked: true,
  };
  assert.equal(formatVolumeMm3(microSummary.vesselVolumeMm3), "0.00897 mm³");
  assert.equal(formatVolumeStatus(microSummary), "0.00897 mm³");
  assert.equal(formatSpacing([0.02, 0.02, 0.02]), "20 × 20 × 20 µm");
  assert.equal(formatSpacing([0.002, 0.002, 0.002]), "2 × 2 × 2 µm");
  const microLegend = legendOf(microSummary, "OCT");
  assert.equal(microLegend.labels[0].name, "Segmented vessels (0.00897 mm³)");
  assert.deepEqual(microLegend.metrics, {});
  assert.match(formatMetricsSummary(microSummary), /0\.43% of ROI/);
});
