import assert from "node:assert/strict";
import test from "node:test";
import {
  APP,
  MCDONALD_CLASSES,
  legendOfRegions,
  mcdonaldColormap,
  overlayLayerOptions,
  parseLesionMin,
  parseThreshold,
  readinessHint,
} from "../src/config.js";
import { buildOutputEntries, lesionStatistics, lesionSummary, recomputeFromEditedMask } from "../src/outputs.js";
import { writeHarmonizedNifti } from "@neurodesk/lst-ai/nifti";

test("McDonald colormap and legend expose all four anatomical classes", () => {
  assert.equal(APP.id, "lst-ai");
  assert.equal(MCDONALD_CLASSES.length, 4);
  const cmap = mcdonaldColormap();
  assert.deepEqual(cmap.I, [0, 1, 2, 3, 4]);
  assert.deepEqual(cmap.labels, ["", "Periventricular", "Juxtacortical", "Subcortical", "Infratentorial"]);
  const legend = legendOfRegions([{ id: 1, volumeMl: 1.5 }, { id: 2, volumeMl: 0.4 }]);
  assert.equal(legend.labels.length, 4);
  assert.equal(legend.metrics.labelVolumes[1], 1.5);
});

test("readinessHint and numeric parsers enforce valid bounds", () => {
  assert.match(readinessHint({ flair: null, t1: null }), /both/i);
  assert.match(readinessHint({ flair: {}, t1: null }), /T1/i);
  assert.match(readinessHint({ flair: null, t1: {} }), /FLAIR/i);
  assert.match(readinessHint({ flair: {}, t1: {} }), /Ready/i);
  assert.equal(parseThreshold("0.6"), 0.6);
  assert.equal(parseThreshold("2"), 0.5);
  assert.equal(parseLesionMin("15"), 15);
  assert.equal(parseLesionMin("-5"), 0);
});

test("lesionSummary and lesionStatistics format counts and regional breakdown", () => {
  assert.equal(lesionSummary({ count: 0, totalMl: 0 }), "0 lesions");
  assert.equal(lesionSummary({ count: 1, totalMl: 0.45 }), "1 lesion · 0.45 mL");
  const rows = lesionStatistics(
    [{ ml: 2.5 }, { ml: 0.5 }],
    [{ region: "Periventricular", numLesions: 1, volumeMl: 2.5 }],
  );
  assert.deepEqual(rows[0], ["Lesions", "2"]);
  assert.deepEqual(rows[1], ["Total volume", "3.00 mL"]);
  assert.deepEqual(rows.at(-1), ["Periventricular", "1 · 2.50 mL"]);
});

test("overlayLayerOptions uses NiiVue v1 camelCase calMin/calMax and hides sub-threshold probabilities", () => {
  const file = { name: "prob.nii" };
  const prob = overlayLayerOptions("probability", file, 0.7);
  assert.equal(prob.colormap, "warm");
  assert.equal(prob.calMin, 0.1);
  assert.equal(prob.calMax, 1);
  assert.equal(prob.isTransparentBelowCalMin, true);
  assert.equal("cal_min" in prob, false);
  assert.equal("cal_max" in prob, false);

  const mask = overlayLayerOptions("mask", file, 0.7);
  assert.equal(mask.calMin, 0.5);
  assert.equal(mask.calMax, 1);
  assert.equal(mask.isTransparentBelowCalMin, true);

  const ann = overlayLayerOptions("annotated", file, 0.7);
  assert.equal(ann.calMin, 0);
  assert.equal(ann.calMax, 4);
});

test("lesionStatistics uses 26-connected region counts and result rows label connectivity", () => {
  const rows = lesionStatistics(
    [{ ml: 2.0 }],
    [{ region: "Subcortical", numLesions: 2, numLesions26: 1, volumeMl: 2.0 }],
  );
  assert.deepEqual(rows[0], ["Lesions", "1"]);
  assert.deepEqual(rows.at(-1), ["Subcortical", "1 · 2.00 mL"]);

  const flair = new File([new Uint8Array(8)], "sub-01_FLAIR.nii.gz");
  const t1 = new File([new Uint8Array(8)], "sub-01_T1w.nii.gz");
  const entries = buildOutputEntries(flair, t1, {
    mask: new ArrayBuffer(8),
    annotated: new ArrayBuffer(8),
    probability: new ArrayBuffer(8),
    statsCsv: "Num_Lesions,Num_Vox,Lesion_Volume,Num_Lesions_26\n2,2,2.0000,1\n",
    annotatedStatsCsv: "Region,Num_Lesions,Num_Vox,Lesion_Volume,Num_Lesions_26\n",
    tsv: "lesion\tregion\tvoxels\tvolume_ml\tx_mm\ty_mm\tz_mm\n",
    summary: { count: 1, count6: 2, totalMl: 2.0, regions: [] },
    lesions: [{ ml: 2.0 }],
    provenance: {},
  });
  assert.match(entries.stats.description, /6- & 26-connected/);
  assert.match(entries.annotatedStats.description, /6- & 26-connected/);
  assert.match(entries.table.description, /26-connected/);
});

test("recomputeFromEditedMask keeps regional 26-connected counts consistent with edited multi-class lesions", async () => {
  const dims = [6, 6, 6];
  const idx = (x, y, z) => x + 6 * (y + 6 * z);
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  // Existing annotation has 2 periventricular voxels; user paints a diagonally touching 3rd voxel
  // (which recomputeFromEditedMask labels subcortical = 3).
  const existingAnn = new Uint8Array(6 ** 3);
  existingAnn[idx(1, 1, 1)] = 1;
  existingAnn[idx(2, 1, 1)] = 1;
  const editedMask = new Uint8Array(6 ** 3);
  editedMask[idx(1, 1, 1)] = 1;
  editedMask[idx(2, 1, 1)] = 1;
  editedMask[idx(3, 2, 2)] = 1;

  const editedFile = new File([writeHarmonizedNifti({ dims, affine, data: editedMask }, "mask")], "edited.nii");
  const annFile = new File([writeHarmonizedNifti({ dims, affine, data: existingAnn }, "ann")], "ann.nii");
  const res = await recomputeFromEditedMask(editedFile, annFile, {
    stats: "stats.csv",
    table: "lesions.tsv",
    annotatedStats: "ann.csv",
  });
  assert.equal(res.summary.count, 1);
  assert.equal(res.lesions.length, 1);
  assert.equal(res.lesions[0].region, "Periventricular");
  assert.equal(res.summary.regions.find((r) => r.key === "periventricular").numLesions26, 1);
  assert.equal(res.summary.regions.find((r) => r.key === "subcortical").numLesions26, 0);
});
