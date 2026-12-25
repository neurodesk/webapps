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
import { buildOutputEntries, lesionStatistics, lesionSummary } from "../src/outputs.js";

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

test("n-seg-1-08: lesionStatistics uses 26-connected region counts and result rows label connectivity", () => {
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
    statsCsv: "Num_Lesions,Num_Lesions_26,Num_Vox,Lesion_Volume\n2,1,2,2.0000\n",
    annotatedStatsCsv: "Region,Num_Lesions,Num_Lesions_26,Num_Vox,Lesion_Volume\n",
    tsv: "lesion\tregion\tvoxels\tvolume_ml\tx_mm\ty_mm\tz_mm\n",
    summary: { count: 1, count6: 2, totalMl: 2.0, regions: [] },
    lesions: [{ ml: 2.0 }],
    provenance: {},
  });
  assert.match(entries.stats.description, /6- & 26-connected/);
  assert.match(entries.annotatedStats.description, /6- & 26-connected/);
  assert.match(entries.table.description, /26-connected/);
});
