// The remote histo2mri job (src/remote-spec.js): spec validation, the argv the compute server
// runs, the progress mapping, and the container pin shared with the Rust server, the registry
// and the protocol document.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  HISTO2MRI_IMAGE,
  HISTO2MRI_STEPS,
  HISTO2MRI_VERSION,
  histo2mriArgv,
  histo2mriOutputs,
  isTiff,
  parseHisto2mriLogLine,
  validateHisto2mriSpec,
} from "../src/remote-spec.js";

const REPO = new URL("../../../", import.meta.url);
const readText = (relPath) => readFileSync(new URL(relPath, REPO), "utf8");
const PARTS = ["mri", "mri_mask", "histo", "histo_mask"];
const FILES = { mri: "mri.nii.gz", mri_mask: "mri_mask.nii", histo: "histo.tif", histo_mask: "histo_mask.tif" };
const spec = (options = {}) => ({
  tool: "histo2mri",
  command: "register",
  options: { orientation: "coronal", pixelSizeUm: 4, rotation: 90, flip: "none", ...options },
});

test("a cleaned section maps to the documented command line", () => {
  const validated = validateHisto2mriSpec(spec({ flip: "xy", rotation: -90.5, profile: "he-cblock", ransacSampleSize: 3 }), PARTS);
  assert.equal(
    histo2mriArgv(validated, FILES).join(" "),
    "histo2mri register --histo /job/in/histo.tif --histo-mask /job/in/histo_mask.tif --mri /job/in/mri.nii.gz "
      + "--mri-mask /job/in/mri_mask.nii -o /job/out/section --orientation coronal --histo-pixel-size 4 --rotation -90.5 "
      + "--flip xy --profile he-cblock --ransac-sample-size 3 --save-roi-qc --verbose",
  );
  assert.ok(histo2mriOutputs(validated).every(({ name }) => !/cleanslide|clean_BF|tissue_mask/.test(name)));
  assert.equal(histo2mriOutputs(validated)[0].writtenAs, "section_transform_grid.npz");
});

test("cleanslide takes the raw slide alone", () => {
  const validated = validateHisto2mriSpec(spec({ cleanslide: true, backgroundThreshold: 200, pixelSizeUm: [0.5, 0.5], rotation: -0 }), ["mri", "mri_mask", "histo"]);
  const argv = histo2mriArgv(validated, FILES).join(" ");
  assert.match(argv, /--histo-pixel-size 0\.5 0\.5 --rotation 0 --cleanslide --cleanslide-background-threshold 200 --save-roi-qc --verbose$/);
  assert.doesNotMatch(argv, /--histo-mask|--flip/);
  assert.ok(histo2mriOutputs(validated).some((output) => output.name === "clean_BF.tif"));
  assert.throws(() => validateHisto2mriSpec(spec({ cleanslide: true }), PARTS), /histo_mask/);
  assert.throws(() => validateHisto2mriSpec(spec({ cleanslide: true, pixelSizeUm: [4, 5] }), ["mri", "mri_mask", "histo"]), /square/);
});

test("the output table names each stage once, preferring stage names over legacy aliases", () => {
  const outputs = histo2mriOutputs(spec({ cleanslide: true }));
  assert.deepEqual(outputs.filter((output) => output.required).map((output) => output.name), ["transform_grid.npz", "log.txt"]);
  const pngs = outputs.filter((output) => output.contentType === "image/png");
  assert.deepEqual(pngs.map(({ name, legacy }) => [name, legacy]), [
    ["qc_00_cleanslide_stages.png", "section_cleanslide_qc.png"],
    ["cleanslide_outputs.png", null],
    ["qc_01_preprocessed_inputs.png", null],
    ["qc_02_patch_matches.png", "section_roi_pairs.png"],
    ["qc_03_roi_plane_3d.png", "section_roi_3d.png"],
    ["qc_04_roi_support.png", "section_roi_support.png"],
    ["qc_05_initial_surface.png", null],
    ["qc_06_refined_sheet.png", "section_histo_in_mri_space_all.png"],
    ["qc_07_sheet_in_mri_volume.png", "section_histo_in_mri_volume.png"],
    ["qc_08_mri_on_histology.png", "section_mri_on_histo_all.png"],
    ["qc_09_mri_on_histology_rgb.png", "section_mri_on_histo_rgb.png"],
    ["histo_in_mri_space.png", null],
    ["mri_on_histo.png", null],
  ]);
  for (const output of pngs) assert.equal(output.writtenAs, `section_${output.name}`);
});

test("pixel size and mounting are required and nothing else is accepted", () => {
  const invalid = [
    { orientation: "oblique" }, { orientation: undefined }, { flip: "" }, { flip: undefined }, { flip: "yx" },
    { rotation: undefined }, { rotation: 361 }, { rotation: "90" }, { pixelSizeUm: undefined }, { pixelSizeUm: 0 },
    { pixelSizeUm: 20000 }, { pixelSizeUm: [4] }, { pixelSizeUm: [4, 5, 6] }, { pixelSizeUm: "4" },
    { cleanslide: "yes" }, { backgroundThreshold: "auto" }, { profile: "fast" }, { ransacSampleSize: 2 },
    { ransacSampleSize: 3.5 }, { ransacSampleSize: 101 }, { device: "cuda:0" },
  ];
  for (const options of invalid) {
    assert.throws(() => validateHisto2mriSpec(JSON.parse(JSON.stringify(spec(options))), PARTS), undefined, JSON.stringify(options));
  }
  assert.throws(() => validateHisto2mriSpec({ ...spec(), argv: ["x"] }, PARTS), /argv/);
  assert.throws(() => validateHisto2mriSpec({ ...spec(), command: "bids" }, PARTS), /register/);
  assert.throws(() => validateHisto2mriSpec(spec(), [...PARTS, "stack-0"]), /stack-0/);
  assert.throws(() => validateHisto2mriSpec(spec(), ["mri", "histo", "histo_mask"]), /mri_mask/);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  assert.throws(() => validateHisto2mriSpec(spec(), PARTS, { histo: png }), /TIFF/);
});

test("TIFF and BigTIFF magic in both byte orders", () => {
  for (const magic of [[0x49, 0x49, 0x2a, 0], [0x4d, 0x4d, 0, 0x2a], [0x49, 0x49, 0x2b, 0], [0x4d, 0x4d, 0, 0x2b]]) {
    assert.ok(isTiff(new Uint8Array(magic)));
  }
  assert.ok(!isTiff(new Uint8Array([0x4d, 0x4d, 0x2a, 0])));
  assert.ok(!isTiff(new Uint8Array([0x49, 0x49])));
});

test("progress follows histo2mri's console lines and never needs state", () => {
  const plain = { options: {} };
  const clean = { options: { cleanslide: true } };
  assert.deepEqual(parseHisto2mriLogLine(plain, "section ... RUNNING").progress, [0.01, "Starting"]);
  assert.deepEqual(parseHisto2mriLogLine(clean, "section ... RUNNING").progress, [0.01, "Cleaning with cleanslide"]);
  assert.deepEqual(parseHisto2mriLogLine(clean, "section ... cleaned with cleanslide (QC: a.png)").progress, [0.1, "Cleaned with cleanslide"]);
  const fractions = HISTO2MRI_STEPS.map((step, index) => parseHisto2mriLogLine(plain, `2026-12-14 10:00:00 [INFO] [${index + 1}/19] ${step}`).progress);
  assert.deepEqual(fractions[0], [0.02, HISTO2MRI_STEPS[0]]);
  assert.ok(fractions.every((value, index) => index === 0 || value[0] > fractions[index - 1][0]));
  assert.ok(Math.abs(fractions[18][0] - (0.02 + (0.95 * 18) / 19)) < 1e-12);
  assert.deepEqual(parseHisto2mriLogLine(plain, "section ... DONE (profile=default, n_matches=1)").progress, [1, "Finished"]);
  for (const line of ["[0/19] x", "[20/19] x", "[3/19]", "    DEBUG histo2mri.refine: [refine] it=0100/0600 loss=1"]) {
    assert.equal(parseHisto2mriLogLine(plain, line).progress, null, line);
  }
  assert.equal(parseHisto2mriLogLine(plain, "    WARNING histo2mri.pipeline: tilt").level, "warning");
  assert.equal(parseHisto2mriLogLine(plain, "Traceback (most recent call last):").level, "error");
  assert.equal(parseHisto2mriLogLine(plain, "section ... FAILED (ValueError: x)").level, "error");
  assert.equal(parseHisto2mriLogLine(plain, "    DEBUG histo2mri.matching: reprojection error 2").level, "info");
  assert.equal(parseHisto2mriLogLine(plain, "2026-12-14 10:00:00 [WARNING] SIMULATED").level, "warning");
});

test("the container pin agrees with the Rust server, the registry and the protocol document", () => {
  const rust = readText("exes/compute-server/src/tools/histo2mri/mod.rs");
  assert.equal(rust.match(/pub const IMAGE: &str =\s*"([^"]+)"/)[1], HISTO2MRI_IMAGE);
  assert.equal(rust.match(/pub const VERSION: &str = "([^"]+)"/)[1], HISTO2MRI_VERSION);
  const steps = [...rust.slice(rust.indexOf("pub const STEPS")).matchAll(/^\s+"([^"]+)",$/gm)].slice(0, 19).map((m) => m[1]);
  assert.deepEqual(steps, HISTO2MRI_STEPS);
  const entry = JSON.parse(readText("registry/neurocontainers.json")).containers.histo2mri;
  assert.equal(entry.image, HISTO2MRI_IMAGE);
  assert.equal(entry.version, HISTO2MRI_VERSION);
  assert.equal(entry.image.split("@")[1], entry.digest);
  assert.match(readText("docs/architecture/remote-compute-protocol.md"), new RegExp(HISTO2MRI_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
