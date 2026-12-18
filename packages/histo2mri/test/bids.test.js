import test from "node:test";
import assert from "node:assert/strict";
import { discoverBids } from "../src/index.js";

const meta = { PixelSize: [4, 4], PixelSizeUnits: "um", SectionOrientation: "coronal", SectionRotation: 0, SectionFlip: "" };
const file = (path, json) => ({
  name: path.split("/").at(-1), _webkitRelativePath: path,
  text() {
    assert.match(path, /\.json$/);
    return typeof json === "string" ? json : JSON.stringify(json);
  },
  arrayBuffer() { assert.fail("discovery opened image data"); },
});
function raw(sub, sample, json = meta, stain = "_stain-HE", ext = "tif") {
  const base = `${sub}/micr/${sub}_sample-${sample}${stain}_BF`;
  return [file(`${base}.${ext}`), file(`${base}.json`, json)];
}
function cleaned(sub, sample, json = meta) {
  const base = `derivatives/cleanslide/${sub}/micr/${sub}_sample-${sample}_stain-HE`;
  return [file(base + "_desc-clean_BF.tif"), file(base + "_desc-clean_BF.json", json),
    file(base + "_desc-cleanrgb_BF.tif"), file(base + "_desc-tissue_mask.tif")];
}
const first = async files => (await discoverBids(files)).subjects[0].sections[0];

test("discovers subject and section files under a shared directory without reading pixels", async () => {
  const crop = { crop_origin_xy: [13, 19], source_shape_hw: [321, 456] };
  const files = [...raw("sub-A", "1", { ...meta, SampleStaining: "H-E" }, "", "png"),
    ...cleaned("sub-A", "1", { PixelSize: [3, 5], PixelSizeUnits: "µm", Measurements: crop }),
    ...cleaned("sub-A", "2"), ...raw("sub-B", "1"), file("sub-A/anat/sub-A_T1w.nii"),
    file("derivatives/brainmask/sub-A/anat/sub-A_desc-brain_mask.nii.gz"),
    file("derivatives/unrelated/sub-C/micr/sub-C_sample-1_BF.json", "bad")];
  const dataset = await discoverBids(files.map(f => ({ ...f, webkitRelativePath: "Study/" + f._webkitRelativePath })));
  assert.equal(dataset.name, "Study");
  assert.deepEqual(dataset.subjects.map(s => s.id), ["sub-A", "sub-B"]);
  const [both, onlyCleaned] = dataset.subjects[0].sections;
  assert.equal(both.id, "sub-A_sample-1_stain-HE");
  assert.equal(both.hasRaw && both.hasCleaned && both.hasCleanRgb && both.hasBrainMask, true);
  assert.equal(both.mri.name, "sub-A_T1w.nii");
  assert.equal(both.defaultMode, "cleaned");
  assert.deepEqual(both.cleaned.json.Measurements, crop);
  assert.deepEqual(both.cleaned.pixelSizeUm, [3, 5]);
  assert.deepEqual(both.mounting, { orientation: "coronal", rotation: 0, flip: "" });
  assert.equal(onlyCleaned.hasRaw, false);
  assert.equal(onlyCleaned.defaultMode, "cleaned");
  const [onlyRaw] = dataset.subjects[1].sections;
  assert.equal(onlyRaw.defaultMode, "raw");
  assert.equal(onlyRaw.hasBrainMask, false);
  assert.match(onlyRaw.issues.join(" "), /Missing T1w.*Missing brain mask/);
});

test("strict calibrated units, square raw pixels and explicit mounting", async () => {
  for (const [unit, um] of [["mm", 4000], ["nm", 0.004], ...["um", "µm", "μm", "micron", "microns", "micrometer", "micrometre"].map(u => [u, 4])]) {
    const section = await first(raw("sub-A", "1", { ...meta, PixelSizeUnits: unit, SectionFlip: "z" }));
    assert.deepEqual(section.raw.pixelSizeUm, [um, um]);
    assert.equal(section.mounting.flip, "");
  }
  for (const [overrides, issue] of [
    [{ PixelSizeUnits: "dpi" }, "PixelSizeUnits"], [{ PixelSize: [4, 6] }, "square"],
    [{ PixelSize: [0, 0] }, "PixelSize"], [{ SectionFlip: undefined }, "flip"],
    [{ SectionFlip: null }, "flip"], [{ SectionFlip: "left" }, "flip"],
    [{ SectionRotation: "" }, "rotation"], [{ SectionOrientation: "frontal" }, "orientation"],
  ]) {
    const section = await first(raw("sub-A", "1", { ...meta, ...overrides }));
    assert.ok(section.issues.some(message => message.includes(issue)));
    if (issue === "flip") assert.equal(section.mounting.flip, null);
  }
  for (const [input, expected] of [[undefined, "240"], ["auto", "auto"], [0, "0"], [255, "255"], [2.4, null], [null, null], [256, null]]) {
    const section = await first(raw("sub-A", "1", { ...meta, BackgroundThreshold: input }));
    assert.equal(section.raw.threshold, expected);
  }
});

test("incomplete or ambiguous roles never acquire a guessed file", async () => {
  const [image, json] = raw("sub-A", "1");
  for (const files of [[image], [image, { ...json, text: () => "{" }], [image, json, json], [image, image, json]]) {
    const section = await first(files);
    assert.equal(section.hasRaw, false);
    assert.match(section.issues.join(" "), /Missing raw sidecar|Invalid sidecar|Ambiguous/);
  }
  const section = await first([...raw("sub-A", "1"), ...raw("sub-A", "1", { ...meta, SampleStaining: "HE" }, ""),
    file("sub-A/anat/sub-A_T1w.nii"), file("sub-A/anat/sub-A_T1w.nii.gz")]);
  assert.equal(section.raw, null);
  assert.equal(section.mri, null);
  assert.match(section.issues.join(" "), /Ambiguous raw section.*Ambiguous T1w/);
  assert.equal((await first(cleaned("sub-A", "1").slice(0, -1))).hasCleaned, false);
});

test("session entities separate sections and match the session's anatomy", async () => {
  const files = ["A", "B"].flatMap(s => [
    file(`sub-X/ses-${s}/anat/sub-X_ses-${s}_T1w.nii`),
    file(`sub-X/ses-${s}/micr/sub-X_ses-${s}_sample-1_BF.tiff`),
    file(`sub-X/ses-${s}/micr/sub-X_ses-${s}_sample-1_BF.json`, meta),
  ]);
  const { subjects } = await discoverBids(files);
  assert.deepEqual(subjects[0].sections.map(s => s.mri.name), ["sub-X_ses-A_T1w.nii", "sub-X_ses-B_T1w.nii"]);
});
