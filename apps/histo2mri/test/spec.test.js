import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stageBidsCommand } from "../src/bids-command.js";
import { discoverBids } from "@neurodesk/histo2mri/bids";
import {
  buildRun,
  buildBidsRun,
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

test("BIDS export selects only the active subject, sample and stain", () => {
  const selection = { dataset: "My study", subject: "sub-B", sample: "S4", stain: "HE" };
  const run = buildBidsRun(complete({ cleanslide: true, threshold: "auto", ransacSampleSize: "3" }), selection);
  assert.deepEqual(run.argv, ["histo2mri", "bids", "My study", "out", "participant",
    "--participant-label", "B", "--sample-label", "S4", "--stain-label", "HE",
    "--cleanslide", "--cleanslide-background-threshold", "auto", "--profile", "default", "--ransac-sample-size", "3"]);
  assert.ok(run.command.startsWith("histo2mri bids 'My study' out participant"));
  assert.ok(!buildBidsRun(complete(), selection).argv.includes("--cleanslide"));
  assert.throws(() => buildBidsRun(complete({ flip: null }), selection), /flip/);
});

test("direct BIDS export requires the original mask, mounting and CLI-readable calibration", async () => {
  const base = "sub-X_sample-S1_stain-HE";
  const raw = "Study/sub-X/micr/" + base;
  const clean = "Study/derivatives/cleanslide/sub-X/micr/" + base;
  const mounting = { SectionOrientation: "coronal", SectionRotation: 10, SectionFlip: "" };
  const calibration = { PixelSize: [4, 4], PixelSizeUnits: "um" };
  const input = (path, json) => ({ name: path.split("/").at(-1), webkitRelativePath: path, text: () => JSON.stringify(json) });
  const files = [input(raw + "_BF.tif"), input(raw + "_BF.json", { ...mounting, ...calibration }),
    input(clean + "_desc-clean_BF.tif"), input(clean + "_desc-tissue_mask.tif"),
    input("Study/sub-X/anat/sub-X_T1w.nii.gz"), input("Study/derivatives/brainmask/sub-X/anat/sub-X_desc-brain_mask.nii.gz")];
  for (const units of ["um", "nm"]) {
    const dataset = await discoverBids([...files, input(clean + "_desc-clean_BF.json", { ...calibration, PixelSizeUnits: units })]);
    const section = dataset.subjects[0].sections[0];
    for (const cleanslide of [false, true]) {
      const state = complete({ cleanslide, rotation: "10", flip: "", pixelSize: { text: !cleanslide && units === "nm" ? "0.004" : "4" } });
      function exported(overrides = {}, mask = section.brainMask) {
        const form = { ...state, ...overrides };
        const run = buildBidsRun(form, { ...section, dataset: dataset.name });
        return stageBidsCommand(run, form, dataset, section, mask).command;
      }
      const staged = /histo2mri bids "\$stage"/;
      if (cleanslide || units === "um") assert.match(exported(), /^histo2mri bids Study out participant/);
      else assert.match(exported(), staged);
      for (const edit of [{ orientation: "axial" }, { rotation: "0" }, { flip: "x" }, { pixelSize: { text: "7" } }]) {
        assert.match(exported(edit), staged);
      }
      assert.match(exported({}, { name: "replacement.nii.gz" }), staged);
    }
  }
});

test("direct BIDS export of a multi-section dataset adds a whole-dataset comment", async () => {
  const mounting = { SectionOrientation: "coronal", SectionRotation: 10, SectionFlip: "", PixelSize: [4, 4], PixelSizeUnits: "um" };
  const input = (path, json) => ({ name: path.split("/").at(-1), webkitRelativePath: path, text: () => JSON.stringify(json) });
  const files = [];
  for (const [subject, sample] of [["sub-X", "S1"], ["sub-X", "S2"], ["sub-Y", "S1"]]) {
    const raw = `Study/${subject}/micr/${subject}_sample-${sample}_stain-HE`;
    const clean = `Study/derivatives/cleanslide/${subject}/micr/${subject}_sample-${sample}_stain-HE`;
    files.push(input(raw + "_BF.tif"), input(raw + "_BF.json", mounting), input(clean + "_desc-clean_BF.tif"),
      input(clean + "_desc-tissue_mask.tif"), input(clean + "_desc-clean_BF.json", { PixelSize: [4, 4], PixelSizeUnits: "um" }));
  }
  for (const subject of ["sub-X", "sub-Y"]) {
    files.push(input(`Study/${subject}/anat/${subject}_T1w.nii.gz`),
      input(`Study/derivatives/brainmask/${subject}/anat/${subject}_desc-brain_mask.nii.gz`));
  }
  const dataset = await discoverBids(files);
  const section = dataset.subjects[0].sections[0];
  const form = complete({ rotation: "10", flip: "", pixelSize: { text: "4" }, ransacSampleSize: "3" });
  const exported = (edit = {}) => stageBidsCommand(buildBidsRun({ ...form, ...edit }, { ...section, dataset: dataset.name }),
    { ...form, ...edit }, dataset, section, section.brainMask).command;
  const command = exported();
  assert.match(command, /^histo2mri bids Study out participant/);
  assert.ok(command.includes("--participant-label X"));
  assert.ok(command.endsWith("\n# Whole dataset: histo2mri bids Study out participant --profile default --ransac-sample-size 3"));
  // The script still runs only the selected section: the comment is not executed.
  const cwd = mkdtempSync(join(tmpdir(), "histo-bids-whole-"));
  try {
    writeFileSync(join(cwd, "histo2mri"), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    const output = execFileSync("bash", ["-ec", command], { cwd, encoding: "utf8", env: { ...process.env, PATH: cwd + ":" + process.env.PATH } });
    assert.deepEqual(output.trim().split("\n"), [
      "bids Study out participant --participant-label X --sample-label S1 --stain-label HE --profile default --ransac-sample-size 3"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  assert.ok(!exported({ rotation: "20" }).includes("# Whole dataset"));
});

test("edited BIDS export stages the selected section and manual mask without changing the source", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "histo-bids-command-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const files = [];
  function add(relative, text) {
    const path = join(cwd, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    const f = { name: relative.split("/").at(-1), webkitRelativePath: relative, text: () => text };
    files.push(f);
    return f;
  }
  const dataset = "Study 'A'";
  const base = "sub-X_sample-S1_stain-HE";
  const original = JSON.stringify({ SectionOrientation: "axial", SectionRotation: 10, SectionFlip: "x", PixelSize: [4, 4], PixelSizeUnits: "um" });
  const dir = dataset + "/derivatives/cleanslide/sub-X/micr/" + base;
  add(dir + "_desc-clean_BF.tif", "slide");
  add(dir + "_desc-tissue_mask.tif", "tissue");
  add(dir + "_desc-clean_BF.json", JSON.stringify({ PixelSizeUnits: "um", PixelSize: [4, 4],
    Measurements: { crop_origin_xy: [13, 17], source_shape_hw: [1000, 900] } }));
  const sidecar = dataset + "/sub-X/micr/" + base + "_BF.json";
  add(sidecar, original);
  add(dataset + "/sub-X/anat/sub-X_T1w.nii", "T1");
  const discovered = await discoverBids(files);
  const section = discovered.subjects[0].sections[0];
  const mask = add("manual mask.nii", "brain mask");
  const form = complete({ pixelSize: { text: "5 6" }, rotation: "20", flip: "" });
  const run = stageBidsCommand(buildBidsRun(form, { ...section, dataset }), form, discovered, section, mask);
  const check = [
    'test "$1" = bids', 'cd "$2"', 'test "$4" = participant',
    'test "$(gzip -cd derivatives/brainmask/sub-X/anat/sub-X_desc-brain_mask.nii.gz)" = "brain mask"',
    'test "$(cat derivatives/cleanslide/sub-X/micr/' + base + '_desc-clean_BF.tif)" = slide',
    'cat sub-X/micr/' + base + '_BF.json',
    'cat derivatives/cleanslide/sub-X/micr/' + base + '_desc-clean_BF.json',
  ].join("\n");
  writeFileSync(join(cwd, "histo2mri"), "#!/bin/sh\nset -eu\n" + check, { mode: 0o755 });
  const output = execFileSync("bash", ["-ec", run.command], { cwd, encoding: "utf8", env: { ...process.env, PATH: cwd + ":" + process.env.PATH } });
  const [raw, clean] = output.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual([raw.SectionOrientation, raw.SectionRotation, raw.SectionFlip], ["coronal", 20, ""]);
  assert.deepEqual(clean.PixelSize, [5, 6]);
  assert.deepEqual(clean.Measurements.crop_origin_xy, [13, 17]);
  assert.equal(readFileSync(join(cwd, sidecar), "utf8"), original);
});

test("--preprocess-mri makes the brain mask: none is required or passed", () => {
  const state = complete({ preprocessMri: true, brainMask: null });
  assert.deepEqual(validate(state), { errors: {}, ready: true });
  assert.match(validate(complete({ brainMask: null })).errors.brainMask, /brain mask/);
  const { argv } = buildRun(state);
  assert.ok(!argv.includes("--mri-mask"));
  assert.deepEqual(argv.slice(argv.indexOf("--mri"), argv.indexOf("--mri") + 3), ["--mri", "sub-01_T1w.nii.gz", "-o"]);
  assert.ok(argv.includes("--preprocess-mri"));
  // A loaded mask is left out too: histo2mri refuses --mri-mask with --preprocess-mri.
  assert.ok(!buildRun(complete({ preprocessMri: true })).argv.includes("--mri-mask"));
  // Independent of --cleanslide.
  const both = buildRun(complete({ preprocessMri: true, brainMask: null, cleanslide: true, tissueMask: null, flip: "" }));
  assert.ok(both.argv.includes("--cleanslide") && both.argv.includes("--preprocess-mri"));
  const bids = buildBidsRun(state, { dataset: "Study", subject: "sub-X", sample: "S1", stain: "HE" });
  assert.ok(bids.argv.includes("--preprocess-mri"));
});

test("BIDS export without a brain-mask derivative prepares the MRI, directly and for the whole dataset", async () => {
  const mounting = { SectionOrientation: "coronal", SectionRotation: 10, SectionFlip: "", PixelSize: [4, 4], PixelSizeUnits: "um" };
  const input = (path, json) => ({ name: path.split("/").at(-1), webkitRelativePath: path, text: () => JSON.stringify(json) });
  const files = [];
  for (const sample of ["S1", "S2"]) {
    const raw = `Study/sub-X/micr/sub-X_sample-${sample}_stain-HE`;
    const clean = `Study/derivatives/cleanslide/sub-X/micr/sub-X_sample-${sample}_stain-HE`;
    files.push(input(raw + "_BF.tif"), input(raw + "_BF.json", mounting), input(clean + "_desc-clean_BF.tif"),
      input(clean + "_desc-tissue_mask.tif"), input(clean + "_desc-clean_BF.json", { PixelSize: [4, 4], PixelSizeUnits: "um" }));
  }
  files.push(input("Study/sub-X/anat/sub-X_T1w.nii.gz"));
  const dataset = await discoverBids(files);
  const section = dataset.subjects[0].sections[0];
  assert.equal(section.hasBrainMask, false);
  const form = complete({ rotation: "10", flip: "", pixelSize: { text: "4" }, brainMask: null, preprocessMri: true });
  const command = stageBidsCommand(buildBidsRun(form, { ...section, dataset: dataset.name }), form, dataset, section, null).command;
  assert.match(command, /^histo2mri bids Study out participant/);
  assert.ok(command.includes("--preprocess-mri"));
  assert.ok(command.endsWith("\n# Whole dataset: histo2mri bids Study out participant --preprocess-mri --profile default"));
  assert.ok(!command.includes("brainmask"));
  // An edited section is staged without a brain-mask derivative.
  const edited = { ...form, rotation: "20" };
  const staged = stageBidsCommand(buildBidsRun(edited, { ...section, dataset: dataset.name }), edited, dataset, section, null).command;
  assert.match(staged, /histo2mri bids "\$stage"/);
  assert.ok(!staged.includes("brainmask"));
  assert.ok(staged.includes("--preprocess-mri"));
  assert.ok(staged.startsWith("# Run beside the dataset.\n"));
});

test("leading-dash filenames with shell metacharacters are quoted safely and never executed", () => {
  const run = buildRun(complete({
    histology: file("-a$(touch pwned).tif"),
    tissueMask: file("-slide one.tif"),
    mri: file("-mri;echo bad.nii.gz"),
    brainMask: file("-mask `id`.nii.gz"),
  }));
  assert.ok(run.argv.includes("./-a$(touch pwned).tif"));
  assert.ok(run.argv.includes("./-slide one.tif"));
  assert.ok(run.command.includes("--histo './-a$(touch pwned).tif'"));
  assert.ok(run.command.includes("--histo-mask './-slide one.tif'"));
  // Even direct commandText() calls with dash-prefixed metacharacters stay quoted.
  const direct = commandText(["histo2mri", "register", "--histo", "-a$(touch pwned).tif", "--mri", "-slide one.tif"]);
  assert.ok(direct.includes("--histo '-a$(touch pwned).tif'"));
  assert.ok(direct.includes("--mri '-slide one.tif'"));
  // Verify bash parses the exact argv without executing $(...) or backticks.
  const out = execFileSync("bash", ["-ec", `histo2mri() { printf '%s\\n' "$@"; }\n${run.command}`], { encoding: "utf8" });
  const parsed = out.trimEnd().split("\n");
  assert.equal(parsed[parsed.indexOf("--histo") + 1], "./-a$(touch pwned).tif");
  assert.equal(parsed[parsed.indexOf("--histo-mask") + 1], "./-slide one.tif");
  assert.equal(parsed[parsed.indexOf("--mri") + 1], "./-mri;echo bad.nii.gz");
  assert.equal(parsed[parsed.indexOf("--mri-mask") + 1], "./-mask `id`.nii.gz");
});

test("multiline BIDS dataset names never break out of the trailing whole-dataset comment", async () => {
  const mounting = { SectionOrientation: "coronal", SectionRotation: 10, SectionFlip: "", PixelSize: [4, 4], PixelSizeUnits: "um" };
  const badRoot = "Study\necho injected";
  const input = (path, json) => ({ name: path.split("/").at(-1), webkitRelativePath: path, text: () => JSON.stringify(json) });
  const files = [];
  for (const sample of ["S1", "S2"]) {
    const raw = `${badRoot}/sub-X/micr/sub-X_sample-${sample}_stain-HE`;
    const clean = `${badRoot}/derivatives/cleanslide/sub-X/micr/sub-X_sample-${sample}_stain-HE`;
    files.push(input(raw + "_BF.tif"), input(raw + "_BF.json", mounting), input(clean + "_desc-clean_BF.tif"),
      input(clean + "_desc-tissue_mask.tif"), input(clean + "_desc-clean_BF.json", { PixelSize: [4, 4], PixelSizeUnits: "um" }));
  }
  files.push(input(`${badRoot}/sub-X/anat/sub-X_T1w.nii.gz`));
  const dataset = await discoverBids(files);
  const section = dataset.subjects[0].sections[0];
  const form = complete({ rotation: "10", flip: "", pixelSize: { text: "4" }, brainMask: null, preprocessMri: true });
  const command = stageBidsCommand(buildBidsRun(form, { ...section, dataset: dataset.name }), form, dataset, section, null).command;
  assert.ok(!command.includes("# Whole dataset:"));
  const out = execFileSync("bash", ["-ec", `histo2mri() { printf 'ARG:%s\\n' "$1" "$2"; }\n${command}`], { encoding: "utf8" });
  assert.equal(out, `ARG:bids\nARG:${badRoot}\n`);
});
