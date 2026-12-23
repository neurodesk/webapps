import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, toGrayscaleBackground } from "../src/analyze.js";
import { ALLEN_CCFV3_DIVISIONS, describeAtlasRegions, resolveAllenStructure } from "../src/allen-ccf.js";
import { csv, parseTable } from "../../../packages/analysis-workspace/src/tables.js";
import { readNiftiVolume } from "../../../packages/components/src/file-io/nifti-volume.js";
import { nii } from "../../../test-utils/analysis-volume.mjs";

function identityEngine() {
  return async () => ({
    register: ({ moving }) => ({
      warped: moving,
      seed: 42,
      transforms: {
        "0GenericAffine.mat": new Uint8Array([1, 2, 3]),
        "1Warp.nii.gz": new Uint8Array([4, 5]),
        "1InverseWarp.nii.gz": new Uint8Array([6, 7]),
      },
    }),
    apply: ({ moving }) => moving,
    release: () => {},
    terminate: () => {},
  });
}

test("Rodent Atlas · Register atlas rejects empty labels and mismatched grids", async () => {
  await assert.rejects(analyze({ image: nii([1, 2]), template: nii([3, 4]), labels: nii([0, 0]) }), /empty/);
  await assert.rejects(
    analyze({ image: nii([1, 2]), template: nii([3, 4]), labels: nii([1, 2, 3]) }),
    /grids differ/
  );
});

test("Rodent Atlas annotates all 12 Allen CCFv3 major divisions and overlays Transferred atlas onto subject MRI", async () => {
  const allenIds = [313, 315, 354, 477, 512, 549, 698, 703, 771, 803, 1089, 1097];
  const expectedNames = {
    313: ["MB", "Midbrain"],
    315: ["Isocortex", "Isocortex"],
    354: ["MY", "Medulla"],
    477: ["STR", "Striatum"],
    512: ["CB", "Cerebellum"],
    549: ["TH", "Thalamus"],
    698: ["OLF", "Olfactory areas"],
    703: ["CTXsp", "Cortical subplate"],
    771: ["P", "Pons"],
    803: ["PAL", "Pallidum"],
    1089: ["HPF", "Hippocampal formation"],
    1097: ["HY", "Hypothalamus"],
  };

  // Non-uniform MRI intensities across all 12 labeled voxels so background underlay has visible grayscale contrast
  const subjectSignal = allenIds.map((_, idx) => 100 + idx * 50);
  const templateSignal = allenIds.map((_, idx) => 200 + idx * 25);

  const result = await analyze(
    {
      image: nii(subjectSignal),
      template: nii(templateSignal),
      labels: nii(allenIds),
    },
    {},
    { createEngine: identityEngine() },
  );

  // Table preserves numeric label column in ascending order while adding official Allen CCFv3 acronym & structure
  assert.deepEqual(result.tables.metrics.columns, [
    "label",
    "acronym",
    "structure",
    "voxels",
    "volume_mm3",
    "mean_signal",
    "sd",
  ]);
  const parsedCsv = parseTable(csv(result.tables.metrics));
  assert.deepEqual(parsedCsv.map((row) => Number(row.label)), allenIds);
  for (const row of parsedCsv) {
    const [acronym, name] = expectedNames[Number(row.label)];
    assert.equal(row.acronym, acronym);
    assert.equal(row.structure, name);
  }
  assert.equal(result.details.labelOntology, "Allen Mouse Brain CCFv3");

  // Bar chart labels use legible official Allen acronyms fitting within view.js's 10-char tick budget
  assert.deepEqual(
    result.plot.labels,
    allenIds.map((id) => expectedNames[id][0]),
  );
  assert.ok(result.plot.labels.every((label) => label.length <= 10));

  // Transferred atlas preview carries a dedicated grayscale MRI underlay instead of rendering on pure black
  const alignedPreview = result.images.aligned.preview;
  assert.equal(alignedPreview.labels, true);
  assert.ok(alignedPreview.background instanceof Uint8Array);
  assert.equal(alignedPreview.background.length, alignedPreview.data.length);
  assert.notEqual(alignedPreview.background.buffer, alignedPreview.data.buffer);
  assert.ok(alignedPreview.overlayAlpha > 0 && alignedPreview.overlayAlpha < 1);
  assert.ok(alignedPreview.background.some((v) => v > 100), "MRI underlay should carry bright anatomical signal");

  // Exported aligned NIfTI retains exact integer Allen CCFv3 label IDs
  const exported = readNiftiVolume(result.images.aligned.bytes);
  const exportedIds = [...new Set(exported.data.filter((v) => v > 0))].sort((a, b) => a - b);
  assert.deepEqual(exportedIds, allenIds);
});

test("Rodent Atlas avoids false Allen attribution on non-Allen atlases and resolves contextual IDs only alongside Allen divisions", async () => {
  assert.equal(resolveAllenStructure(1, [1, 2, 73]), null);
  assert.equal(resolveAllenStructure(73, [1, 2, 73]), null);
  assert.deepEqual(resolveAllenStructure(73, [73, 315]), { acronym: "VS", name: "ventricular systems" });
  assert.equal(ALLEN_CCFV3_DIVISIONS[1089].name, "Hippocampal formation");

  const customResult = await analyze(
    {
      image: nii([50, 100, 150]),
      template: nii([40, 80, 120]),
      labels: nii([1, 2, 73]),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.equal(customResult.details.labelOntology, undefined);
  assert.deepEqual(customResult.plot.labels, ["1", "2", "73"]);
  for (const row of customResult.tables.metrics.rows) {
    assert.equal(row[1], null);
    assert.equal(row[2], null);
  }

  // Constant or non-finite MRI intensities map cleanly to finite 0..255 background values
  const flatBg = toGrayscaleBackground(new Float32Array([5, 5, Number.NaN, 5]));
  assert.ok(flatBg instanceof Uint8Array);
  assert.equal(flatBg.length, 4);
  assert.ok(flatBg.every((v) => v >= 0 && v <= 255));

  // Long acronyms (> 10 chars like "fiber tracts") fall back to numeric ID for chart x-ticks
  const { regions } = describeAtlasRegions([{ id: 1009, n: 10, mm3: 0.08, mean: 1, sd: 0 }]);
  assert.equal(regions[0].name, "fiber tracts");
  assert.equal(regions[0].chartLabel, "1009");
});
