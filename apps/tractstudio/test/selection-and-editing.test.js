import { test } from "node:test";
import assert from "node:assert/strict";
import { LASSO_MODE, REVIEW_STATE } from "../src/config.js";
import { createTractogram, summarizeReviewStates } from "../src/tractogram/model.js";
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
