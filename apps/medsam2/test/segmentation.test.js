import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessPreviewMask,
  boxFromCorners,
  canRefineFromPending,
  clampMaskInput,
  clickPixel,
  commitObject3D,
  decoderInputs,
  exampleViewOptions,
  maskIou,
  measureObjects3D,
  objectsTsv,
  parsePrompts,
  previewStatusMessage,
  promptsEqual,
  reconcileObjectsFromLabels,
  resolvePropagationMaskInput,
  selectMaskAndPtr,
  stabilityScore,
  thresholdMask,
  uncommitObject,
  useMultimaskForPrompt,
} from "../src/segmentation.js";
import { LOW_RES_SIZE } from "../src/volume.js";
import { labelColour, overlayRgba } from "../src/display.js";

test("boxFromCorners and clickPixel clamp and validate coordinates", () => {
  assert.deepEqual(boxFromCorners([30.2, 40.6], [10.4, 5.1], 100, 80), [10, 5, 30, 41]);
  assert.equal(boxFromCorners([10, 10], [10, 20], 100, 80), null);
  assert.deepEqual(clickPixel(4.9, 1.1, 10, 10), [4, 1]);
  assert.equal(clickPixel(10, 0, 10, 10), null);
});

test("decoderInputs scales coordinates to 512×512 with box corners first", () => {
  const inputs = decoderInputs({ box: [50, 25, 100, 75], points: [[25, 50, 1]] }, 200, 100);
  assert.deepEqual([...inputs.labels], [2, 3, 1]);
  assert.deepEqual([...inputs.coords], [128, 128, 256, 384, 64, 256]);
  assert.equal(useMultimaskForPrompt({ box: null, points: [[10, 10, 1]] }), true);
  assert.equal(useMultimaskForPrompt({ box: [0, 0, 10, 10], points: [] }), false);
  assert.equal(useMultimaskForPrompt({ box: null, points: [[1, 1, 1], [2, 2, 0]] }), false);
});

test("selectMaskAndPtr implements SAM 2 dynamic_multimask_via_stability and ptr rules", () => {
  const plane = LOW_RES_SIZE * LOW_RES_SIZE;
  const lowMasks = new Float32Array(4 * plane);
  // Token 0 unstable: half in (-0.05, +0.05], half > +0.05 -> stability = 0.5 < 0.98
  lowMasks.fill(0.01, 0, plane / 2);
  lowMasks.fill(1.0, plane / 2, plane);
  lowMasks.fill(2.0, 2 * plane, 3 * plane);
  assert.ok(Math.abs(stabilityScore(lowMasks, 0, plane) - 0.5) < 1e-6);

  const ious = Float32Array.of(0.95, 0.4, 0.9, 0.6);
  const objPtrs = Float32Array.from({ length: 4 * 256 }, (_, i) => Math.floor(i / 256) + 1);
  // Single-mask mode (multimaskOutput=false) with unstable token 0 falls back to token 2 mask,
  // while keeping token 0 object pointer (SAM 2 MaskDecoder.forward rule).
  const fallback = selectMaskAndPtr(lowMasks, ious, objPtrs, false);
  assert.equal(fallback.token, 2);
  assert.equal(fallback.objPtr[0], 1);

  // Multimask mode picks token 2 for both mask and object pointer.
  const multi = selectMaskAndPtr(lowMasks, ious, objPtrs, true);
  assert.equal(multi.token, 2);
  assert.equal(multi.objPtr[0], 3);
});

test("3D commit, undo, measurement and TSV output work across slices", () => {
  const dims = [4, 4, 3];
  const labels = new Uint8Array(4 * 4 * 3);
  const m0 = new Uint8Array(16);
  m0[0] = 1;
  m0[1] = 1;
  const m1 = new Uint8Array(16);
  m1[0] = 1;
  const claimed = commitObject3D(labels, new Map([[0, m0], [1, m1]]), dims, "axial", 1);
  assert.equal(claimed.length, 3);
  const rows = measureObjects3D(labels, dims, [1, 2, 3], [{ id: 1, slices: 2, axis: "axial", prompt: { box: [0, 0, 2, 1], points: [] } }]);
  assert.equal(rows[0].voxels, 3);
  assert.equal(rows[0].slices, 2);
  assert.equal(rows[0].volumeMm3, 18);
  assert.match(objectsTsv(rows), /^label\tvoxels\tvolume_mm3\tvolume_ml\tslices\tcentroid_x_vx\t.*\n1\t3\t18\.00\t0\.0180\t2\t/);
  uncommitObject(labels, claimed, 1);
  assert.equal(labels.some(Boolean), false);
});

test("reconcileObjectsFromLabels preserves label integrity across edits and undo", () => {
  const dims = [4, 4, 3];
  const labels = new Uint8Array(4 * 4 * 3);
  const m1 = new Uint8Array(16);
  m1[0] = 1;
  m1[1] = 1;
  const m2 = new Uint8Array(16);
  m2[2] = 1;
  m2[3] = 1;
  const c1 = commitObject3D(labels, new Map([[0, m1]]), dims, "axial", 1);
  const c2 = commitObject3D(labels, new Map([[0, m2]]), dims, "axial", 2);
  const objects = [
    { id: 1, claimed: c1, axis: "axial", slices: 1, voxels: c1.length, prompt: { box: null, points: [[0, 0, 1]] } },
    { id: 2, claimed: c2, axis: "axial", slices: 1, voxels: c2.length, prompt: { box: null, points: [[2, 0, 1]] } },
  ];

  // Simulate manual mask edit: paint label 1 over one of label 2's voxels and extend label 2 onto slice 1 and 2.
  const overwritten = c2[0];
  labels[overwritten] = 1;
  const extraSlice1 = 1 * 16 + 5;
  const extraSlice2 = 2 * 16 + 5;
  labels[extraSlice1] = 2;
  labels[extraSlice2] = 2;

  const { objects: reconciled, nextId } = reconcileObjectsFromLabels(labels, dims, objects);
  assert.equal(nextId, 3);
  assert.equal(reconciled.length, 2);
  assert.equal(reconciled[0].voxels, 3);
  assert.equal(reconciled[0].slices, 1);
  assert.equal(reconciled[1].voxels, 3);
  assert.equal(reconciled[1].slices, 3);

  const rows = measureObjects3D(labels, dims, 2.5, reconciled);
  assert.equal(rows[1].slices, 3);
  assert.equal(rows[1].volumeMm3, 7.5);

  // Undoing label 2 removes all of label 2 (including newly painted slices) and leaves label 1 intact.
  const popped = reconciled.pop();
  uncommitObject(labels, popped.claimed, popped.id);
  assert.equal(labels[overwritten], 1);
  assert.equal(labels[extraSlice1], 0);
  assert.equal(labels[extraSlice2], 0);
  assert.equal(labels.filter((v) => v === 1).length, 3);
  assert.equal(labels.filter((v) => v === 2).length, 0);
});

test("parsePrompts validates axes, slice bounds, points, boxes and ranges", () => {
  const parsed = parsePrompts('[{"axis":"axial","slice":5,"box":[1,2,8,9],"range":[3,7]}]', [10, 12, 10]);
  assert.deepEqual(parsed[0], { axis: "axial", slice: 5, points: [], box: [1, 2, 8, 9], propagate: true, range: [3, 7] });
  assert.throws(() => parsePrompts('[{"axis":"oblique"}]', [10, 10, 10]), /axis must be/);
  assert.throws(() => parsePrompts('[{"slice":10,"points":[[1,1,1]]}]', [10, 10, 10]), /outside 0\.\.9/);
  assert.throws(() => parsePrompts('[{"slice":5,"points":[[1,1,1]],"range":[6,8]}]', [10, 10, 10]), /must include slice 5/);
  assert.equal(maskIou(thresholdMask(Float32Array.of(1, -1)), Uint8Array.of(1, 0)), 1);
  assert.equal(labelColour(1).length, 3);
  assert.equal(overlayRgba({ labels: Uint8Array.of(0, 1), width: 2, height: 1, opacity: 0.5 }).length, 8);
});

test("assessPreviewMask flags empty, low-confidence, tiny and fragmented previews without false positives", () => {
  // Clean single 6x6 block (36 px, high IoU) -> no warning
  const clean = new Uint8Array(20 * 20);
  for (let y = 2; y < 8; y++) for (let x = 2; x < 8; x++) clean[y * 20 + x] = 1;
  const cleanRes = assessPreviewMask(clean, 20, 20, 0.86);
  assert.equal(cleanRes.pixels, 36);
  assert.equal(cleanRes.components, 1);
  assert.equal(cleanRes.largestFraction, 1);
  assert.equal(cleanRes.warning, null);

  // One big block (36 px) + 3 tiny 1-px specks -> 4 components but largestFraction = 36/39 = 0.92 >= 0.75 -> no warning
  const cleanPlusSpecks = Uint8Array.from(clean);
  cleanPlusSpecks[0] = 1;
  cleanPlusSpecks[19] = 1;
  cleanPlusSpecks[399] = 1;
  assert.equal(assessPreviewMask(cleanPlusSpecks, 20, 20, 0.84).warning, null);

  // Empty mask
  assert.equal(assessPreviewMask(new Uint8Array(100), 10, 10, 0.0).warning, "empty");

  // Low predicted IoU
  assert.equal(assessPreviewMask(clean, 20, 20, 0.22).warning, "low-confidence");

  // Tiny speck (< 20 px)
  const tiny = new Uint8Array(100);
  tiny.fill(1, 0, 8);
  assert.equal(assessPreviewMask(tiny, 10, 10, 0.75).warning, "tiny");

  // Fragmented (>= 4 components, largest < 75% of total)
  const frag = new Uint8Array(20 * 20);
  for (let k = 0; k < 4; k++) {
    const x0 = k * 5;
    for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) frag[dy * 20 + x0 + dx] = 1;
  }
  const fragRes = assessPreviewMask(frag, 20, 20, 0.75);
  assert.equal(fragRes.components, 4);
  assert.equal(fragRes.largestFraction, 0.25);
  assert.equal(fragRes.warning, "fragmented");
});

test("clampMaskInput clamps NO_OBJ_SCORE (-1024), large logits and non-finite values to [-32, 32]", () => {
  const clamped = clampMaskInput(Float32Array.of(-1024, -32, -1.5, 0, 12.5, 50, NaN, Infinity, -Infinity));
  assert.deepEqual([...clamped], [-32, -32, -1.5, 0, 12.5, 32, 0, 0, 0]);
});

test("refinement and propagation prior helpers guard against redraw, undo, failed decode and slice races", () => {
  const priorA = Float32Array.of(1, 2);
  const priorB = Float32Array.of(3, 4);
  const box1 = { box: [10, 10, 50, 50], points: [] };
  const box1Pt1 = { box: [10, 10, 50, 50], points: [[25, 25, 1]] };
  const box1Pt2 = { box: [10, 10, 50, 50], points: [[25, 25, 1], [30, 30, 0]] };
  const box2Pt1 = { box: [12, 12, 60, 60], points: [[25, 25, 1]] };
  const pending = {
    sliceKey: "1:axial:0:59",
    prompt: box1Pt1,
    lowResLogits: priorB,
    maskInputUsed: priorA,
  };

  assert.equal(promptsEqual(box1Pt1, structuredClone(box1Pt1)), true);
  assert.equal(promptsEqual(box1Pt1, box1Pt2), false);
  assert.equal(promptsEqual(box1Pt1, box2Pt1), false);

  // Valid refinement: same sliceKey, unchanged box, strict point extension
  assert.equal(canRefineFromPending(pending, "1:axial:0:59", box1Pt2), true);
  // Invalid refinement: changed box, wrong slice, undo (fewer points), or identical prompt
  assert.equal(canRefineFromPending(pending, "1:axial:0:59", box2Pt1), false);
  assert.equal(canRefineFromPending(pending, "1:axial:0:60", box1Pt2), false);
  assert.equal(canRefineFromPending(pending, "1:axial:0:59", box1), false);
  assert.equal(canRefineFromPending(pending, "1:axial:0:59", box1Pt1), false);

  // Propagation replay: exact prompt match -> maskInputUsed (priorA)
  assert.equal(resolvePropagationMaskInput(pending, "1:axial:0:59", box1Pt1), priorA);
  // Propagation after uncompleted/cancelled follow-up click -> latest logits on frame (priorB)
  assert.equal(resolvePropagationMaskInput(pending, "1:axial:0:59", box1Pt2), priorB);
  // Propagation after redraw or incompatible prompt -> null (decode fresh)
  assert.equal(resolvePropagationMaskInput(pending, "1:axial:0:59", box2Pt1), null);
  assert.equal(resolvePropagationMaskInput(pending, "1:axial:0:60", box1Pt1), null);
});

test("exampleViewOptions and previewStatusMessage format example defaults and box-aware warnings", () => {
  assert.deepEqual(exampleViewOptions({
    automation: {
      parameters: {
        window: "ct-soft",
        prompts: '[{"axis":"sagittal","slice":15,"box":[1,2,3,4]}]',
      },
    },
  }), { windowPreset: "ct-soft", initialAxis: "sagittal", initialSlice: 15 });
  assert.deepEqual(exampleViewOptions({ automation: { parameters: { window: "unknown", prompts: "bad-json" } } }), {
    windowPreset: null,
    initialAxis: "axial",
    initialSlice: null,
  });

  assert.match(previewStatusMessage(59, 0.86, { warning: null }, { box: [1, 2, 3, 4], points: [] }), /Slice 60 preview ready \(IoU 0\.86\)/);
  assert.match(previewStatusMessage(59, 0.0, { warning: "empty" }, { box: null, points: [[1, 1, 1]] }), /drag a tight box/);
  assert.match(previewStatusMessage(59, 0.0, { warning: "empty" }, { box: [1, 2, 3, 4], points: [] }), /adjust the box/);
  assert.match(previewStatusMessage(59, 0.22, { warning: "low-confidence" }, { box: null, points: [[1, 1, 1]] }), /low confidence.*drag a tight box/);
  assert.match(previewStatusMessage(59, 0.75, { warning: "fragmented" }, { box: [1, 2, 3, 4], points: [] }), /fragmented mask.*tighter box/);
});
