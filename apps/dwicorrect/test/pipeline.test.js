import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acqpRow,
  assessCorrectionAlignment,
  bidsStem,
  classifyInputs,
  confoundsTsv,
  defaultSettings,
  describeGridDifference,
  describeSeries,
  medianOf,
  motionSummary,
  multibandFactor,
  outliersTsv,
  outputNames,
  readGradients,
  runOptionalCheck,
  shellOf,
  shorelineArgs,
} from "../src/pipeline.js";

const ras = [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]];
const las = [[-2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0], [0, 0, 0, 1]];

test("gradients: rows or columns, checked against the volumes", () => {
  const { bvals, bvecs } = readGradients("0 1000 2000\n", "1 0 0\n0 1 0\n0 0 1\n", 3);
  assert.deepEqual(bvals, [0, 1000, 2000]);
  assert.deepEqual(bvecs, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  assert.deepEqual(readGradients("0 5 5", "1 0 0\n0 1 0\n0 0 1", 3).bvecs, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  assert.throws(() => readGradients("0 1000", "1 0 0\n0 1 0\n0 0 1", 3), /2 values for 3 volumes/);
  assert.throws(() => readGradients("0 1000 1000", "1 0\n0 1", 3), /3 directions/);
});

test("shells cluster within 100 of their first b-value, as shoreline's", () => {
  assert.deepEqual(shellOf([5, 995, 1000, 2005, 40, 1990]), [0, 995, 995, 2005, 0, 2005]);
});

test("multiband from the sidecar's factor or SliceTiming's repeats", () => {
  assert.equal(multibandFactor({ MultibandAccelerationFactor: 3 }, 72), 3);
  assert.equal(multibandFactor({ MultibandAccelerationFactor: 5 }, 72), 1);
  assert.equal(multibandFactor({ SliceTiming: [0, 0.5, 0, 0.5] }, 4), 2);
  assert.equal(multibandFactor({ SliceTiming: [0, 0.25, 0.5, 0.75] }, 4), 1);
  assert.equal(multibandFactor({}, 4), 1);
});

function series({ dwi = 100, b0 = 7, shells = [1000, 2000], sidecar = {} } = {}) {
  const bvals = [...Array(b0).fill(0), ...Array.from({ length: dwi }, (_, k) => shells[k % shells.length])];
  return describeSeries({ bvals, sidecar, dims: [96, 96, 60] });
}

test("defaults follow the series, and each states its rule", () => {
  const big = defaultSettings(series({ sidecar: { MultibandAccelerationFactor: 3, SliceTiming: Array.from({ length: 60 }, (_, s) => s % 20) } }), "reverse");
  assert.equal(big.model.value, "shore");
  assert.match(big.model.rule, /≥ 72 DWIs → 3dSHORE \(100\)/);
  assert.equal(big.outliers.value, "both");
  assert.match(big.outliers.rule, /Multiband 3/);
  assert.equal(big.sliceToVolume.available, true);
  assert.equal(big.sliceToVolume.value, false);
  assert.match(big.field.rule, /Reverse-PE b0 found/);
  const small = defaultSettings(series({ dwi: 30, shells: [1000] }), "none");
  assert.equal(small.model.value, "gp");
  assert.match(small.model.rule, /< 72 DWIs → Gaussian process \(30\)/);
  assert.equal(small.outliers.value, "sw");
  assert.equal(small.sliceToVolume.available, false);
  const dsi = defaultSettings(series({ shells: [500, 1000, 1500, 2000, 2500, 3000, 3500, 4000] }), "none");
  assert.equal(dsi.shelled.value, false);
  assert.match(dsi.shelled.rule, /> 6 b-values → not shelled \(8\)/);
});

test("acqp rows use FSL's voxel axes: x reverses for a positive determinant", () => {
  assert.equal(acqpRow("j-", 0.05, ras), "0 -1 0 0.05");
  assert.equal(acqpRow("i", 0.05, ras), "-1 0 0 0.05");
  assert.equal(acqpRow("i", 0.05, las), "1 0 0 0.05");
  assert.throws(() => acqpRow("x", 0.05, ras));
});

test("the command line carries the settings, the field and the slice groups", () => {
  const timed = series({ sidecar: { SliceTiming: Array.from({ length: 60 }, (_, s) => s % 20) } });
  const settings = { model: "shore", outliers: "both", sliceToVolume: true, eddyCurrents: "quadratic", iterations: 5 };
  const args = shorelineArgs({ settings, series: timed, field: "estimated" });
  for (const a of ["--imain=dwi.nii.gz", "--mask=mask.nii.gz", "--field=field.nii.gz", "--json=dwi.json", "--mporder=6", "--ol_type=both", "--model=shore", "--flm=quadratic", "--slm=linear", "--repol", "--out=out"]) {
    assert.ok(args.includes(a), a);
  }
  const plain = shorelineArgs({ settings: { ...settings, eddyCurrents: "movement", sliceToVolume: true }, series: series({ sidecar: { MultibandAccelerationFactor: 2 } }), field: "topup" });
  assert.ok(plain.includes("--topup=topup") && plain.includes("--mb=2") && plain.includes("--slm=none"));
  assert.ok(!plain.some((a) => a.startsWith("--mporder") || a.startsWith("--json")));
  assert.ok(!shorelineArgs({ settings, series: series(), field: "none" }).some((a) => a.startsWith("--field") || a.startsWith("--topup")));
  const kept = shorelineArgs({ settings: { ...settings, replaceOutliers: false }, series: series(), field: "none" });
  assert.ok(!kept.includes("--repol") && !kept.some((a) => a.startsWith("--ol_type")));
});

test("outputs are BIDS derivatives of the series' stem", () => {
  assert.equal(bidsStem("sub-01_ses-1_acq-mb3_dir-AP_dwi.nii.gz"), "sub-01_ses-1_acq-mb3_dir-AP");
  const names = outputNames("sub-01_dir-AP_dwi.nii.gz");
  assert.equal(names.dwi, "sub-01_dir-AP_desc-preproc_dwi.nii.gz");
  assert.equal(names.confounds, "sub-01_dir-AP_desc-confounds_timeseries.tsv");
  assert.equal(outputNames("dwi.nii").dwi, "dwi_desc-preproc_dwi.nii.gz");
  assert.equal(bidsStem("scan_20241031_7.nii.gz"), "scan_20241031_7");
  assert.equal(bidsStem("sub-01_desc-raw_dwi.nii.gz"), "sub-01");
});

const parameters = "0.1 0.2 0.3 0.01 0.02 0.03 5 6\n0 0 0 0 0 0 0 0\n";
const movementRms = "0.5 0.0\n0.7 0.2\n";
const outlierMap = "One row per scan, one column per slice. Outlier: 1, Non-outlier: 0\n0 1 0\n0 0 0\n";

test("confounds and outlier tables from the command line's files", () => {
  const confounds = confoundsTsv({ parameters, movementRms, outlierMap }).trim().split("\n").map((l) => l.split("\t"));
  assert.deepEqual(confounds[0], ["trans_x", "trans_y", "trans_z", "rot_x", "rot_y", "rot_z", "rms_reference", "rms_previous", "outlier_slices"]);
  assert.deepEqual(confounds[1], ["0.100000", "0.200000", "0.300000", "0.010000", "0.020000", "0.030000", "0.500000", "0.000000", "1"]);
  assert.equal(outliersTsv(outlierMap, 3), "slice_0\tslice_1\tslice_2\n0\t1\t0\n0\t0\t0\n");
  const summary = motionSummary({ parameters, movementRms, outlierMap });
  assert.deepEqual(summary[0].outlierSlices, [1]);
  assert.ok(Math.abs(summary[0].rotationDegrees[0] - 0.573) < 1e-3);
  assert.equal(summary[1].rmsPrevious, 0.2);
});

const file = (name) => ({ name });

test("inputs: the DWI series, a reverse b0 on its grid, and an optional field", () => {
  const dwi = { image: file("sub-01_dir-AP_dwi.nii.gz"), sidecar: { PhaseEncodingDirection: "j-" }, bval: file("a.bval"), bvec: file("a.bvec"), frames: 100, sameGrid: true };
  const reverse = { image: file("sub-01_dir-PA_epi.nii.gz"), sidecar: { PhaseEncodingDirection: "j" }, bval: null, bvec: null, frames: 2, sameGrid: true };
  const t1 = { image: file("sub-01_T1w.nii.gz"), sidecar: {}, bval: null, bvec: null, frames: 1, sameGrid: false };
  const topup = { image: file("topup_fieldcoef.nii.gz"), sidecar: null, bval: null, bvec: null, frames: 1, sameGrid: false, intent: 2016 };
  const found = classifyInputs([t1, reverse, dwi]);
  assert.equal(found.dwi, dwi);
  assert.equal(found.reverse, reverse);
  assert.equal(found.field, null);
  assert.deepEqual(found.ignored, ["sub-01_T1w.nii.gz"]);
  assert.equal(classifyInputs([dwi, topup]).field.kind, "topup");
  const hz = { image: file("b0_map.nii.gz"), sidecar: { Units: "Hz" }, bval: null, bvec: null, frames: 1, sameGrid: true };
  assert.equal(classifyInputs([dwi, hz]).field.kind, "hz");
  assert.equal(classifyInputs([dwi, { ...reverse, sameGrid: false }]).reverse, null);
  assert.throws(() => classifyInputs([reverse]), /\.bval and \.bvec/);
  assert.throws(() => classifyInputs([dwi, topup, hz]), /at most one field map/);
});

test("the displacement chart uses the shared chart classes and marks volumes with outliers", async () => {
  const { displacementChart } = await import("../src/report.js");
  const svg = displacementChart([
    { volume: 0, rms: 0, rmsPrevious: 0, outlierSlices: [] },
    { volume: 1, rms: 1.2, rmsPrevious: 1.2, outlierSlices: [4] },
    { volume: 2, rms: 0.8, rmsPrevious: 0.4, outlierSlices: [] },
  ]);
  assert.match(svg, /<svg xmlns="http:\/\/www.w3.org\/2000\/svg" class="nd-chart"/);
  assert.equal((svg.match(/nd-chart-marker/g) || []).length, 1);
  assert.match(svg, /nd-chart-median/);
  assert.doesNotMatch(svg, /#[0-9a-f]{3,6}\b|style=/i);
});

test("animation frames: one slice per volume, one grey scale per pair, anterior up", async () => {
  const { axialSlices, greyPixels, greyScale } = await import("../src/frames.js");
  const dims = [2, 2, 3];
  const data = Float32Array.from({ length: 2 * 12 }, (_, i) => i);
  const slices = axialSlices(data, dims, 2);
  assert.deepEqual([...slices[0]], [4, 5, 6, 7]);
  assert.deepEqual([...slices[1]], [16, 17, 18, 19]);
  assert.equal(greyScale(Float32Array.of(0, 1, 2), Float32Array.of(4, -1)), 4);
  const pixels = greyPixels(Float32Array.of(0, 2, 4, 8), [2, 2], 8);
  // Row y = 1 (values 4, 8) is drawn first.
  assert.deepEqual([pixels[0], pixels[4], pixels[8], pixels[12]], [128, 255, 0, 64]);
  assert.equal(pixels[3], 255);
});

test("a multiband factor entered for a sidecar without one", async () => {
  const { withMultiband } = await import("../src/pipeline.js");
  const bare = describeSeries({ bvals: [0, ...Array(30).fill(1000)], sidecar: {}, dims: [96, 96, 72] });
  assert.equal(bare.multibandKnown, false);
  assert.equal(withMultiband(bare, "3").multiband, 3);
  assert.equal(withMultiband(bare, "").multiband, 1);
  assert.ok(shorelineArgs({ settings: { iterations: 5, eddyCurrents: "quadratic", model: "gp", outliers: "both" }, series: withMultiband(bare, 3), field: "none" }).includes("--mb=3"));
  const declared = describeSeries({ bvals: [0, 1000], sidecar: { MultibandAccelerationFactor: 1 }, dims: [96, 96, 72] });
  assert.equal(withMultiband(declared, 3).multiband, 1);
});

test("the preview slice is 60 % of the way up the head, not the middle of the field of view", async () => {
  const { previewSlice } = await import("../src/frames.js");
  // A 4 × 4 × 20 b0 with the head in slices 6 to 14; slices 5 and 15 have too little area.
  const dims = [4, 4, 20];
  const mean = new Float32Array(4 * 4 * 20);
  for (let z = 5; z <= 15; z++) for (let i = 0; i < (z === 5 || z === 15 ? 1 : 16); i++) mean[z * 16 + i] = 100;
  assert.equal(previewSlice(mean, dims), 11);
  assert.equal(previewSlice(new Float32Array(4 * 4 * 20), dims), 10);
});

test("the GIF encoder writes a looping GIF89a with one image per frame", async () => {
  const { encodeGif, lzw } = await import("../src/gif.js");
  const frames = [Uint8Array.from({ length: 12 }, (_, i) => i * 20), new Uint8Array(12).fill(255)];
  const gif = encodeGif({ width: 4, height: 3, frames });
  assert.equal(new TextDecoder().decode(gif.subarray(0, 6)), "GIF89a");
  assert.equal(gif[6] | (gif[7] << 8), 4);
  assert.equal(gif.at(-1), 0x3b);
  assert.equal(gif.filter((b, i) => b === 0x2c && gif[i - 8] === 0x21 && gif[i - 7] === 0xf9).length, 2);
  // Clear code first (256 in 9 bits: low byte 0, then bit 0 of the next byte set).
  const codes = lzw(Uint8Array.of(1, 1, 1, 1));
  assert.equal(codes[0], 0);
  assert.equal(codes[1] & 1, 1);
});

test("the preview leaves out the b0 volumes", async () => {
  const { previewVolumes } = await import("../src/before-after-gif.js");
  assert.deepEqual(previewVolumes([0, 1000, 5, 2000, 50, 51]), [1, 3, 5]);
});

test("the input summary: file, volumes and shells, acquisition, field source", async () => {
  const { inputSummary: summary } = await import("../src/pipeline.js");
  // Items keep non-breaking spaces; compare with ordinary ones.
  const inputSummary = (args) => summary(args).map((line) => line.replaceAll("\u00a0", " "));
  const timing = Array.from({ length: 60 }, (_, s) => s % 20);
  const adni = describeSeries({
    bvals: [...Array(13).fill(0), ...Array(6).fill(500), ...Array(48).fill(1000), ...Array(60).fill(2005)],
    sidecar: { PhaseEncodingDirection: "j", TotalReadoutTime: 0.0632499, MultibandAccelerationFactor: 3, SliceTiming: timing },
    dims: [96, 96, 60],
  });
  assert.deepEqual(inputSummary({ name: "a.nii.gz", series: adni, reverse: "a_rev.nii.gz" }), [
    "a.nii.gz",
    "127 vol: 13 b0 · b500×6 · b1000×48 · b2000×60",
    "PE j, 63 ms readout · multiband 3 · slice timing",
    "Reverse-PE b0: a_rev.nii.gz",
  ]);
  const clinical = describeSeries({ bvals: [...Array(5).fill(5), ...Array(30).fill(995)], sidecar: { PhaseEncodingDirection: "j-", TotalReadoutTime: 0.05 }, dims: [96, 96, 60] });
  assert.deepEqual(inputSummary({ name: "dwi.nii.gz", series: clinical }), ["dwi.nii.gz", "35 vol: 5 b0 · b1000×30", "PE j-, 50 ms readout"]);
  const dsi = describeSeries({ bvals: [0, ...Array.from({ length: 41 }, (_, k) => 800 + k * 105)], sidecar: {}, dims: [96, 96, 60] });
  assert.deepEqual(inputSummary({ name: "dsi.nii.gz", series: dsi, field: "topup_fieldcoef.nii.gz" }), [
    "dsi.nii.gz",
    "42 vol: 1 b0 · 41 DWI, b 800–5000",
    "PE: not in sidecar",
    "Field map: topup_fieldcoef.nii.gz",
  ]);
  const noReadout = describeSeries({ bvals: [0, ...Array(30).fill(1000)], sidecar: { PhaseEncodingDirection: "j" }, dims: [96, 96, 60] });
  assert.equal(inputSummary({ name: "x", series: noReadout, entered: { pe: "j-", readout: 0.05 } })[2], "PE j, 50 ms readout (set below)");
  assert.equal(inputSummary({ name: "x", series: dsi, entered: { pe: "j-", readout: 0.05 } })[2], "PE j-, 50 ms readout (set below)");
  assert.equal(inputSummary({ name: "x", series: clinical, entered: { multiband: 3 } })[2], "PE j-, 50 ms readout · multiband 3 (set below)");
  assert.equal(inputSummary({ name: "x", series: adni, entered: { multiband: 2 } })[2], "PE j, 63 ms readout · multiband 3 · slice timing");
});

test("the DWI series is the same for the grid check and the classification, whatever the read order", async () => {
  const { chooseDwi } = await import("../src/pipeline.js");
  const ap = { image: file("sub-01_dir-AP_dwi.nii.gz"), sidecar: { PhaseEncodingDirection: "j-" }, bval: file("a.bval"), bvec: file("a.bvec"), frames: 100 };
  const pa = { image: file("sub-01_dir-PA_dwi.nii.gz"), sidecar: { PhaseEncodingDirection: "j" }, bval: file("b.bval"), bvec: file("b.bvec"), frames: 100 };
  // Both series on one grid: each is on the other's grid, not on its own.
  const sameGrid = (entry, dwi) => entry !== dwi;
  for (const order of [[ap, pa], [pa, ap]]) {
    assert.equal(chooseDwi(order), ap);
    const found = classifyInputs(order, { sameGrid });
    assert.equal(found.dwi, ap);
    assert.equal(found.reverse, pa);
  }
  assert.equal(chooseDwi([{ ...ap, image: file("x_fieldmap.nii.gz") }]), null);
});

test("a field map is in Hz or rad/s, on the series' grid", () => {
  const dwi = { image: file("sub-01_dwi.nii.gz"), sidecar: { PhaseEncodingDirection: "j-" }, bval: file("a.bval"), bvec: file("a.bvec"), frames: 30, sameGrid: false };
  const map = (sidecar, sameGrid = true) => ({ image: file("sub-01_fieldmap.nii.gz"), sidecar, bval: null, bvec: null, frames: 1, sameGrid });
  assert.deepEqual(
    (({ kind, scale, units }) => ({ kind, scale, units }))(classifyInputs([dwi, map({ Units: "Hz" })]).field),
    { kind: "hz", scale: 1, units: "Hz" },
  );
  assert.equal(classifyInputs([dwi, map(null)]).field.units, "Hz");
  const radians = classifyInputs([dwi, map({ Units: "rad/s" })]).field;
  assert.equal(radians.units, "rad/s");
  assert.ok(Math.abs(radians.scale * 2 * Math.PI - 1) < 1e-15);
  // A rad/s map found by its sidecar alone.
  assert.equal(classifyInputs([dwi, { ...map({ Units: "rad/s" }), image: file("b0map.nii.gz") }]).field.kind, "hz");
  assert.throws(() => classifyInputs([dwi, map({ Units: "T" })]), /is in T; give a field map in Hz or rad\/s/);
  assert.throws(() => classifyInputs([dwi, map({ Units: "Hz" }, false)]), /not on the series' grid/);
});

test("a declared multiband factor that does not divide the slices can be entered instead", async () => {
  const { withMultiband } = await import("../src/pipeline.js");
  const bad = describeSeries({ bvals: [0, ...Array(30).fill(1000)], sidecar: { MultibandAccelerationFactor: 3 }, dims: [96, 96, 64] });
  assert.equal(bad.multibandKnown, false);
  assert.equal(bad.multiband, 1);
  assert.equal(withMultiband(bad, 4).multiband, 4);
  assert.throws(() => withMultiband(bad, 3), /The multiband factor 3 does not divide the 64 slices/);
  const timed = describeSeries({ bvals: [0, 1000], sidecar: { MultibandAccelerationFactor: 3, SliceTiming: [0, 0.5, 0, 0.5] }, dims: [96, 96, 4] });
  assert.equal(timed.multibandKnown, true);
  assert.equal(timed.multiband, 2);
});

test("an unsupported phase-encoding direction is refused when the series is read", () => {
  assert.throws(() => describeSeries({ bvals: [0, 1000], sidecar: { PhaseEncodingDirection: "k" }, dims: [96, 96, 60] }), /PhaseEncodingDirection is "k"; DWI Correct needs i, i-, j or j-/);
  assert.equal(describeSeries({ bvals: [0, 1000], sidecar: { PhaseEncodingDirection: "i-" }, dims: [96, 96, 60] }).phaseEncodingDirection, "i-");
});

test("the estimated field's sidecar gives Units Hz and the sign convention", async () => {
  const { fieldmapSidecar, preprocSidecar } = await import("../src/pipeline.js");
  const sidecar = fieldmapSidecar({ pe: "j-", readout: 0.05, reverse: "sub-01_dir-PA_epi.nii.gz", version: "0.0.1" });
  assert.equal(sidecar.Units, "Hz");
  assert.equal(sidecar.PhaseEncodingDirection, "j-");
  assert.equal(sidecar.TotalReadoutTime, 0.05);
  assert.match(sidecar.Description, /topup's sign convention/);
  assert.equal(outputNames("sub-01_dwi.nii.gz").fieldSidecar, "sub-01_fieldmap.json");
  const settings = { model: "gp", eddyCurrents: "quadratic", outliers: "sw", iterations: 5 };
  const converted = preprocSidecar({ input: {}, settings, args: [], field: "hz", fieldUnits: "rad/s, divided by 2π to Hz", threads: 1, seconds: 1, mask: "m", version: "v" });
  assert.equal(converted.DwicorrectSettings.SusceptibilityFieldUnits, "rad/s, divided by 2π to Hz");
  assert.equal("SusceptibilityFieldUnits" in preprocSidecar({ input: {}, settings, args: [], field: "none", threads: 1, seconds: 1, mask: "m", version: "v" }).DwicorrectSettings, false);
});

test("ignored reverse-PE image on a slightly tilted grid reports the reason in classifyInputs and inputSummary", async () => {
  const { inputSummary } = await import("../src/pipeline.js");
  const dims = [96, 96, 60];
  const a1 = [[2, 0, 0, -96], [0, 2, 0, -96], [0, 0, 2, -60], [0, 0, 0, 1]];
  const rad = (0.6 * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const a2 = [[2, 0, 0, -96], [0, 2 * c, -2 * s, -96], [0, 2 * s, 2 * c, -60], [0, 0, 0, 1]];
  const dwi = { image: file("ds001226_AP_dwi.nii.gz"), sidecar: { PhaseEncodingDirection: "j-" }, bval: file("a.bval"), bvec: file("a.bvec"), frames: 102, dims, affine: a1, sameGrid: true };
  const pa = { image: file("ds001226_PA_dwi.nii.gz"), sidecar: { PhaseEncodingDirection: "j" }, bval: file("p.bval"), bvec: file("p.bvec"), frames: 1, dims, affine: a2, sameGrid: false };
  const found = classifyInputs([dwi, pa]);
  assert.equal(found.reverse, null);
  assert.equal(found.ignoredDetails.length, 1);
  assert.equal(found.ignoredDetails[0].name, "ds001226_PA_dwi.nii.gz");
  assert.match(found.ignoredDetails[0].reason, /0\.6°/);
  assert.match(found.ignoredDetails[0].reason, /mm/);
  assert.match(describeGridDifference(pa, dwi), /resample/);

  const summarySeries = describeSeries({ bvals: [0, ...Array(30).fill(1000)], sidecar: { PhaseEncodingDirection: "j-", TotalReadoutTime: 0.05 }, dims });
  const lines = inputSummary({ name: "ds001226_AP_dwi.nii.gz", series: summarySeries, ignoredDetails: found.ignoredDetails });
  assert.match(lines[3], /ds001226_PA_dwi\.nii\.gz/);
  assert.match(lines[3], /0\.6°/);
});

test("assessCorrectionAlignment warns when volumes correlate poorly after correction and stays quiet when aligned", () => {
  const voxels = 64;
  const frames = 8;
  const bvals = [0, 1200, 1200, 1200, 1200, 1200, 1200, 1200];
  const mask = new Uint8Array(voxels).fill(1);
  const base = Float32Array.from({ length: voxels }, (_, i) => 50 + (i % 8) * 30 + Math.floor(i / 8) * 15);
  const shifted = Float32Array.from({ length: voxels }, (_, i) => base[(i + 17) % voxels]);

  const aligned = new Float32Array(voxels * frames);
  for (let v = 0; v < frames; v++) aligned.set(base, v * voxels);
  const goodSummary = Array.from({ length: frames }, (_, v) => ({ volume: v, rotationDegrees: [0, 0, 0] }));
  const clean = assessCorrectionAlignment({ before: aligned, after: aligned, voxels, frames, bvals, mask, summary: goodSummary });
  assert.deepEqual(clean.warnings, []);

  // Simulate a misaligned run where volumes 1-2 got pushed away from volumes 3-7.
  const misaligned = new Float32Array(voxels * frames);
  misaligned.set(base, 0);
  misaligned.set(shifted, 1 * voxels);
  misaligned.set(shifted, 2 * voxels);
  for (let v = 3; v < frames; v++) misaligned.set(base, v * voxels);
  const badSummary = Array.from({ length: frames }, (_, v) => ({ volume: v, rotationDegrees: [v < 3 ? 3.6 : 0.2, 0, 0] }));
  const flagged = assessCorrectionAlignment({ before: aligned, after: misaligned, voxels, frames, bvals, mask, summary: badSummary });
  assert.ok(flagged.warnings.length > 0, "expected residual misalignment warning");
  assert.match(flagged.warnings[0], /misalignment/i);
});

test("assessCorrectionAlignment uses the true median on even-sized shells and runOptionalCheck honors abort", async () => {
  assert.ok(Math.abs(medianOf([0.8, 0.8, 0.8, 0.9, 0.9, 0.9]) - 0.85) < 1e-12);
  assert.equal(medianOf([0.7, 0.85, 0.95]), 0.85);

  const voxels = 64;
  const frames = 7;
  const bvals = [0, 1200, 1200, 1200, 1200, 1200, 1200];
  const mask = new Uint8Array(voxels).fill(1);
  const a = Float32Array.from({ length: voxels }, (_, i) => Math.sin(i * 0.7) * 100 + 200);
  const b = Float32Array.from({ length: voxels }, (_, i) => a[i] + Math.cos(i * 1.9) * 115 + Math.sin(i * 3.1) * 40);
  const evenShell = new Float32Array(voxels * frames);
  evenShell.set(a, 0);
  for (let v = 1; v <= 3; v++) evenShell.set(a, v * voxels);
  for (let v = 4; v <= 6; v++) evenShell.set(b, v * voxels);
  const res = assessCorrectionAlignment({ before: evenShell, after: evenShell, voxels, frames, bvals, mask, summary: [] });
  assert.deepEqual(res.warnings, []);

  // Cancelling during the async diagnostic check must reject instead of publishing outputs.
  const controller = new AbortController();
  const warnings = [];
  await assert.rejects(
    runOptionalCheck(
      controller.signal,
      async () => {
        controller.abort(new DOMException("Cancelled", "AbortError"));
        return ["should-not-publish"];
      },
      (err) => warnings.push(err),
    ),
    { name: "AbortError" },
  );
  assert.deepEqual(warnings, []);

  // Non-abort failures log one warning and return [] so finished outputs are kept.
  const kept = await runOptionalCheck(
    new AbortController().signal,
    async () => { throw new RangeError("out of memory"); },
    (err) => warnings.push(err.message),
  );
  assert.deepEqual(kept, []);
  assert.deepEqual(warnings, ["out of memory"]);
});
