import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PREPROCESS_CHECK_FAILED,
  PREPROCESS_FIRST,
  REFERENCE_VERSION,
  browserRunReadiness,
  browserWorkerCount,
  cleanslideLine,
  cleanslideRecord,
  cleanslideWorkingUm,
  engineSettings,
  exportMetaFor,
  outputNames,
  preparedHint,
  preparedSummary,
  progressOf,
  resolveSectionId,
  runLog,
  stageLine,
} from "../src/browser-run.js";

const file = (name) => ({ name });

function complete(overrides = {}) {
  return {
    mri: file("sub-01_T1w.nii.gz"),
    histology: file("sub-01_sample-A_stain-HE_desc-clean_BF.tif"),
    brainMask: file("sub-01_desc-brain_mask.nii.gz"),
    tissueMask: file("sub-01_sample-A_stain-HE_desc-tissue_mask.tif"),
    cleanslide: false,
    threshold: "240",
    profile: "default",
    ransacSampleSize: "3",
    pixelSize: { text: "4" },
    orientation: "coronal",
    rotation: "0",
    flip: "x",
    ...overrides,
  };
}

test("a cleaned TIFF section with its mask, mounting and pixel size can run in the browser", () => {
  assert.deepEqual(browserRunReadiness(complete()), { ready: true, blocker: false, reason: null, prepares: false });
});

test("pixel size and mounting are never defaulted for the in-browser run either", () => {
  for (const missing of [{ pixelSize: { text: "" } }, { pixelSize: { text: "abc" } }, { orientation: "" }, { rotation: "" }, { flip: null }]) {
    const readiness = browserRunReadiness(complete(missing));
    assert.equal(readiness.ready, false);
    assert.equal(readiness.blocker, false, "the export's own message already names it");
    assert.ok(readiness.reason);
  }
});

test("a raw TIFF or PNG slide (--cleanslide) runs in the browser without a tissue mask", () => {
  for (const name of ["sub-01_sample-A_stain-HE_BF.tif", "slide.png"]) {
    assert.deepEqual(browserRunReadiness(complete({ cleanslide: true, tissueMask: null, histology: file(name) })), { ready: true, blocker: false, reason: null, prepares: false });
  }
  // A JPEG cannot go to cleanslide at all: the export's own message names it.
  const jpeg = browserRunReadiness(complete({ cleanslide: true, tissueMask: null, histology: file("slide.jpg") }));
  assert.equal(jpeg.ready, false);
  assert.equal(jpeg.blocker, false);
  // cleanslide needs square pixels and a valid threshold, as the export does.
  assert.equal(browserRunReadiness(complete({ cleanslide: true, tissueMask: null, pixelSize: { text: "4, 5" } })).ready, false);
  assert.equal(browserRunReadiness(complete({ cleanslide: true, tissueMask: null, threshold: "300" })).ready, false);
});

test("cleaned PNG/JPEG inputs are left to the exported command; every rotation runs here", () => {
  const png = browserRunReadiness(complete({ histology: file("section.png"), tissueMask: file("mask.png") }));
  assert.equal(png.ready, false);
  assert.equal(png.blocker, true);
  assert.match(png.reason, /TIFF/);
  for (const rotation of ["90", "-90", "180", "30", "-12.5", "360"]) {
    assert.equal(browserRunReadiness(complete({ rotation })).ready, true, rotation);
  }
});

test("every in-browser message fits the sidebar's 90 characters", () => {
  for (const form of [complete({ histology: file("s.png"), tissueMask: file("m.png") })]) {
    assert.ok(browserRunReadiness(form).reason.length <= 90);
  }
});

test("cleanslide works at 20 µm or the slide's own coarser pixel", () => {
  assert.equal(cleanslideWorkingUm(4), 20);
  assert.equal(cleanslideWorkingUm(0.25), 20);
  assert.equal(cleanslideWorkingUm(3), 18);
  assert.equal(cleanslideWorkingUm(7), 14);
  assert.equal(cleanslideWorkingUm(20), 20);
  assert.equal(cleanslideWorkingUm(32), 32);
});

test("engine settings carry cleanslide's threshold with --cleanslide", () => {
  assert.equal(engineSettings(complete()).cleanslide, undefined);
  assert.deepEqual(engineSettings(complete({ cleanslide: true, tissueMask: null, threshold: "235" })).cleanslide, { backgroundThreshold: 235, maxWorkingUm: 20 });
  assert.deepEqual(engineSettings(complete({ cleanslide: true, tissueMask: null, threshold: "auto" })).cleanslide, { backgroundThreshold: "auto", maxWorkingUm: 20 });
  assert.equal(engineSettings(complete({ rotation: "-90" })).mounting.rotationDeg, -90);
});

test("engine settings come from the form as entered", () => {
  assert.deepEqual(engineSettings(complete()), {
    pixelSizeUm: [4, 4],
    mounting: { orientation: "coronal", rotationDeg: 0, flip: "x" },
    ransacSampleSize: 3,
    profile: "default",
  });
  assert.deepEqual(engineSettings(complete({ pixelSize: { text: "4 5" }, flip: "", ransacSampleSize: "" })).pixelSizeUm, [4, 5]);
  assert.equal(engineSettings(complete({ ransacSampleSize: "" })).ransacSampleSize, 5);
});

test("grid labels: histo2mri bids for BIDS cleanslide derivatives, register otherwise", () => {
  const sidecar = { PixelSize: [4, 4], Measurements: { crop_origin_xy: [2562.0, 1103.0], source_shape_hw: [11861, 14630] } };
  assert.deepEqual(exportMetaFor("sub-NBEX919_sample-P2306_stain-HE_desc-clean_BF.tif", "sub-NBEX919_T1w.nii.gz", sidecar), {
    histoSource: "sub-NBEX919_sample-P2306_stain-HE_desc-clean_BF.tif",
    mriSource: "sub-NBEX919_T1w.nii.gz",
    subjectId: "sub-NBEX919",
    sample: "sample-P2306",
    stain: "HE",
    sectionId: "sub-NBEX919_sample-P2306_stain-HE",
    cropOriginXy: [2562, 1103],
    sourceShapeHw: [11861, 14630],
    labels: "histo2mri bids",
  });
  assert.deepEqual(exportMetaFor("my section.tiff", "t1.nii", null), {
    histoSource: "my section.tiff",
    mriSource: "t1.nii",
    sectionId: "my section",
    cropOriginXy: null,
    sourceShapeHw: null,
    labels: "histo2mri register",
  });
});

test("output section ID prefers grid metadata, then a named compute grid, then the slide", () => {
  const histologyFileName = "sub-01_sample-A_stain-HE_desc-clean_BF.tif";
  const gridFileName = "original_transform_grid.npz";
  assert.equal(resolveSectionId({ gridSectionId: " real ", gridFileName, histologyFileName }), "real");
  assert.equal(resolveSectionId({ gridSectionId: "section", gridFileName, histologyFileName }), "original");
  assert.equal(resolveSectionId({ gridSectionId: " ", gridFileName: "slide_TRANSFORM_GRID.NPZ" }), "slide");
  assert.equal(resolveSectionId({ gridSectionId: "section", gridFileName: "section_transform_grid.npz", histologyFileName }), "sub-01_sample-A_stain-HE");
  assert.equal(resolveSectionId({ histologyFileName }), "sub-01_sample-A_stain-HE");
  assert.equal(resolveSectionId({ gridSectionId: "section", gridFileName: "other.npz" }), "section");
  assert.equal(resolveSectionId({}), "");
});

test("output names follow histo2mri's _transform_grid.npz", () => {
  assert.deepEqual(outputNames("sub-01_sample-A_stain-HE"), { grid: "sub-01_sample-A_stain-HE_transform_grid.npz", log: "sub-01_sample-A_stain-HE_browser_run_log.json" });
  assert.equal(outputNames("my section").grid, "my_section_transform_grid.npz");
});

test("worker count: one per spare core, 1 to 8", () => {
  assert.equal(browserWorkerCount(undefined), 1);
  assert.equal(browserWorkerCount(1), 1);
  assert.equal(browserWorkerCount(4), 3);
  assert.equal(browserWorkerCount(64), 8);
});

test("progress moves forward through the stages", () => {
  const events = [
    { type: "stage", stage: "1A", state: "start" },
    { type: "progress", stage: "1A", fraction: 0.5 },
    { type: "stage", stage: "1A", state: "done", seconds: 1 },
    { type: "progress", stage: "1B", pass: "scale", fraction: 0.5 },
    { type: "stage", stage: "1C", state: "done", seconds: 0.1 },
    { type: "progress", stage: "1D", fraction: 0.5, level: 1 },
    { type: "stage", stage: "export", state: "done", seconds: 0.1 },
  ];
  const shown = events.map(progressOf);
  for (let i = 1; i < shown.length; i++) assert.ok(shown[i].fraction >= shown[i - 1].fraction);
  assert.equal(shown.at(-1).fraction, 1);
  assert.match(shown[3].text, /\(step 1B\), scale pass/);
  assert.match(shown[5].text, /level 1/);
  assert.equal(progressOf({ type: "stage", stage: "other" }), null);
});

test("the run log records what a container run is compared on", () => {
  const out = {
    stage2: { best_scale: 1.2, best_score: 0.97, scale_scores: [0.9, 0.97], chosen: [64, 32, 4], ranking: [], z_center: 248, fine_z: [188, 308], n_fine: 30, n_clean: 11, clean: [] },
    stage3: { tilt_deg: 4.36, canvas: { hc: 177, wc: 189 }, inplane_kept: [11, 11], adaptive_thresh: 3, clamp_vox: 8, folds: [0], warnings: [] },
    stage4: { fold_pct: 0.107, n_calls: 1, blocks: [] },
    timings: { "1A": 3, "1B": 8, "1C": 0.1, "1D": 10, export: 0.02, total: 21.1 },
    memory: { workers: 4, mainWasmBytes: 7e8, workerWasmBytesMax: 5e7 },
    transformGrid: new ArrayBuffer(10),
  };
  const meta = exportMetaFor("sub-01_sample-A_stain-HE_desc-clean_BF.tif", "sub-01_T1w.nii.gz", null);
  const record = runLog({ app: { id: "histo2mri" }, engine: { reference: "0.2.0", engine: "0.1.0" }, form: complete(), exportMeta: meta, out, gridName: "g.npz", gridSha256: "ab", workers: 4, environment: {}, memory: {}, inputs: {} });
  assert.equal(record.reference.histo2mri, `v${REFERENCE_VERSION}`);
  assert.equal(record.results.scale.chosen, 1.2);
  assert.deepEqual([record.results.patchConfig.patch, record.results.patchConfig.histologyStride, record.results.patchConfig.mriStride], [64, 32, 4]);
  assert.equal(record.results.zCenter, 248);
  assert.equal(record.results.matches.clean, 11);
  assert.equal(record.results.plane.tiltDeg, 4.36);
  assert.equal(record.results.refinement.foldingPct, 0.107);
  assert.equal(record.timingsSeconds.total, 21.1);
  assert.equal(record.workers, 4);
  assert.equal(record.settings.mirrored, true);
  assert.equal(record.settings.labels, "histo2mri bids");
  assert.equal(JSON.parse(JSON.stringify(record)).exportMeta.labels, undefined);
});

test("a raw-slide run shows cleanslide first, at its working pixel size", () => {
  const events = [
    { type: "stage", stage: "cleanslide", state: "start" },
    { type: "progress", stage: "cleanslide", fraction: 0.5 },
    { type: "stage", stage: "cleanslide", state: "done", seconds: 4 },
    { type: "stage", stage: "1A", state: "start" },
    { type: "progress", stage: "1B", pass: "scale", fraction: 0.5 },
    { type: "progress", stage: "1D", fraction: 0.5, level: 1 },
    { type: "stage", stage: "export", state: "done", seconds: 0.1 },
  ];
  const shown = events.map((event) => progressOf(event, { workingUm: 20 }));
  for (let i = 1; i < shown.length; i++) assert.ok(shown[i].fraction >= shown[i - 1].fraction);
  assert.equal(shown[0].fraction, 0);
  assert.equal(shown[0].text, "Cleaning the slide at 20 µm (cleanslide)");
  assert.equal(shown.at(-1).fraction, 1);
  // Without a working pixel size (a cleaned-slide run) there is no cleanslide stage.
  assert.equal(progressOf({ type: "stage", stage: "cleanslide", state: "start" }), null);
  assert.equal(stageLine("cleanslide", 4.256), "cleanslide done in 4.26 s");
});

const CLEANSLIDE_INFO = {
  info: { background_threshold: 235, background_threshold_estimated: false, mask_area_mm2: 1102.42, crop_origin_xy: [512, 138], source_shape_hw: [2372, 2926] },
  factor: 5,
  raw_pixel_size_um: 4,
  working_pixel_size_um: 20,
  raw_shape_hw: [11861, 14630],
  raw_crop_origin_xy: [2560, 690],
  clean_shape_hw: [1932, 2158],
};

test("the run log records cleanslide's settings, crop on the raw slide and time", () => {
  const out = {
    cleanslide: CLEANSLIDE_INFO,
    stage2: { best_scale: 1.2, best_score: 0.97, scale_scores: [], chosen: [64, 32, 4], ranking: [], z_center: 248, fine_z: [188, 308], n_fine: 30, n_clean: 11, clean: [] },
    stage3: { tilt_deg: 4.36, canvas: { hc: 177, wc: 189 }, inplane_kept: [11, 11], adaptive_thresh: 3, clamp_vox: 8, folds: [0], warnings: [] },
    stage4: { fold_pct: 0, n_calls: 1, blocks: [] },
    timings: { cleanslide: 4.2, "1A": 0.5, "1B": 8, "1C": 0.1, "1D": 10, export: 0.02, total: 22.8 },
    memory: {},
    transformGrid: new ArrayBuffer(10),
  };
  const form = complete({ cleanslide: true, tissueMask: null, threshold: "235", histology: file("sub-01_sample-A_stain-HE_BF.tif") });
  const meta = exportMetaFor(form.histology.name, "sub-01_T1w.nii.gz", null);
  const record = runLog({ app: {}, engine: {}, form, exportMeta: meta, out, gridName: "g.npz", gridSha256: "ab", workers: 4, environment: {}, memory: {}, inputs: {} });
  assert.deepEqual(
    { ...record.cleanslide, measurements: undefined },
    {
      enabled: true, version: "0.2.0", backgroundThreshold: 235, backgroundThresholdRequested: 235, inputPixelSizeUm: 4, workingPixelSizeUm: 20, boxFactor: 5,
      cropOriginXy: [2560, 690], sourceShapeHw: [11861, 14630], cleanShapeHw: [1932, 2158], measurements: undefined, elapsedSec: 4.2,
    },
  );
  assert.deepEqual([record.exportMeta.cropOriginXy, record.exportMeta.sourceShapeHw], [[2560, 690], [11861, 14630]]);
  assert.equal(record.settings.cleanslide.backgroundThreshold, 235);
  const plain = runLog({ app: {}, engine: {}, form: complete(), exportMeta: exportMetaFor("a.tif", "t.nii", null), out: { ...out, cleanslide: null }, gridName: "g", gridSha256: "", workers: 1, environment: {}, memory: {}, inputs: {} });
  assert.deepEqual(plain.cleanslide, { enabled: false });
  assert.deepEqual(cleanslideRecord({ pixelSizeUm: [4, 4] }, null, null), { enabled: false });
});

test("the technical log line summarises cleanslide's result", () => {
  assert.equal(
    cleanslideLine(CLEANSLIDE_INFO),
    "cleanslide: 14630×11861 at 4 µm → 20 µm (box 5), threshold 235, tissue 1102.4 mm², crop 2158×1932 at raw 2560,690",
  );
});

test("selected BIDS entities and cleaned crop reach the browser's export metadata", () => {
  const section = { subject: "sub-B", sample: "4", stain: "HE", id: "sub-B_sample-4_stain-HE" };
  const measurements = { crop_origin_xy: [23, 45], source_shape_hw: [500, 300] };
  const meta = exportMetaFor("sub-B_sample-4_desc-clean_BF.tif", "sub-B_T1w.nii", { Measurements: measurements }, section);
  assert.deepEqual(meta.cropOriginXy, [23, 45]);
  assert.deepEqual(meta.sourceShapeHw, [500, 300]);
  assert.equal(meta.sectionId, section.id);
  assert.equal(meta.stain, section.stain);
  assert.equal(exportMetaFor("raw.tif", "t1.nii", null, section).cropOriginXy, null);
});

test("what the app itself says about MRI preparation fits a visible hint", () => {
  // The failed check carries the error in an info icon's tooltip, " i" in the visible text.
  assert.ok(PREPROCESS_CHECK_FAILED.length + " i".length <= 90, `${PREPROCESS_CHECK_FAILED.length} characters`);
  assert.match(PREPROCESS_CHECK_FAILED, /Run on compute server or Export CLI/);
  const sidecar = { Measurements: { final_size: [1024, 1024, 1024], final_spacing_mm: [0.05012, 0.05012, 0.05012], brain_mask_cm3: 12345.67 } };
  assert.equal(preparedSummary({ sidecar }), "Prepared MRI: 1024×1024×1024 voxels at 0.0501×0.0501×0.0501 mm · mask 12345.7 cm³");
  const simulated = preparedSummary({ sidecar, simulated: true });
  assert.match(simulated, /^Simulated MRI: 1024×/);
  assert.ok(simulated.length <= 90, `${simulated.length} characters`);
  // Without a sidecar: the geometry of the file itself.
  assert.equal(preparedSummary({ sidecar: null, mri: { dims: [24, 28, 20], header: { voxelSize: [-1, 1, 1.5] } } }), "Prepared MRI: 24×28×20 voxels at 1×1×1.5 mm");
  // Every voxel is counted, however many there are.
  assert.match(preparedSummary({ sidecar: { Measurements: { final_size: [12345, 24, 28], final_spacing_mm: [1, 1, 1] } } }), /: 12345×24×28 voxels/);
});

test("a prepared MRI's hint keeps to 90 characters whatever its header says, with the measurements in its detail", () => {
  const usual = { sidecar: { Measurements: { final_size: [256, 256, 256], final_spacing_mm: [0.7, 0.7, 0.7], brain_mask_cm3: 1234.5 } } };
  assert.deepEqual(preparedHint(usual), { text: preparedSummary(usual) });
  const unusual = [
    { final_size: [24, 28, 20], final_spacing_mm: [1e6, 1e6, 1e6], brain_mask_cm3: 1.344e19 },
    { final_size: [1024, 1024, 1024], final_spacing_mm: [0.00000123, 0.00000123, 0.00000123], brain_mask_cm3: 12345.67 },
    { final_size: [1024, 1024, 1024], final_spacing_mm: [1e10, 1e10, 1e10], brain_mask_cm3: 1e12 },
  ];
  for (const Measurements of unusual) {
    for (const simulated of [false, true]) {
      const entry = { sidecar: { Measurements }, simulated };
      const { text, detail } = preparedHint(entry);
      assert.ok(preparedSummary(entry).length > 90);
      assert.ok(`${text} i`.length <= 90, text);
      assert.match(text, simulated ? /^Simulated MRI/ : /^Prepared MRI/);
      assert.equal(detail, preparedSummary(entry));
    }
  }
});

test("with --preprocess-mri the browser registers a prepared MRI, or prepares it first when it can", () => {
  const raw = complete({ preprocessMri: true, brainMask: null });
  // Not yet checked: waits, and says so.
  assert.deepEqual(browserRunReadiness(raw), { ready: false, blocker: true, reason: PREPROCESS_FIRST, detail: null, prepares: false });
  assert.ok(PREPROCESS_FIRST.length <= 90);
  // Prepared already (in this browser or on a compute server): registers it.
  assert.deepEqual(browserRunReadiness({ ...raw, preparedMri: true }), { ready: true, blocker: false, reason: null, prepares: false });
  assert.deepEqual(browserRunReadiness({ ...raw, preparedMri: true, browserPreprocess: { ok: false, reason: "No WebGPU." } }), { ready: true, blocker: false, reason: null, prepares: false });
  // This browser can prepare it: the run prepares it first.
  assert.deepEqual(browserRunReadiness({ ...raw, browserPreprocess: { ok: true, reason: null } }), { ready: true, blocker: false, reason: null, prepares: true });
  assert.equal(browserRunReadiness({ ...raw, cleanslide: true, tissueMask: null, browserPreprocess: { ok: true } }).prepares, true);
  // It cannot: the preflight's own reason, which names the other routes.
  const reason = "This browser has no WebGPU for preprocessing. Use Run on compute server or Export CLI.";
  assert.deepEqual(browserRunReadiness({ ...raw, browserPreprocess: { ok: false, reason, detail: "Why." } }), { ready: false, blocker: true, reason, detail: "Why.", prepares: false });
  // The form's own errors come first.
  assert.equal(browserRunReadiness({ ...raw, pixelSize: { text: "" } }).blocker, false);
  assert.equal(browserRunReadiness({ ...raw, pixelSize: { text: "" }, browserPreprocess: { ok: true } }).ready, false);
});
