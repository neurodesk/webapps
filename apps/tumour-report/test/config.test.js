import assert from "node:assert/strict";
import test from "node:test";
import automation from "../automation.json" with { type: "json" };
import {
  TUMOUR_TYPE_LABELS,
  brainColormap,
  formatRegionName,
  formatTractName,
  geometryMatches,
  maskLabelOptions,
  modeHint,
  parseMaskLabelsChoice,
  runButtonLabel,
  shouldClearMaskOnT1cLoad,
  statusSummary,
  tumourColormap,
} from "../src/config.js";

test("every tumour type offered by automation has the corresponding T1c label", () => {
  const types = automation.operations.analyze.parameters.tumourType.enum;
  assert.deepEqual(new Set(Object.keys(TUMOUR_TYPE_LABELS)), new Set(types));
  assert.equal(TUMOUR_TYPE_LABELS.glioblastoma, "Glioblastoma (T1c)");
  assert.equal(TUMOUR_TYPE_LABELS.meningioma, "Meningioma (T1c)");
  assert.equal(TUMOUR_TYPE_LABELS.metastasis, "Brain metastasis (T1c)");
});

test("modeHint stays within the 90-character visible-help limit", () => {
  const cases = [
    { hasT1c: false, hasMask: false, computeMniReport: true, skullStripped: false },
    { hasT1c: true, hasMask: false, computeMniReport: true, skullStripped: false },
    { hasT1c: true, hasMask: false, computeMniReport: false, skullStripped: true },
    { hasT1c: true, hasMask: true, computeMniReport: true, skullStripped: false },
    { hasT1c: true, hasMask: true, needsMaskLabels: true, computeMniReport: true, skullStripped: false },
    { hasT1c: true, hasMask: true, computeMniReport: false, skullStripped: false },
  ];
  for (const params of cases) {
    const hint = modeHint(params);
    assert.ok(hint.length > 0 && hint.length <= 90, `hint too long (${hint.length}): ${hint}`);
  }
});

test("runButtonLabel adapts to supplied-mask mode", () => {
  assert.equal(runButtonLabel({ hasMask: false }), "Segment & characterize");
  assert.equal(runButtonLabel({ hasMask: true }), "Characterize mask");
});

test("colormaps declare transparent background and visible label", () => {
  for (const map of [tumourColormap(), brainColormap()]) {
    assert.equal(map.A[0], 0);
    assert.ok(map.A[1] > 0);
    assert.equal(map.labels.length, 2);
  }
});

test("region and tract names format cleanly", () => {
  assert.equal(formatRegionName("frontal_left"), "Frontal (L)");
  assert.equal(formatRegionName("parietal_right"), "Parietal (R)");
  assert.equal(formatRegionName("brain_stem_"), "Brain stem");
  assert.equal(formatTractName("Cortico_Spinal_left"), "Cortico Spinal (L)");
  assert.equal(formatTractName("Anterior_Commissure"), "Anterior Commissure");
});

test("statusSummary handles empty, single and multifocal reports", () => {
  assert.equal(statusSummary({ morphometry: { lesionCount: 0, totalVolumeMl: 0 } }), "Report ready · No lesions segmented");
  assert.equal(statusSummary({ morphometry: { lesionCount: 1, totalVolumeMl: 4.56 } }), "Report ready · 1 lesion · 4.6 mL");
  assert.equal(statusSummary({ morphometry: { lesionCount: 3, totalVolumeMl: 12.18 } }), "Report ready · 3 lesions · 12.2 mL");
});

test("geometryMatches compares dims and full 4x4 affine matrices", () => {
  const base = [[1, 0, 0, -10], [0, 1, 0, -20], [0, 0, 1, -30], [0, 0, 0, 1]];
  const translated = [[1, 0, 0, 32], [0, 1, 0, -20], [0, 0, 1, -30], [0, 0, 0, 1]];
  const scaled = [[2, 0, 0, -10], [0, 1, 0, -20], [0, 0, 1, -30], [0, 0, 0, 1]];
  assert.equal(geometryMatches({ dims: [64, 64, 40], affine: base }, { dims: [64, 64, 40], affine: base }), true);
  assert.equal(geometryMatches({ dims: [64, 64, 40], affine: base }, { dims: [64, 64, 41], affine: base }), false);
  assert.equal(geometryMatches({ dims: [64, 64, 40], affine: base }, { dims: [64, 64, 40], affine: translated }), false);
  assert.equal(geometryMatches({ dims: [64, 64, 40], affine: base }, { dims: [64, 64, 40], affine: scaled }), false);
});

test("shouldClearMaskOnT1cLoad clears a prior patient mask even when grids match", () => {
  const sameGrid = { dims: [240, 240, 155], affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] };
  const otherGrid = { dims: [182, 218, 182], affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] };
  // Replacing an existing T1c clears the previous mask even on the same atlas grid.
  assert.equal(shouldClearMaskOnT1cLoad({
    hadT1c: true,
    hasMask: true,
    t1cDescription: sameGrid,
    maskDescription: sameGrid,
  }), true);
  // Loading the first T1c after an aligned mask was pre-loaded keeps the mask.
  assert.equal(shouldClearMaskOnT1cLoad({
    hadT1c: false,
    hasMask: true,
    t1cDescription: sameGrid,
    maskDescription: sameGrid,
  }), false);
  // Loading the first T1c when a pre-loaded mask is on a different grid clears the mask.
  assert.equal(shouldClearMaskOnT1cLoad({
    hadT1c: false,
    hasMask: true,
    t1cDescription: sameGrid,
    maskDescription: otherGrid,
  }), true);
});

test("maskLabelOptions offers BraTS tumour core 1+3 and explicit label choices for multi-label masks", () => {
  const brats = maskLabelOptions([1, 2, 3]);
  assert.equal(brats[0].value, "");
  assert.equal(brats[1].value, "1,3");
  assert.match(brats[1].label, /1 \+ 3/);
  assert.ok(brats.some((o) => o.value === "all"));
  assert.deepEqual(parseMaskLabelsChoice("1,3"), [1, 3]);
  assert.equal(parseMaskLabelsChoice("all"), "all");
  assert.equal(parseMaskLabelsChoice(""), null);
  assert.equal(parseMaskLabelsChoice("   "), null);
  assert.equal(parseMaskLabelsChoice([]), null);
  assert.throws(() => parseMaskLabelsChoice("1,3a"), /Invalid mask label "3a"/);
  assert.throws(() => parseMaskLabelsChoice("1,0"), /Invalid mask label "0"/);
  assert.throws(() => parseMaskLabelsChoice("1,"), /Invalid mask label ""/);
});
