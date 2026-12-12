import test from "node:test";
import assert from "node:assert/strict";
import { buildEulerRotation3, generateCeph3dPhantom, sha256Hex } from "@neurodesk/dental-core";
import { buildCeph3dCsv, computeCeph3dAnalysis } from "../src/core/ceph3d.js";
import { PHANTOM_GUARD } from "../src/config.js";

function rigidTransformPt(R, t, p) {
  return [
    R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0],
    R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1],
    R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2],
  ];
}

test("Ceph 3D matches pinned phantom SHA-256, recovers exact asymmetry & cant, and is strictly 3D rotation-invariant", async () => {
  const phantom = await generateCeph3dPhantom();
  assert.equal(await sha256Hex(phantom.niftiGzBytes), PHANTOM_GUARD.sha256);

  const base = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: phantom.landmarks,
    isVerifiedPhantom: true,
  });

  assert.equal(base.provenanceStatus.frameEstablished, true);
  assert.ok(base.sagittal.snaDeg > 75 && base.sagittal.snaDeg < 90);
  assert.ok(base.sagittal.anbDeg > 0 && base.sagittal.anbDeg < 6);
  assert.ok(Math.abs(base.bilateral.ramalHeight.diffMm - phantom.groundTruth.ramalDiffMm) < 0.05);
  assert.ok(Math.abs(base.asymmetry.mentonDeviationMm - phantom.groundTruth.mentonShiftMm) < 0.05);
  assert.ok(Math.abs(Math.abs(base.cants.occlusalRollCantDeg) - phantom.groundTruth.occlusalCantDeg) < 0.1);

  // Arbitrary 3D rigid rotation + translation must leave EVERY 3D cephalometric measurement identical!
  const R = buildEulerRotation3(37, -28, 19);
  const t = [42.5, -18.3, 61.7];
  const rotatedLandmarks = Object.fromEntries(
    Object.entries(phantom.landmarks).map(([k, p]) => [k, rigidTransformPt(R, t, p)]),
  );
  const rot = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: rotatedLandmarks,
    isVerifiedPhantom: false,
  });
  assert.equal(rot.sagittal.snaDeg, base.sagittal.snaDeg);
  assert.equal(rot.sagittal.snbDeg, base.sagittal.snbDeg);
  assert.equal(rot.sagittal.anbDeg, base.sagittal.anbDeg);
  assert.equal(rot.bilateral.ramalHeight.diffMm, base.bilateral.ramalHeight.diffMm);
  assert.equal(rot.asymmetry.mentonDeviationMm, base.asymmetry.mentonDeviationMm);
  assert.equal(rot.cants.occlusalRollCantDeg, base.cants.occlusalRollCantDeg);

  const csv = buildCeph3dCsv(base);
  assert.match(csv, /menton_deviation_mm/);
  assert.match(csv, /occlusal_roll_cant_deg/);
});

test("Unplaced user CBCT returns null ('Not measured') for all 3D cephalometric metrics", () => {
  const res = computeCeph3dAnalysis({
    volumeMeta: { dims: [96, 96, 96], spacing: [2, 2, 2] },
    landmarks: {},
    isVerifiedPhantom: false,
  });
  assert.equal(res.provenanceStatus.frameEstablished, false);
  assert.equal(res.sagittal.snaDeg, null);
  assert.equal(res.asymmetry.mentonDeviationMm, null);
  assert.equal(res.cants.occlusalRollCantDeg, null);
  assert.ok(res.warnings.length >= 1);
});
