import test from "node:test";
import assert from "node:assert/strict";
import { buildEulerRotation3, generateCeph3dPhantom, sha256Hex } from "@neurodesk/dental-core";
import { isVerifiedCeph3dPhantom, PHANTOM_GUARD } from "../src/config.js";
import { buildCeph3dCsv, buildCeph3dReportJson, computeCeph3dAnalysis } from "../src/core/ceph3d.js";

function transformLandmarks(lms, R, t) {
  const out = {};
  for (const [k, p] of Object.entries(lms)) {
    out[k] = [
      R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0],
      R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1],
      R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2],
    ];
  }
  return out;
}

test("Ceph 3D matches pinned phantom SHA-256, recovers exact signed cant/asymmetry, and is strictly 3D rotation-invariant", async () => {
  const phantom = await generateCeph3dPhantom();
  const digest = await sha256Hex(phantom.niftiGzBytes);
  assert.equal(digest, PHANTOM_GUARD.sha256);
  assert.equal(isVerifiedCeph3dPhantom(phantom.filename, digest), true);
  assert.equal(isVerifiedCeph3dPhantom("user-scan.nii.gz", digest), false);

  const base = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: phantom.landmarks,
    isVerifiedPhantom: true,
    landmarkSource: "example-reference",
  });

  assert.equal(base.provenanceStatus.frameEstablished, true);
  assert.equal(base.provenanceStatus.landmarkSource, "example-reference");
  assert.ok(Math.abs(base.sagittal.snaDeg - 77.38) < 0.05);
  assert.ok(Math.abs(base.sagittal.snbDeg - 76.81) < 0.05);
  assert.ok(Math.abs(base.sagittal.anbDeg - 0.57) < 0.05);
  assert.ok(Math.abs(base.asymmetry.mentonDeviationMm - (-2.5)) < 0.05);
  assert.ok(Math.abs(base.cants.occlusalRollCantDeg - (-2.2)) < 0.05);
  assert.ok(base.bilateral.ramalHeight.diffMm > 2.8 && base.bilateral.ramalHeight.diffMm < 3.1);

  // Rotate & translate head by arbitrary 3D pose: all measurements must be identical
  const R = buildEulerRotation3(23, -17, 11);
  const rotLms = transformLandmarks(phantom.landmarks, R, [45, -30, 18]);
  const rotated = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: rotLms,
    isVerifiedPhantom: false,
  });

  assert.equal(rotated.sagittal.snaDeg, base.sagittal.snaDeg);
  assert.equal(rotated.sagittal.snbDeg, base.sagittal.snbDeg);
  assert.equal(rotated.sagittal.anbDeg, base.sagittal.anbDeg);
  assert.equal(rotated.sagittal.snFhDeg, base.sagittal.snFhDeg);
  assert.equal(rotated.sagittal.fmaDeg, base.sagittal.fmaDeg);
  assert.equal(rotated.asymmetry.mentonDeviationMm, base.asymmetry.mentonDeviationMm);
  assert.equal(rotated.cants.occlusalRollCantDeg, base.cants.occlusalRollCantDeg);

  const csv = buildCeph3dCsv(base);
  assert.match(csv, /menton_deviation_mm/);
  const report = buildCeph3dReportJson(base, { cbct: { name: phantom.filename, sha256: digest } });
  assert.equal(report.results.landmarks.Me[0], -2.5);
});

test("Ceph 3D preserves superior orientation on mirrored scans / swapped PoR-PoL and guards degenerate cants", async () => {
  const phantom = await generateCeph3dPhantom();
  const base = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: phantom.landmarks,
  });

  // 1. Mirrored X coordinates: sagittal SN-FH and FMA must NOT flip negative
  const mirrored = {};
  for (const [k, p] of Object.entries(phantom.landmarks)) {
    mirrored[k] = [-p[0], p[1], p[2]];
  }
  const mirRes = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: mirrored,
  });
  assert.equal(mirRes.sagittal.snFhDeg, base.sagittal.snFhDeg);
  assert.equal(mirRes.sagittal.fmaDeg, base.sagittal.fmaDeg);
  assert.equal(mirRes.cants.occlusalRollCantDeg, base.cants.occlusalRollCantDeg);
  assert.equal(mirRes.cants.bigonialRollCantDeg, base.cants.bigonialRollCantDeg);
  assert.equal(mirRes.cants.bigonialYawDeg, base.cants.bigonialYawDeg);
  assert.equal(mirRes.asymmetry.mentonDeviationMm, base.asymmetry.mentonDeviationMm);
  assert.ok(mirRes.warnings.some((w) => /Mirrored coordinate handedness/i.test(w)));

  // 2. Swapped PoR/PoL labels: roll and yaw cants must NOT become 180 deg
  const swapped = { ...phantom.landmarks, PoR: phantom.landmarks.PoL, PoL: phantom.landmarks.PoR };
  const swapRes = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: swapped,
  });
  assert.equal(swapRes.cants.occlusalRollCantDeg, base.cants.occlusalRollCantDeg);
  assert.equal(swapRes.cants.bigonialRollCantDeg, base.cants.bigonialRollCantDeg);
  assert.equal(swapRes.cants.bigonialYawDeg, base.cants.bigonialYawDeg);
  assert.ok(swapRes.warnings.some((w) => /swapped/i.test(w)));

  // 3. Coincident molars / gonions return null cants (never reassuring 0 deg)
  const degen = { ...phantom.landmarks, U6L: phantom.landmarks.U6R, GoL: phantom.landmarks.GoR };
  const degenRes = computeCeph3dAnalysis({
    volumeMeta: { dims: phantom.dims, spacing: phantom.spacing },
    landmarks: degen,
    isVerifiedPhantom: true,
    landmarkSource: "example-modified",
  });
  assert.equal(degenRes.cants.occlusalRollCantDeg, null);
  assert.equal(degenRes.cants.bigonialRollCantDeg, null);
  assert.equal(degenRes.cants.bigonialYawDeg, null);
  assert.equal(degenRes.provenanceStatus.landmarkSource, "example-modified");
});

test("Unplaced user CBCT returns null ('Not measured') for all 3D cephalometric metrics", () => {
  const empty = computeCeph3dAnalysis({
    volumeMeta: { dims: [64, 64, 64], spacing: [1, 1, 1] },
    landmarks: {},
    isVerifiedPhantom: false,
  });
  assert.equal(empty.provenanceStatus.frameEstablished, false);
  assert.equal(empty.sagittal.snaDeg, null);
  assert.equal(empty.asymmetry.mentonDeviationMm, null);
  assert.equal(empty.cants.occlusalRollCantDeg, null);
});
