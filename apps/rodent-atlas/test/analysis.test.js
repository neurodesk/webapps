import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, measurePhysicalExtentMm, toGrayscaleBackground } from "../src/analyze.js";
import {
  ALLEN_CCFV3_DIVISIONS,
  describeAtlasRegions,
  isAllenCcfLabelSet,
  resolveAllenStructure,
} from "../src/allen-ccf.js";
import { csv, parseTable } from "../../../packages/analysis-workspace/src/tables.js";
import { readNiftiVolume, writeNiftiVolume } from "../../../packages/components/src/file-io/nifti-volume.js";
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

test("Rodent Atlas avoids false Allen attribution on custom atlases and verifies pure Allen subsets", async () => {
  assert.equal(resolveAllenStructure(1, [1, 2, 73]), null);
  assert.equal(resolveAllenStructure(73, [1, 2, 73]), null);
  assert.equal(resolveAllenStructure(313, [1, 2, 313]), null);
  assert.equal(resolveAllenStructure(313, [313]), null);
  assert.deepEqual(
    resolveAllenStructure(73, [73, 313, 315, 512]),
    { acronym: "VS", name: "ventricular systems" },
  );
  assert.deepEqual(
    resolveAllenStructure(313, [313], { labelFileName: "ccf-divisions.nii.gz" }),
    { acronym: "MB", name: "Midbrain" },
  );
  assert.equal(ALLEN_CCFV3_DIVISIONS[1089].name, "Hippocampal formation");

  // Large sequential custom atlas crossing 73, 313, 315 must NOT trigger Allen attribution
  const sequential320 = Array.from({ length: 320 }, (_, i) => i + 1);
  assert.equal(isAllenCcfLabelSet(sequential320), false);
  assert.equal(isAllenCcfLabelSet([1, 2, 313], { labelFileName: "ccf-divisions.nii.gz" }), false);

  // Stray matching ID [1, 2, 313] on a custom atlas must NOT annotate 313 as Midbrain or set labelOntology
  const strayMatchResult = await analyze(
    {
      image: nii([50, 100, 150]),
      template: nii([40, 80, 120]),
      labels: nii([1, 2, 313]),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.equal(strayMatchResult.details.labelOntology, undefined);
  assert.deepEqual(strayMatchResult.plot.labels, ["1", "2", "313"]);
  for (const row of strayMatchResult.tables.metrics.rows) {
    assert.equal(row[1], null);
    assert.equal(row[2], null);
  }
  const strayCsv = parseTable(csv(strayMatchResult.tables.metrics));
  for (const row of strayCsv) {
    assert.equal(row.acronym, "");
    assert.equal(row.structure, "");
  }

  // Single matching ID [313] without verified Allen filename/metadata must NOT receive Allen ontology
  const singleIdResult = await analyze(
    {
      image: nii([50, 100]),
      template: nii([40, 80]),
      labels: nii([313, 313]),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.equal(singleIdResult.details.labelOntology, undefined);
  assert.deepEqual(singleIdResult.plot.labels, ["313"]);
  assert.equal(singleIdResult.tables.metrics.rows[0][1], null);
  assert.equal(singleIdResult.tables.metrics.rows[0][2], null);

  // Sequential custom atlas [1..10] must remain unannotated
  const seq10 = Array.from({ length: 10 }, (_, i) => i + 1);
  const seqResult = await analyze(
    {
      image: nii(seq10.map((v) => v * 10)),
      template: nii(seq10.map((v) => v * 12)),
      labels: nii(seq10),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.equal(seqResult.details.labelOntology, undefined);
  assert.deepEqual(seqResult.plot.labels, seq10.map(String));
  for (const row of seqResult.tables.metrics.rows) {
    assert.equal(row[1], null);
    assert.equal(row[2], null);
  }

  // Pure multi-division Allen subset (>= 3 known Allen divisions, 100% match) retains full Allen provenance
  const subsetResult = await analyze(
    {
      image: nii([100, 150, 200]),
      template: nii([90, 140, 190]),
      labels: nii([313, 315, 512]),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.equal(subsetResult.details.labelOntology, "Allen Mouse Brain CCFv3");
  assert.deepEqual(subsetResult.plot.labels, ["MB", "Isocortex", "CB"]);
  assert.deepEqual(
    subsetResult.tables.metrics.rows.map((r) => [r[0], r[1], r[2]]),
    [
      [313, "MB", "Midbrain"],
      [315, "Isocortex", "Isocortex"],
      [512, "CB", "Cerebellum"],
    ],
  );

  // Constant or non-finite MRI intensities map cleanly to finite 0..255 background values
  const flatBg = toGrayscaleBackground(new Float32Array([5, 5, Number.NaN, 5]));
  assert.ok(flatBg instanceof Uint8Array);
  assert.equal(flatBg.length, 4);
  assert.ok(flatBg.every((v) => v >= 0 && v <= 255));

  // Long acronyms (> 10 chars like "fiber tracts") fall back to numeric ID for chart x-ticks in a verified Allen atlas
  const { regions, hasAllenLabels } = describeAtlasRegions([
    { id: 313, n: 10, mm3: 0.08, mean: 1, sd: 0 },
    { id: 315, n: 10, mm3: 0.08, mean: 1, sd: 0 },
    { id: 1009, n: 10, mm3: 0.08, mean: 1, sd: 0 },
  ]);
  assert.equal(hasAllenLabels, true);
  assert.equal(regions[2].name, "fiber tracts");
  assert.equal(regions[2].chartLabel, "1009");
});

test("Rodent Atlas refuses ×10 voxel-size mismatch before registration and warns on poor overlap or volume scaling mismatch", async () => {
  const makeScaledNii = (data, dims, spacing, name = "vol.nii") => {
    const affine = [
      [spacing[0], 0, 0, 0],
      [0, spacing[1], 0, 0],
      [0, 0, spacing[2], 0],
      [0, 0, 0, 1],
    ];
    return [new File([writeNiftiVolume({ data, dims, affine })], name)];
  };

  const n = 4 * 4 * 4;
  const imgVals = new Float32Array(n).fill(100);
  const tplVals = new Float32Array(n).fill(100);
  const lblVals = new Uint16Array(n).fill(313);

  // ×10 rodent brain (2.0 mm spacing vs 0.2 mm atlas template -> 10× physical extent mismatch)
  let engineCalled = false;
  await assert.rejects(
    analyze(
      {
        image: makeScaledNii(imgVals, [4, 4, 4], [2.0, 2.0, 2.0], "mouse_x10.nii"),
        template: makeScaledNii(tplVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf.nii"),
        labels: makeScaledNii(lblVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf-divisions.nii"),
      },
      {},
      {
        createEngine: async () => {
          engineCalled = true;
          return identityEngine()();
        },
      },
    ),
    /Physical size mismatch.*10\.0×.*×10 rodent voxel scaling/i,
  );
  assert.equal(engineCalled, false, "ANTs engine must not launch when physical extents mismatch by >6×");

  // Poor overlap after registration: labels land in subject background (0% inside foreground) -> explicit warning
  const bgSubj = new Float32Array(n).fill(0);
  for (let i = 32; i < n; i++) bgSubj[i] = 100;
  const offTargetLabels = new Uint16Array(n);
  for (let i = 0; i < 16; i++) offTargetLabels[i] = 313;
  const zeroReg = new Float32Array(n).fill(0);
  const atlasAffine = [
    [0.2, 0, 0, 0],
    [0, 0.2, 0, 0],
    [0, 0, 0.2, 0],
    [0, 0, 0, 1],
  ];
  const poorOverlapEngine = async () => ({
    register: () => ({
      warped: writeNiftiVolume({ data: zeroReg, dims: [4, 4, 4], affine: atlasAffine }),
      seed: 7,
      transforms: {
        "0GenericAffine.mat": new Uint8Array([1]),
        "1Warp.nii.gz": new Uint8Array([2]),
        "1InverseWarp.nii.gz": new Uint8Array([3]),
      },
    }),
    apply: () => writeNiftiVolume({ data: offTargetLabels, dims: [4, 4, 4], affine: atlasAffine }),
    release: () => {},
    terminate: () => {},
  });

  const poorRes = await analyze(
    {
      image: makeScaledNii(bgSubj, [4, 4, 4], [0.2, 0.2, 0.2], "mouse.nii"),
      template: makeScaledNii(tplVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf.nii"),
      labels: makeScaledNii(lblVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf-divisions.nii"),
    },
    {},
    { createEngine: poorOverlapEngine },
  );
  assert.equal(poorRes.details.alignment.labelInForegroundFraction, 0);
  assert.ok(poorRes.details.warnings.some((w) => /poor registration alignment/i.test(w)));
  assert.match(poorRes.note, /poor registration alignment/i);

  // Partial-label atlas (e.g. hippocampus only: 16 of 64 voxels) on a good registration must NOT emit false poor-alignment warning
  const partialLbl = new Uint16Array(n);
  for (let i = 0; i < 16; i++) partialLbl[i] = 1089;
  const textured = Float32Array.from({ length: n }, (_, i) => (i >= 48 ? 0 : 100 + (i % 7) * 20));
  const partialRes = await analyze(
    {
      image: makeScaledNii(textured, [4, 4, 4], [0.2, 0.2, 0.2], "mouse_head.nii"),
      template: makeScaledNii(textured, [4, 4, 4], [0.2, 0.2, 0.2], "ccf.nii"),
      labels: makeScaledNii(partialLbl, [4, 4, 4], [0.2, 0.2, 0.2], "hippo_only.nii"),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.equal(partialRes.details.alignment.labelInForegroundFraction, 1);
  assert.equal(partialRes.details.alignment.templateCorrelation, 1);
  assert.equal(partialRes.details.warnings, undefined);

  // Noisy wider FOV (8% background noise around true-size brain) keeps true brain extent without refusal
  const wideDims = [12, 12, 12];
  const wideData = new Float32Array(12 * 12 * 12);
  for (let z = 0; z < 12; z++) {
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        const i = x + 12 * (y + 12 * z);
        const inBrain = x >= 4 && x < 8 && y >= 4 && y < 8 && z >= 4 && z < 8;
        wideData[i] = inBrain ? 100 : ((i * 37) % 9); // <= 8% noise outside 4x4x4 brain
      }
    }
  }
  const wideExtent = measurePhysicalExtentMm({
    dims: wideDims,
    affine: atlasAffine,
    data: wideData,
  });
  const tplExtent = measurePhysicalExtentMm({
    dims: [4, 4, 4],
    affine: atlasAffine,
    data: tplVals,
  });
  assert.ok(wideExtent.diagMm / tplExtent.diagMm < 1.2, "8% background noise must not inflate brain extent");

  // Moderate extent mismatch (4×, e.g. whole-body coil) warns instead of refusing
  const wideBodyRes = await analyze(
    {
      image: makeScaledNii(imgVals, [4, 4, 4], [0.8, 0.8, 0.8], "whole_body.nii"),
      template: makeScaledNii(tplVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf.nii"),
      labels: makeScaledNii(lblVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf-divisions.nii"),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.ok(wideBodyRes.details.warnings.some((w) => /differs from atlas template.*4\.0×/i.test(w)));

  // Control: well-matched true-size subject + atlas emits no warnings
  const goodRes = await analyze(
    {
      image: makeScaledNii(imgVals, [4, 4, 4], [0.2, 0.2, 0.2], "mouse.nii"),
      template: makeScaledNii(tplVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf.nii"),
      labels: makeScaledNii(lblVals, [4, 4, 4], [0.2, 0.2, 0.2], "ccf-divisions.nii"),
    },
    {},
    { createEngine: identityEngine() },
  );
  assert.equal(goodRes.details.alignment.labelInForegroundFraction, 1);
  assert.equal(goodRes.details.alignment.volumeRatio, 1);
  assert.equal(goodRes.details.warnings, undefined);
});
