import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRun,
  commandText,
  parseBackgroundThreshold,
  parsePixelSize,
  parseRansacSampleSize,
  parseRotation,
  pixelSizeFromTiff,
  pixelSizeText,
  shellQuote,
  validate,
} from "../src/spec.js";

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
    pixelSize: { text: "4" },
    orientation: "coronal",
    rotation: "30",
    flip: "x",
    ...overrides,
  };
}

test("a complete section is ready", () => {
  assert.deepEqual(validate(complete()), { errors: {}, ready: true });
});

test("nothing about the mounting or pixel size is defaulted", () => {
  const { errors, ready } = validate(complete({ orientation: "", rotation: "", flip: null, pixelSize: { text: "" } }));
  assert.equal(ready, false);
  assert.deepEqual(Object.keys(errors).sort(), ["flip", "orientation", "pixelSize", "rotation"]);
});

test("a filled-in pixel size is used as it is; an empty or invalid one blocks the run", () => {
  assert.equal(validate(complete({ pixelSize: { text: "4" } })).ready, true);
  for (const text of ["", "  ", undefined]) {
    assert.match(validate(complete({ pixelSize: { text } })).errors.pixelSize, /Enter the pixel size \(µm\)/);
  }
  assert.equal(validate(complete({ pixelSize: undefined })).ready, false);
  assert.match(validate(complete({ pixelSize: { text: "0" } })).errors.pixelSize, /positive/);
  assert.match(validate(complete({ pixelSize: { text: "-4" } })).errors.pixelSize, /positive/);
});

test("the flip None is a choice, distinct from not set", () => {
  assert.equal(validate(complete({ flip: "" })).ready, true);
  assert.ok(validate(complete({ flip: null })).errors.flip);
  assert.ok(validate(complete({ flip: "z" })).errors.flip);
});

test("required files and their formats", () => {
  const { errors } = validate(complete({ mri: file("t1.mgz"), histology: null, brainMask: null, tissueMask: null }));
  assert.match(errors.mri, /t1\.mgz/);
  assert.ok(errors.histology && errors.brainMask && errors.tissueMask);
});

test("cleanslide makes the tissue mask, needs a TIFF or PNG slide and square pixels", () => {
  assert.equal(validate(complete({ cleanslide: true, tissueMask: null })).ready, true);
  assert.ok(validate(complete({ cleanslide: true, histology: file("slide.jpg") })).errors.histology);
  assert.equal(validate(complete({ cleanslide: false, histology: file("slide.jpg") })).ready, true);
  assert.match(validate(complete({ cleanslide: true, pixelSize: { text: "4 5" } })).errors.pixelSize, /square/);
  assert.equal(validate(complete({ cleanslide: false, pixelSize: { text: "4 5" } })).ready, true);
  assert.ok(validate(complete({ cleanslide: true, threshold: "300" })).errors.threshold);
});

test("pixel size parsing", () => {
  assert.deepEqual(parsePixelSize("4"), { values: [4] });
  assert.deepEqual(parsePixelSize("4, 5"), { values: [4, 5] });
  assert.deepEqual(parsePixelSize("4 × 5"), { values: [4, 5] });
  assert.deepEqual(parsePixelSize("4 4"), { values: [4] });
  assert.ok(parsePixelSize("").error);
  assert.ok(parsePixelSize("0").error);
  assert.ok(parsePixelSize("-1").error);
  assert.ok(parsePixelSize("1 2 3").error);
  assert.equal(pixelSizeText(4), "4");
  assert.equal(pixelSizeText(4, 5), "4 5");
  assert.equal(pixelSizeText(84.66666666), "84.6667");
});

test("OME and ImageJ TIFFs are exact; plain TIFF tags are only a hint; none gives nothing", () => {
  const ome = pixelSizeFromTiff({ pixelSize: { x: 0.5, y: 0.5 }, declaredSpacing: { x: 0.5, y: 0.5, unit: "µm" }, kind: "ome" });
  assert.deepEqual(ome, { exact: { x: 0.5, y: 0.5, source: "OME-TIFF metadata" }, hint: null });
  const plain = pixelSizeFromTiff({ pixelSize: null, declaredSpacing: { x: 1 / 300, y: 1 / 300, z: null, unit: "inch" }, kind: "baseline" });
  assert.equal(plain.exact, null);
  assert.ok(Math.abs(plain.hint.x - 84.6667) < 1e-3);
  assert.equal(plain.hint.text, "File tags suggest ≈ 84.67 µm (300 dpi)");
  const cm = pixelSizeFromTiff({ pixelSize: null, declaredSpacing: { x: 0.0004, y: 0.0004, unit: "centimeter" } });
  assert.ok(Math.abs(cm.hint.x - 4) < 1e-9);
  assert.deepEqual(pixelSizeFromTiff({ pixelSize: null, declaredSpacing: null }), { exact: null, hint: null });
  assert.deepEqual(pixelSizeFromTiff({ pixelSize: null, declaredSpacing: { x: 1, y: 1, unit: null } }), { exact: null, hint: null });
});

test("rotation and threshold parsing", () => {
  assert.deepEqual(parseRotation("270"), { value: -90 });
  assert.ok(parseRotation("").error);
  assert.ok(parseRotation("abc").error);
  assert.deepEqual(parseBackgroundThreshold("auto"), { value: "auto" });
  assert.deepEqual(parseBackgroundThreshold(" 240 "), { value: "240" });
  assert.ok(parseBackgroundThreshold("12.5").error);
});

test("the histo2mri register argv, with no RGB or sidecar", () => {
  const run = buildRun(complete({ rotation: "-45" }));
  assert.deepEqual(run.argv, [
    "histo2mri", "register",
    "--histo", "sub-01_sample-A_stain-HE_desc-clean_BF.tif",
    "--histo-mask", "sub-01_sample-A_stain-HE_desc-tissue_mask.tif",
    "--mri", "sub-01_T1w.nii.gz",
    "--mri-mask", "sub-01_desc-brain_mask.nii.gz",
    "-o", "out/sub-01_sample-A_stain-HE_desc-clean_BF",
    "--orientation", "coronal",
    "--histo-pixel-size", "4",
    "--rotation", "-45",
    "--flip", "x",
    "--profile", "default",
  ]);
  assert.equal(run.mirrored, true);
  assert.equal(Object.hasOwn(run, "sidecar"), false);
  assert.match(run.command, /^histo2mri register \\\n {2}--histo /);
  assert.match(run.command, /--rotation -45 \\\n/);
});

test("with cleanslide the tissue mask is left out and the threshold is passed", () => {
  const run = buildRun(complete({ cleanslide: true, tissueMask: file("ignored.tif"), threshold: "auto", flip: "", pixelSize: { text: "4.5" }, profile: "he-cblock" }));
  assert.ok(!run.argv.includes("--histo-mask") && !run.argv.includes("--histo-rgb"));
  assert.deepEqual(run.argv.slice(run.argv.indexOf("--flip"), run.argv.indexOf("--flip") + 2), ["--flip", ""]);
  assert.deepEqual(run.argv.slice(-5), ["--cleanslide", "--cleanslide-background-threshold", "auto", "--profile", "he-cblock"]);
  assert.match(run.command, /--flip '' \\\n/);
});

test("the RANSAC sample size: default 5 is left out, 3 or more is passed, anything else is refused", () => {
  assert.deepEqual(parseRansacSampleSize(""), { value: 5 });
  assert.deepEqual(parseRansacSampleSize(" 3 "), { value: 3 });
  for (const text of ["2", "0", "3.5", "-3", "x"]) assert.ok(parseRansacSampleSize(text).error, text);
  assert.ok(validate(complete({ ransacSampleSize: "2" })).errors.ransacSampleSize);
  assert.equal(buildRun(complete({ ransacSampleSize: "5" })).argv.includes("--ransac-sample-size"), false);
  assert.equal(buildRun(complete({ ransacSampleSize: undefined })).argv.includes("--ransac-sample-size"), false);
  const run = buildRun(complete({ cleanslide: true, tissueMask: null, ransacSampleSize: "3" }));
  assert.deepEqual(run.argv.slice(-7), ["--cleanslide", "--cleanslide-background-threshold", "240", "--profile", "default", "--ransac-sample-size", "3"]);
  assert.match(run.command, /--profile default \\\n {2}--ransac-sample-size 3$/);
});

test("anisotropic pixels become X Y", () => {
  const run = buildRun(complete({ pixelSize: { text: "4, 5" } }));
  const at = run.argv.indexOf("--histo-pixel-size");
  assert.deepEqual(run.argv.slice(at, at + 3), ["--histo-pixel-size", "4", "5"]);
});

test("buildRun refuses an incomplete section", () => {
  assert.throws(() => buildRun(complete({ flip: null })), /flip/);
});

test("shell quoting", () => {
  assert.equal(shellQuote("a.nii.gz"), "a.nii.gz");
  assert.equal(shellQuote("my slide.tif"), "'my slide.tif'");
  assert.equal(shellQuote("it's.tif"), "'it'\\''s.tif'");
  assert.equal(shellQuote(""), "''");
  assert.equal(commandText(["histo2mri", "register", "--flip", "", "--rotation", "-90"]), "histo2mri register \\\n  --flip '' \\\n  --rotation -90");
});
