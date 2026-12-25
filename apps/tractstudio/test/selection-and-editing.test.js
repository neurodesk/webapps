import { test } from "node:test";
import assert from "node:assert/strict";
import { LASSO_MODE, REVIEW_STATE } from "../src/config.js";
import {
  computeVisibilityMask,
  createBundle,
  createTractogram,
  getSelectedIndices,
  getSubsetIndices,
  getUnselectedVisibleIndices,
  invertSelectionMask,
  summarizeReviewStates,
} from "../src/tractogram/model.js";
import { cropTrxToSlab } from "../src/geometry/slab.js";
import { computeVolumeAlphaTransfer } from "../src/viewer/niivue-bridge.js";
import {
  analyticalLinearField,
  generateSyntheticNifti,
  generateSyntheticTractogram,
} from "../src/tractogram/synthetic.js";
import { SegmentSpatialIndex } from "../src/geometry/spatial-index.js";
import { computeAllStreamlineMetrics, computeStreamlineMetrics } from "../src/geometry/metrics.js";
import { pickStreamlineAtCanvasPoint, projectPointToTile } from "../src/selection/picking.js";
import { selectStreamlinesInSphere } from "../src/selection/brush.js";
import { selectStreamlinesInLasso } from "../src/selection/lasso.js";
import { evaluateRoiRules, prepareMaskRoi, ROI_CRITERION, ROI_LOGIC } from "../src/selection/roi.js";
import { EditHistory, replayEditHistory } from "../src/editing/history.js";
import { runQuickBundles } from "../src/clustering/quickbundles.js";
import {
  computeBundleStatistics,
  formatAlongTractCsv,
  sampleScalarAlongTract,
} from "../src/tractometry/quantify.js";
import {
  clearDerivedTractPanels,
  renderAlongTractProfileSvg,
  renderLengthHistogramSvg,
} from "../src/ui/charts.js";

function makeSyntheticTract() {
  const synth = generateSyntheticTractogram({
    callosalCount: 10,
    cstCount: 10,
    arcuateCount: 8,
    includeAnomalies: true,
  });
  const tract = createTractogram({
    name: synth.name,
    format: "tck",
    vertices: synth.vertices,
    offsets: synth.offsets,
    sha256: "a".repeat(64),
    dpv: synth.dpv,
    dps: synth.dps,
    groups: synth.groups,
    weights: synth.weights,
  });
  return { synth, tract };
}

test("Spherical brush detects streamlines crossing the sphere BETWEEN stored vertices and supports submillimetre radii", () => {
  const { synth, tract } = makeSyntheticTract();
  const spatialIndex = new SegmentSpatialIndex(tract.vertices, tract.offsets, tract.bounds);
  const betweenId = synth.anomalyIds.betweenVertices;

  // Endpoints of `betweenVertices` are (-40, 0, 0) and (40, 0, 0) — 40 mm away from origin!
  // A submillimetre 0.25 mm radius brush at (0, 0, 0) MUST hit this streamline.
  const hitsIndexed = selectStreamlinesInSphere(tract, [0, 0, 0], 0.25, { spatialIndex });
  const hitsBrute = selectStreamlinesInSphere(tract, [0, 0, 0], 0.25);
  assert.ok(hitsIndexed.includes(betweenId), "Spatial-indexed brush missed segment crossing between vertices");
  assert.ok(hitsBrute.includes(betweenId), "Brute-force brush missed segment crossing between vertices");
  assert.deepEqual(Array.from(hitsIndexed), Array.from(hitsBrute));

  // Moving sphere 1 mm off-axis in Y misses the 0.25 mm brush.
  const miss = selectStreamlinesInSphere(tract, [0, 1.0, 0], 0.25, { spatialIndex });
  assert.ok(!miss.includes(betweenId));
});

test("Depth-aware 3D picking selects the front-most overlapping streamline", () => {
  // Two horizontal streamlines at the same screen (X, Y) = (0, 0), different Z depths:
  // Streamline 0 at z = -10 (closer in identity ortho where smaller ndcZ is closer),
  // Streamline 1 at z = +10 (farther).
  const vertices = new Float32Array([
    -10, 0, -10, 10, 0, -10,
    -10, 0, 10, 10, 0, 10,
  ]);
  const offsets = new Uint32Array([0, 2, 4]);
  const tract = createTractogram({ name: "depth.tck", format: "tck", vertices, offsets });

  // Column-major orthographic MVP mapping [-20, 20]^3 -> [-1, 1]^3.
  const mvp = new Float32Array([
    0.05, 0, 0, 0,
    0, 0.05, 0, 0,
    0, 0, 0.05, 0,
    0, 0, 0, 1,
  ]);
  const ltwh = [0, 0, 400, 400];
  const centerProj = projectPointToTile(mvp, ltwh, 0, 0, -10);
  assert.ok(centerProj);

  const hit = pickStreamlineAtCanvasPoint(tract, mvp, ltwh, centerProj.x, centerProj.y, {
    tolerancePx: 8,
  });
  assert.ok(hit);
  assert.equal(hit.streamlineId, 0, "Expected closer streamline (ndcZ=-0.5) to win over farther (ndcZ=+0.5)");
  assert.ok(Math.abs(hit.hitMM[2] - -10) < 1e-4);

  // Hide streamline 0 -> streamline 1 should now be picked.
  const hitVisible = pickStreamlineAtCanvasPoint(tract, mvp, ltwh, centerProj.x, centerProj.y, {
    visibilityMask: new Uint8Array([0, 1]),
    tolerancePx: 8,
  });
  assert.ok(hitVisible);
  assert.equal(hitVisible.streamlineId, 1);
});

test("Screen-space lasso supports all four modes accurately", () => {
  // Streamline 0: fully inside box [-5..5, -5..5]
  // Streamline 1: crosses box from (-15, 0) to (15, 0) — endpoints OUTSIDE, segment INSIDE
  // Streamline 2: one endpoint inside (0, 0), other outside (15, 15)
  // Streamline 3: hidden (visibilityMask=0) but inside box
  const vertices = new Float32Array([
    -3, 0, 0, 3, 0, 0,
    -15, 0, 0, 15, 0, 0,
    0, 0, 0, 15, 15, 0,
    -2, 2, 0, 2, 2, 0,
  ]);
  const offsets = new Uint32Array([0, 2, 4, 6, 8]);
  const tract = createTractogram({ name: "lasso.tck", format: "tck", vertices, offsets });
  const mvp = new Float32Array([
    0.05, 0, 0, 0,
    0, 0.05, 0, 0,
    0, 0, 0.05, 0,
    0, 0, 0, 1,
  ]);
  const ltwh = [0, 0, 400, 400]; // 10 px per mm, center (200, 200)
  // Polygon around [-5..5, -5..5] -> canvas pixels [150..250, 150..250]
  const poly = [
    [150, 150],
    [250, 150],
    [250, 250],
    [150, 250],
  ];
  const vis = new Uint8Array([1, 1, 1, 0]);

  const visHit = Array.from(
    selectStreamlinesInLasso(tract, mvp, ltwh, poly, { mode: LASSO_MODE.VISIBLE_INTERSECT, visibilityMask: vis }),
  );
  assert.deepEqual(visHit, [0, 1, 2]);

  const allHit = Array.from(
    selectStreamlinesInLasso(tract, mvp, ltwh, poly, { mode: LASSO_MODE.ALL_INTERSECT, visibilityMask: vis }),
  );
  assert.deepEqual(allHit, [0, 1, 2, 3]);

  const epHit = Array.from(
    selectStreamlinesInLasso(tract, mvp, ltwh, poly, { mode: LASSO_MODE.ENDPOINTS, visibilityMask: vis }),
  );
  assert.deepEqual(epHit, [0, 2]);

  const containedHit = Array.from(
    selectStreamlinesInLasso(tract, mvp, ltwh, poly, { mode: LASSO_MODE.CONTAINED, visibilityMask: vis }),
  );
  assert.deepEqual(containedHit, [0]);
});

test("ROI rules evaluate Sphere, Box, and NIfTI Mask with AND/OR/NOT Boolean logic", () => {
  const { synth, tract } = makeSyntheticTract();
  // Inclusion sphere around mid-sagittal callosum (0, -10, 30) r=18, exclusion box around origin.
  const rois = [
    {
      id: "r1",
      name: "Callosum mid",
      type: "sphere",
      center: [0, -10, 30],
      radiusMm: 18,
      logic: ROI_LOGIC.INCLUDE_AND,
      criterion: ROI_CRITERION.ANY,
    },
    {
      id: "r2",
      name: "Exclude origin",
      type: "box",
      center: [0, 0, 0],
      halfExtents: [5, 5, 5],
      logic: ROI_LOGIC.EXCLUDE_NOT,
      criterion: ROI_CRITERION.ANY,
    },
  ];
  const hits = evaluateRoiRules(tract, rois);
  assert.ok(hits.length >= 8, `Expected callosal streamlines to match, got ${hits.length}`);
  assert.ok(!hits.includes(synth.anomalyIds.betweenVertices), "Exclusion box should reject origin-crossing streamline");

  // NIfTI binary mask ROI around outlier streamline [48..54, 34..46, -22..2].
  const maskVol = generateSyntheticNifti({
    dims: [20, 20, 20],
    affine: [
      [2, 0, 0, 35],
      [0, 2, 0, 20],
      [0, 0, 2, -30],
      [0, 0, 0, 1],
    ],
    valueFn: (x, y, z) => (x >= 46 && x <= 56 && y >= 32 && y <= 48 && z >= -24 && z <= 4 ? 1 : 0),
  });
  const maskRoi = prepareMaskRoi({
    id: "m1",
    name: "Outlier mask",
    data: maskVol.data,
    dims: maskVol.dims,
    affine: maskVol.affine,
    logic: ROI_LOGIC.INCLUDE_AND,
    criterion: ROI_CRITERION.BOTH_ENDPOINTS,
  });
  const maskHits = Array.from(evaluateRoiRules(tract, [maskRoi]));
  assert.deepEqual(maskHits, [synth.anomalyIds.outlier]);
});

test("Non-destructive editing history supports Undo/Redo and exact deterministic replay", () => {
  const { synth, tract } = makeSyntheticTract();
  const history = new EditHistory({
    sourceId: tract.id,
    sourceName: tract.name,
    sourceFormat: tract.format,
    sourceSha256: tract.sha256,
    streamlineCount: tract.streamlineCount,
  });

  history.applyClassification(tract, [synth.anomalyIds.outlier, synth.anomalyIds.loop], REVIEW_STATE.REJECTED, {
    operation: "reject-brush",
    selectionMode: "sphere-brush",
    spatialParams: { center: [8, 12, 18], radiusMm: 12 },
  });
  history.applyClassification(tract, [0, 1, 2], REVIEW_STATE.ACCEPTED, {
    operation: "accept-selection",
  });
  history.applyClassification(tract, [synth.anomalyIds.kink], REVIEW_STATE.UNCERTAIN, {
    operation: "flag-uncertain",
  });

  const beforeUndo = Uint8Array.from(tract.reviewState);
  assert.equal(summarizeReviewStates(tract).rejected, 2);
  assert.equal(summarizeReviewStates(tract).accepted, 3);
  assert.equal(summarizeReviewStates(tract).uncertain, 1);

  // Undo last two ops, then redo both.
  history.undo(tract);
  assert.equal(summarizeReviewStates(tract).uncertain, 0);
  history.undo(tract);
  assert.equal(summarizeReviewStates(tract).accepted, 0);
  history.redo(tract);
  history.redo(tract);
  assert.deepEqual(Array.from(tract.reviewState), Array.from(beforeUndo));

  // Serialize to JSON and replay onto a fresh copy of the same tractogram.
  const exported = JSON.parse(JSON.stringify(history.toJSON(tract)));
  assert.equal(exported.schemaVersion, "tractstudio-history/1.0");
  assert.equal(exported.operations.length, 3);

  const fresh = makeSyntheticTract().tract;
  replayEditHistory(fresh, exported);
  assert.deepEqual(Array.from(fresh.reviewState), Array.from(beforeUndo));
});

test("Geometric QC metrics accurately identify synthetic loop and sharp hairpin kink", () => {
  const { synth, tract } = makeSyntheticTract();
  const metrics = computeAllStreamlineMetrics(tract);
  assert.equal(metrics.isLoop[synth.anomalyIds.loop], 1, "Loop anomaly should be flagged as isLoop");
  assert.ok(metrics.maxTurningAngleDeg[synth.anomalyIds.kink] > 140, "Hairpin kink should exceed 140 deg turning angle");
  // Valid callosal streamlines should have low turning angles and not be loops.
  assert.equal(metrics.isLoop[0], 0);
  assert.ok(metrics.maxTurningAngleDeg[0] < 30);
  const resampledCheck = computeStreamlineMetrics(tract.vertices, tract.offsets[0], tract.offsets[1], {
    resampleStepMm: 2.0,
  });
  assert.ok(resampledCheck.lengthMm > 70);
});

test("QuickBundles clustering separates distinct anatomical bundles and isolates spatial outlier", () => {
  const { synth, tract } = makeSyntheticTract();
  const all = Uint32Array.from({ length: tract.streamlineCount }, (_, i) => i);
  const clusters = runQuickBundles(tract, all, { thresholdMm: 18, numPoints: 12 });
  assert.ok(clusters.length >= 4, `Expected >= 4 clusters, got ${clusters.length}`);
  // The isolated outlier should land in a singleton cluster.
  const outlierCluster = clusters.find((c) => c.indices.includes(synth.anomalyIds.outlier));
  assert.ok(outlierCluster);
  assert.equal(outlierCluster.size, 1);
});

test("Trilinear scalar sampling reproduces an analytical linear field on an oblique NIfTI grid to machine precision", () => {
  const vol = generateSyntheticNifti();
  // Create 3 straight streamlines strictly inside the oblique NIfTI volume FOV.
  const vertices = new Float32Array([
    -15, -10, -5, 15, 10, 15,
    -10, 5, 0, 10, 15, 10,
    -20, -15, -10, 20, 15, 20,
  ]);
  const offsets = new Uint32Array([0, 2, 4, 6]);
  const tract = createTractogram({ name: "scalar.tck", format: "tck", vertices, offsets });
  const indices = Uint32Array.from([0, 1, 2]);

  const sampled = sampleScalarAlongTract(tract, indices, { ...vol, name: "linear_field.nii" }, {
    numNodes: 25,
    interpolation: "trilinear",
  });
  assert.equal(sampled.outOfBoundsSamples, 0);
  // Midpoint of streamline 0 is (0, 0, 5) -> exact linear field mean equals analyticalLinearField(0, 0, 5).
  const expected0 = analyticalLinearField(0, 0, 5);
  assert.ok(
    Math.abs(sampled.perStreamlineMean[0] - expected0) < 1e-4,
    `Expected ${expected0}, got ${sampled.perStreamlineMean[0]}`,
  );

  const stats = computeBundleStatistics(tract, indices, { volume: vol });
  assert.equal(stats.streamlineCount, 3);
  assert.ok(stats.occupiedVolume.voxelCount > 0);
  assert.ok(stats.occupiedVolume.volumeMm3 > 0);

  const csv = formatAlongTractCsv(sampled.profile, sampled.profile);
  assert.ok(csv.startsWith("node,position_fraction,orig_mean"));
});

test("cropTrxToSlab clips crossing segments exactly without mutating source geometry", () => {
  // Streamline 0: crosses slab z in [-5, 5] linearly from (0,0,-20) to (20,10,20)
  // Streamline 1: completely outside slab (z = 30..40)
  // Streamline 2: dips into slab twice (U-shape crossing z in [-5, 5] on both legs)
  const vertices = new Float32Array([
    0, 0, -20, 20, 10, 20,
    0, 0, 30, 10, 0, 40,
    -10, 0, -10, -10, 0, 10, 10, 0, 10, 10, 0, -10,
  ]);
  const snapshot = Float32Array.from(vertices);
  const offsets = new Uint32Array([0, 2, 4, 8]);
  const trx = {
    vertices,
    offsets,
    dpv: { fa: new Float32Array([0, 1, 0.5, 0.5, 0, 1, 1, 0]) },
    dps: { weight: new Float32Array([2.5, 9.0, 1.25]) },
    groups: {
      bundleA: Uint32Array.from([0, 1]),
      bundleB: Uint32Array.from([2]),
    },
  };

  const cropped = cropTrxToSlab(trx, { axis: 2, centerMm: 0, thicknessMm: 10 });
  // Source vertices must remain completely unchanged.
  assert.deepEqual(Array.from(vertices), Array.from(snapshot));

  // Expect 3 clipped pieces: 1 from streamline 0, 0 from streamline 1, 2 from streamline 2.
  assert.equal(cropped.offsets.length - 1, 3);
  assert.deepEqual(Array.from(cropped.sourceStreamlineMap), [0, 2, 2]);
  assert.deepEqual(Array.from(cropped.groups.bundleA), [0]);
  assert.deepEqual(Array.from(cropped.groups.bundleB), [1, 2]);
  assert.deepEqual(Array.from(cropped.dps.weight), [2.5, 1.25, 1.25]);

  // Verify exact boundary plane intersection for streamline 0: t0 = 0.375, t1 = 0.625.
  const s0Start = cropped.offsets[0];
  assert.ok(Math.abs(cropped.vertices[s0Start * 3] - 7.5) < 1e-5);
  assert.ok(Math.abs(cropped.vertices[s0Start * 3 + 1] - 3.75) < 1e-5);
  assert.ok(Math.abs(cropped.vertices[s0Start * 3 + 2] - -5) < 1e-5);
  assert.ok(Math.abs(cropped.vertices[(s0Start + 1) * 3] - 12.5) < 1e-5);
  assert.ok(Math.abs(cropped.vertices[(s0Start + 1) * 3 + 1] - 6.25) < 1e-5);
  assert.ok(Math.abs(cropped.vertices[(s0Start + 1) * 3 + 2] - 5) < 1e-5);
  assert.ok(Math.abs(cropped.dpv.fa[s0Start] - 0.375) < 1e-5);
  assert.ok(Math.abs(cropped.dpv.fa[s0Start + 1] - 0.625) < 1e-5);
});

test("Invert selection and Keep-only isolate selected visible streamlines reversibly", () => {
  const { tract } = makeSyntheticTract();
  const n = tract.streamlineCount;
  const history = new EditHistory({
    sourceId: tract.id,
    sourceName: tract.name,
    sourceFormat: tract.format,
    sourceSha256: tract.sha256,
    streamlineCount: n,
  });

  // Pre-reject streamline 5 so it is hidden when showRejected=false.
  history.applyClassification(tract, [5], REVIEW_STATE.REJECTED, { operation: "pre-reject" });
  const visMask = computeVisibilityMask(tract, { showRejected: false, showUncertain: true });

  // Select [0, 1, 2], invert selection across visible streamlines, then reject inverted set.
  tract.selection[0] = 1;
  tract.selection[1] = 1;
  tract.selection[2] = 1;
  const invertedCount = invertSelectionMask(tract, visMask);
  assert.equal(invertedCount, n - 4); // n total - 1 hidden rejected - 3 originally selected
  assert.equal(tract.selection[0], 0);
  assert.equal(tract.selection[1], 0);
  assert.equal(tract.selection[2], 0);
  assert.equal(tract.selection[5], 0, "Hidden rejected streamline must stay unselected on invert");
  assert.equal(tract.selection[3], 1);

  const invertedIds = getSelectedIndices(tract);
  history.applyClassification(tract, invertedIds, REVIEW_STATE.REJECTED, { operation: "reject-inverted" });
  assert.deepEqual(Array.from(getSubsetIndices(tract, "retained")), [0, 1, 2]);

  // Undo restores everything except pre-rejected #5, then test one-shot Keep-only helper.
  history.undo(tract);
  assert.equal(summarizeReviewStates(tract).retained, n - 1);

  tract.selection.fill(0);
  tract.selection[0] = 1;
  tract.selection[2] = 1;
  const toReject = getUnselectedVisibleIndices(tract, visMask);
  assert.equal(toReject.length, n - 3);
  assert.ok(!toReject.includes(0) && !toReject.includes(2) && !toReject.includes(5));
  history.applyClassification(tract, toReject, REVIEW_STATE.REJECTED, { operation: "keep-only-selected" });
  assert.deepEqual(Array.from(getSubsetIndices(tract, "retained")), [0, 2]);

  history.undo(tract);
  assert.equal(summarizeReviewStates(tract).retained, n - 1);
});

test("computeVolumeAlphaTransfer scales per-voxel LUT alpha smoothly in Volume mode while keeping 2D slices bright", () => {
  const full = computeVolumeAlphaTransfer(1.0, "composite");
  assert.equal(full.maxLutAlpha, 128);
  assert.equal(full.volumeOpacity, 1.0);
  assert.equal(full.meshXRay, 0);

  const mid = computeVolumeAlphaTransfer(0.35, "composite");
  assert.ok(mid.maxLutAlpha >= 3 && mid.maxLutAlpha <= 10, `Expected deep volumetric alpha 3..10, got ${mid.maxLutAlpha}`);
  assert.equal(mid.volumeOpacity, 1.0, "2D slices stay full brightness while 3D volume penetrates inside");
  assert.ok(mid.meshXRay > 0.5 && mid.meshXRay < 0.8);

  const deep = computeVolumeAlphaTransfer(0.2, "composite");
  assert.equal(deep.maxLutAlpha, 3);
  assert.equal(deep.volumeOpacity, 1.0);

  const ghost = computeVolumeAlphaTransfer(0.1, "composite");
  assert.equal(ghost.maxLutAlpha, 3);
  assert.ok(Math.abs(ghost.volumeOpacity - 0.5) < 1e-6);

  const hidden = computeVolumeAlphaTransfer(0, "composite");
  assert.equal(hidden.volumeOpacity, 0);
  assert.equal(hidden.meshXRay, 0);

  const slices = computeVolumeAlphaTransfer(0.4, "slices");
  assert.equal(slices.maxLutAlpha, 128);
  assert.ok(Math.abs(slices.volumeOpacity - 0.4) < 1e-6);
  assert.ok(Math.abs(slices.meshXRay - 0.6) < 1e-6);
});

test("computeBundleStatistics shares histogram bin edges when histogramRange is provided and charts escape quotes", () => {
  const { tract } = makeSyntheticTract();
  const allIds = getSubsetIndices(tract, "all");
  const origStats = computeBundleStatistics(tract, allIds);
  // Keep only the first 5 streamlines (a much narrower length range than the full dataset).
  const narrowIds = Uint32Array.from([0, 1, 2, 3, 4]);
  const refStats = computeBundleStatistics(tract, narrowIds, {
    histogramRange: [origStats.length.min, origStats.length.max],
  });
  assert.equal(refStats.lengthHistogram.length, origStats.lengthHistogram.length);
  for (let i = 0; i < origStats.lengthHistogram.length; i += 1) {
    assert.ok(Math.abs(refStats.lengthHistogram[i].startMm - origStats.lengthHistogram[i].startMm) < 1e-6);
    assert.ok(Math.abs(refStats.lengthHistogram[i].endMm - origStats.lengthHistogram[i].endMm) < 1e-6);
  }
  const histSvg = renderLengthHistogramSvg(origStats.lengthHistogram, refStats.lengthHistogram);
  assert.ok(histSvg.includes("<svg"));

  const profSvg = renderAlongTractProfileSvg(
    [
      { positionFraction: 0, mean: 0.4, sd: 0.05 },
      { positionFraction: 1, mean: 0.6, sd: 0.05 },
    ],
    null,
    'FA "quoted" map',
  );
  assert.ok(profSvg.includes('aria-label="Along-tract FA &quot;quoted&quot; map profile"'));
});

test("replayEditHistory restores saved custom bundles and visibility", () => {
  const { tract } = makeSyntheticTract();
  const history = new EditHistory({
    sourceId: tract.id,
    sourceName: tract.name,
    sourceFormat: tract.format,
    sourceSha256: tract.sha256,
    streamlineCount: tract.streamlineCount,
  });
  history.applyClassification(tract, [0, 1], REVIEW_STATE.ACCEPTED, { operation: "accept" });
  const origBundleCount = tract.bundles.length;
  tract.bundles.push({
    id: "bundle_custom",
    tractogramId: tract.id,
    name: "Custom_CST",
    indices: Uint32Array.from([2, 3, 4]),
    color: [107, 196, 109, 255],
    visible: false,
    isPrimary: false,
  });
  const saved = history.toJSON(tract);

  const { tract: fresh } = makeSyntheticTract();
  replayEditHistory(fresh, saved);
  assert.equal(fresh.bundles.length, origBundleCount + 1);
  const custom = fresh.bundles.at(-1);
  assert.equal(custom.name, "Custom_CST");
  assert.equal(custom.visible, false);
  assert.deepEqual(Array.from(custom.indices), [2, 3, 4]);
  assert.equal(fresh.reviewState[0], REVIEW_STATE.ACCEPTED);
});

test("Slab clip planes exclude clipped-away streamline segments during picking and lasso", () => {
  const vertices = new Float32Array([
    -10, 0, -20, 10, 0, -20, // Streamline 0: at z = -20 (outside slab [-5, 5])
    -10, 0, 0, 10, 0, 0,     // Streamline 1: at z = 0 (inside slab [-5, 5])
  ]);
  const offsets = new Uint32Array([0, 2, 4]);
  const tract = createTractogram({ name: "slab-pick.tck", format: "tck", vertices, offsets });
  const mvp = new Float32Array([
    0.05, 0, 0, 0,
    0, 0.05, 0, 0,
    0, 0, 0.01, 0,
    0, 0, 0, 1,
  ]);
  const ltwh = [0, 0, 200, 200];
  const slabPlanes = [
    { normal: [0, 0, 1], point: [0, 0, 5] },
    { normal: [0, 0, -1], point: [0, 0, -5] },
  ];
  // Without slab clip planes, streamline 0 (closer z = -20) wins at canvas center (100, 100).
  const unclipped = pickStreamlineAtCanvasPoint(tract, mvp, ltwh, 100, 100, { tolerancePx: 8 });
  assert.equal(unclipped?.streamlineId, 0);
  // With slab clip planes, streamline 0 is clipped out so streamline 1 is picked.
  const clipped = pickStreamlineAtCanvasPoint(tract, mvp, ltwh, 100, 100, {
    tolerancePx: 8,
    worldClipPlanes: slabPlanes,
  });
  assert.equal(clipped?.streamlineId, 1);

  const lassoBox = [[80, 80], [120, 80], [120, 120], [80, 120]];
  const lassoHits = selectStreamlinesInLasso(tract, mvp, ltwh, lassoBox, {
    mode: LASSO_MODE.VISIBLE_INTERSECT,
    worldClipPlanes: slabPlanes,
  });
  assert.deepEqual(Array.from(lassoHits), [1]);

  // Two-point streamline crossing straight through the slab (both endpoints outside [-5, 5])
  // MUST be pickable, lassoable, and brushable inside the slab, and NOT outside it.
  const crossing = createTractogram({
    name: "slab-crossing.tck",
    format: "tck",
    vertices: new Float32Array([0, 0, -20, 0, 0, 20]),
    offsets: new Uint32Array([0, 2]),
  });
  const crossPick = pickStreamlineAtCanvasPoint(crossing, mvp, ltwh, 100, 100, {
    tolerancePx: 8,
    worldClipPlanes: slabPlanes,
  });
  assert.equal(crossPick?.streamlineId, 0);
  const crossLasso = selectStreamlinesInLasso(crossing, mvp, ltwh, lassoBox, {
    mode: LASSO_MODE.VISIBLE_INTERSECT,
    worldClipPlanes: slabPlanes,
  });
  assert.deepEqual(Array.from(crossLasso), [0]);
  // Brush inside the slab hits the crossing segment; brush outside the slab at z=15 misses it.
  const brushInside = selectStreamlinesInSphere(crossing, [0, 0, 0], 3, { worldClipPlanes: slabPlanes });
  assert.deepEqual(Array.from(brushInside), [0]);
  const brushOutside = selectStreamlinesInSphere(crossing, [0, 0, 15], 3, { worldClipPlanes: slabPlanes });
  assert.deepEqual(Array.from(brushOutside), []);
});

test("Failed replayEditHistory is transactional and leaves live tractogram untouched", () => {
  const { tract } = makeSyntheticTract();
  const history = new EditHistory({
    sourceId: tract.id,
    sourceName: tract.name,
    sourceFormat: tract.format,
    sourceSha256: tract.sha256,
    streamlineCount: tract.streamlineCount,
  });
  history.applyClassification(tract, [3], REVIEW_STATE.ACCEPTED, { operation: "live-accept" });
  const liveSnapshot = Array.from(tract.reviewState);
  const liveVert0 = tract.vertices[0];

  const badHistory = history.toJSON(tract);
  badHistory.operations.push({
    seq: 99,
    kind: "classification",
    operation: "corrupt",
    affectedIds: [0, 1],
    newState: "nonexistent-state",
  });
  assert.throws(() => replayEditHistory(tract, badHistory), /Unknown review state/);
  assert.deepEqual(Array.from(tract.reviewState), liveSnapshot, "Live review states must remain intact on failed replay");
  assert.equal(tract.vertices[0], liveVert0, "Live vertices must remain intact on failed replay");

  // Inherited Object.prototype property names like "constructor" must also be rejected transactionally.
  const protoHistory = history.toJSON(tract);
  protoHistory.operations.push({
    seq: 100,
    kind: "classification",
    operation: "proto-pollution",
    affectedIds: [0],
    newState: "constructor",
  });
  assert.throws(() => replayEditHistory(tract, protoHistory), /Unknown review state/);
  assert.deepEqual(Array.from(tract.reviewState), liveSnapshot, "Prototype property state name must not overwrite live state");

  // Restoring a bundle with explicit `bundle_N` ID must advance the allocator past N to avoid collisions.
  const reserved = createBundle({ id: "bundle_9999", tractogramId: tract.id, name: "Restored", indices: [0] });
  const allocated = createBundle({ tractogramId: tract.id, name: "NewBundle", indices: [1] });
  assert.equal(reserved.id, "bundle_9999");
  assert.notEqual(allocated.id, reserved.id);
  assert.equal(allocated.id, "bundle_10000");
});

test("Mask ROI DDA handles submillimetre 0.1 mm gaps and 1 mm diagonal crossings exactly", () => {
  // 1) 3x1x1 mask with 0.1 mm voxels: [1, 0, 1].
  const submmRoi = prepareMaskRoi({
    id: "roi_submm",
    name: "submm_gap.nii",
    data: new Float32Array([1, 0, 1]),
    dims: [3, 1, 1],
    affine: [
      [0.1, 0, 0, 0],
      [0, 0.1, 0, 0],
      [0, 0, 0.1, 0],
      [0, 0, 0, 1],
    ],
    logic: ROI_LOGIC.INCLUDE_AND,
    criterion: ROI_CRITERION.CONTAINED,
  });
  const submmTract = createTractogram({
    name: "submm.tck",
    format: "tck",
    vertices: new Float32Array([
      0, 0, 0, 0.2, 0, 0,  // Crosses 0.1 mm gap at voxel 1 -> must NOT be contained
      0, 0, 0, 0.02, 0, 0, // Entirely inside voxel 0 -> contained
    ]),
    offsets: new Uint32Array([0, 2, 4]),
  });
  assert.deepEqual(Array.from(evaluateRoiRules(submmTract, [submmRoi])), [1]);

  // 2) 2x2x1 1 mm mask where only voxel (1, 0, 0) is 1, crossed obliquely by a segment from (0.4, 0.4, 0) -> (1.6, -0.4, 0).
  const diagData = new Float32Array([0, 1, 0, 0]); // index = i + 2*j -> (1, 0, 0) = 1
  const diagRoi = prepareMaskRoi({
    id: "roi_diag",
    name: "diag.nii",
    data: diagData,
    dims: [2, 2, 1],
    affine: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
    logic: ROI_LOGIC.INCLUDE_AND,
    criterion: ROI_CRITERION.ANY,
  });
  const diagTract = createTractogram({
    name: "diag.tck",
    format: "tck",
    vertices: new Float32Array([
      0.0, 1.0, 0.0, 1.4, -0.4, 0.0, // Crosses corner/interior of (1, 0, 0)
      0.0, 1.0, 0.0, 0.0, 1.4, 0.0,  // Stays in (0, 1, 0) only -> miss
    ]),
    offsets: new Uint32Array([0, 2, 4]),
  });
  assert.deepEqual(Array.from(evaluateRoiRules(diagTract, [diagRoi])), [0]);
});

test("Mask ROI Full containment rejects two-point segments crossing a 0-voxel gap (1, 0, 1)", () => {
  // 3x1x1 mask along X: voxel 0 = 1, voxel 1 = 0, voxel 2 = 1.
  const data = new Float32Array([1, 0, 1]);
  const roi = prepareMaskRoi({
    id: "roi_gap",
    name: "gap_mask.nii",
    data,
    dims: [3, 1, 1],
    affine: [
      [10, 0, 0, 0],
      [0, 10, 0, 0],
      [0, 0, 10, 0],
      [0, 0, 0, 1],
    ],
    logic: ROI_LOGIC.INCLUDE_AND,
    criterion: ROI_CRITERION.CONTAINED,
  });
  const tract = createTractogram({
    name: "gap.tck",
    format: "tck",
    vertices: new Float32Array([
      0, 0, 0, 20, 0, 0, // Streamline 0: endpoints in voxels 0 & 2, crosses voxel 1 (0-gap)
      0, 0, 0, 2, 0, 0,  // Streamline 1: stays entirely inside voxel 0
    ]),
    offsets: new Uint32Array([0, 2, 4]),
  });
  const hits = evaluateRoiRules(tract, [roi]);
  assert.deepEqual(Array.from(hits), [1]);
});

test("clearDerivedTractPanels hides stale scalar summary and clears along-tract chart and QC text", () => {
  const scalarSummary = {
    hidden: false,
    textContent: "mni152.nii.gz (trilinear): Refined 67.3349 +/- 1.9081 vs Orig 67.3349",
  };
  const profileChartHost = {
    innerHTML: '<svg class="ts-chart"></svg>',
  };
  const qcSummary = {
    textContent: "Flagged 2 of 13 streamlines into selection for review.",
  };

  clearDerivedTractPanels({ scalarSummary, profileChartHost, qcSummary });

  assert.equal(scalarSummary.hidden, true);
  assert.equal(scalarSummary.textContent, "");
  assert.equal(profileChartHost.innerHTML, "");
  assert.equal(qcSummary.textContent, "");
});

test("commitTractogram populates scalar options before mounting so scalar-colouring uses a valid key on the new tractogram", async () => {
  const { readFileSync } = await import("node:fs");
  const mainSource = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const commitStart = mainSource.indexOf("async function commitTractogram(");
  assert.ok(commitStart >= 0, "commitTractogram should exist in main.js");
  const commitEnd = mainSource.indexOf("async function commitVolumes(", commitStart);
  assert.ok(commitEnd > commitStart);
  const commitBody = mainSource.slice(commitStart, commitEnd);
  const popIdx = commitBody.indexOf("populateScalarOptions()");
  const mountIdx = commitBody.indexOf("bridge.mountTractogram(");
  assert.ok(popIdx >= 0 && mountIdx >= 0);
  assert.ok(
    popIdx < mountIdx,
    "populateScalarOptions() must run before bridge.mountTractogram() so the mounted tractogram uses the new scalar key",
  );
});
