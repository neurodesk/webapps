// Unit tests for the 3D mandibular canal tracing engine on the deterministic
// synthetic CBCT mandible phantom (Node, no browser required).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { VERIFIED_PHANTOM, isVerifiedMandiblePhantom } from "../src/config.js";
import { traceMandibularCanal } from "../src/core/canalTracer.js";
import { buildProfileCsv } from "../src/outputs.js";

let cachedPhantom = null;
async function getMandiblePhantom() {
  if (!cachedPhantom) {
    const phantom = await generateMandibleCbctPhantom();
    const volume = await decodeNiftiVolume(phantom.niiGz);
    const sha256 = createHash("sha256").update(phantom.niiGz).digest("hex");
    cachedPhantom = { phantom, volume, sha256 };
  }
  return cachedPhantom;
}

test("synthetic mandible phantom matches pinned size and SHA-256", async () => {
  const { phantom, sha256 } = await getMandiblePhantom();
  assert.equal(phantom.niiGz.byteLength, VERIFIED_PHANTOM.bytes);
  assert.equal(sha256, VERIFIED_PHANTOM.sha256);
  assert.equal(isVerifiedMandiblePhantom(VERIFIED_PHANTOM.filename, sha256), true);
});

test("traces right mandibular canal with accurate length, diameter, STL, and NIfTI mask round-trip", async () => {
  const { phantom, volume } = await getMandiblePhantom();
  const { rightCanalStartMm, rightCanalEndMm, canalDiameterMm } = phantom.groundTruth;

  const result = await traceMandibularCanal(volume, {
    side: "right",
    startMm: rightCanalStartMm,
    endMm: rightCanalEndMm,
    targetIntensity: -200,
  });

  // Length should be ~30-50 mm (analytical curve length is ~30.06 mm)
  assert.ok(
    result.summary.lengthMm >= 29.0 && result.summary.lengthMm <= 50.0,
    `Expected length ~30-50 mm, got ${result.summary.lengthMm} mm`,
  );
  // Mean diameter near 3.2 mm (±1.0 mm)
  assert.ok(
    Math.abs(result.summary.meanDiameterMm - canalDiameterMm) <= 1.0,
    `Expected mean diameter near ${canalDiameterMm} mm (±1.0), got ${result.summary.meanDiameterMm} mm`,
  );
  assert.ok(result.summary.minDiameterMm >= 0.8);
  assert.ok(result.summary.maxDiameterMm <= 8.0);
  assert.ok(Number.isFinite(result.summary.lowestZMm));
  assert.ok(result.summary.lowestZMm < rightCanalStartMm[2]);
  assert.equal(result.summary.rootApex, null);

  // Verify watertight binary STL header & exact triangle count byte size
  assert.ok(result.stlBytes instanceof Uint8Array);
  assert.ok(result.stlBytes.byteLength > 84);
  const stlDv = new DataView(
    result.stlBytes.buffer,
    result.stlBytes.byteOffset,
    result.stlBytes.byteLength,
  );
  const triCount = stlDv.getUint32(80, true);
  assert.equal(triCount, result.summary.stlTriangleCount);
  assert.ok(triCount >= 200, `Expected substantial STL triangle count, got ${triCount}`);
  assert.equal(result.stlBytes.byteLength, 84 + triCount * 50);

  // Verify NIfTI-1 (.nii.gz) binary mask round-trip
  assert.equal(result.maskNiftiGzBytes[0], 0x1f);
  assert.equal(result.maskNiftiGzBytes[1], 0x8b);
  const decodedMask = await decodeNiftiVolume(result.maskNiftiGzBytes);
  assert.deepEqual(decodedMask.dims, volume.dims);
  assert.equal(decodedMask.datatype, "UINT8");
  let roundTripOnes = 0;
  for (let i = 0; i < decodedMask.data.length; i++) {
    const v = decodedMask.data[i];
    assert.ok(v === 0 || v === 1, `Expected binary mask voxel 0/1, got ${v}`);
    if (v === 1) roundTripOnes++;
  }
  assert.equal(roundTripOnes, result.summary.maskVoxelCount);
  assert.ok(roundTripOnes > 100);

  // Verify CSV serialization
  const csv = buildProfileCsv(result);
  assert.match(csv, /^station,side,arc_mm,x_mm,y_mm,z_mm,diameter_mm,radius_mm,lumen_hu,wall_rays,quality\n/);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, result.profile.length + 1);
});

test("traces left mandibular canal accurately", async () => {
  const { phantom, volume } = await getMandiblePhantom();
  const result = await traceMandibularCanal(volume, {
    side: "left",
    startMm: phantom.groundTruth.leftCanalStartMm,
    endMm: phantom.groundTruth.leftCanalEndMm,
    targetIntensity: -200,
  });

  assert.equal(result.summary.side, "left");
  assert.ok(result.summary.lengthMm >= 29.0 && result.summary.lengthMm <= 50.0);
  assert.ok(Math.abs(result.summary.meanDiameterMm - 3.2) <= 1.0);
  assert.ok(result.profile.every((st) => st.pointMm[0] < 0));
});

test("computes accurate 3D Euclidean root-apex clearance", async () => {
  const { phantom, volume } = await getMandiblePhantom();
  // Place a synthetic root apex 4.0 mm directly superior (+Z) to the mid-canal point
  const baseline = await traceMandibularCanal(volume, {
    side: "right",
    startMm: phantom.groundTruth.rightCanalStartMm,
    endMm: phantom.groundTruth.rightCanalEndMm,
  });
  const midPt = baseline.profile[Math.floor(baseline.profile.length / 2)];
  const apexMm = [midPt.pointMm[0], midPt.pointMm[1], midPt.pointMm[2] + 4.0];

  const withApex = await traceMandibularCanal(volume, {
    side: "right",
    startMm: phantom.groundTruth.rightCanalStartMm,
    endMm: phantom.groundTruth.rightCanalEndMm,
    rootApexMm: apexMm,
  });

  assert.ok(withApex.summary.rootApex);
  // Centerline distance must be <= 4.0 mm and close to 4.0 mm (canal is nearly horizontal at midpoint)
  assert.ok(
    withApex.summary.rootApex.centerlineDistanceMm >= 3.2 &&
      withApex.summary.rootApex.centerlineDistanceMm <= 4.05,
    `Unexpected centerline distance: ${withApex.summary.rootApex.centerlineDistanceMm}`,
  );
  // Wall clearance = centerlineDistance - localRadius (~4.0 - 1.6 = ~2.4 mm)
  const expectedWall =
    withApex.summary.rootApex.centerlineDistanceMm -
    withApex.summary.rootApex.localDiameterMm * 0.5;
  assert.ok(
    Math.abs(withApex.summary.rootApex.wallClearanceMm - Math.max(0, expectedWall)) < 0.05,
  );
});

test("rejects missing, out-of-bounds, or collapsed foramen seeds", async () => {
  const { phantom, volume } = await getMandiblePhantom();

  await assert.rejects(
    () => traceMandibularCanal(volume, { side: "right" }),
    /Place both Mandibular Foramen/,
  );
  await assert.rejects(
    () =>
      traceMandibularCanal(volume, {
        side: "right",
        startMm: phantom.groundTruth.rightCanalStartMm,
        endMm: null,
      }),
    /Place both Mandibular Foramen/,
  );
  await assert.rejects(
    () =>
      traceMandibularCanal(volume, {
        side: "right",
        startMm: [10, 10, 0],
        endMm: [10.5, 10.5, 0],
      }),
    /at least 2\.0 mm apart/,
  );
  await assert.rejects(
    () =>
      traceMandibularCanal(volume, {
        side: "right",
        startMm: [500, 500, 500],
        endMm: phantom.groundTruth.rightCanalEndMm,
      }),
    /outside the loaded CBCT volume bounds/,
  );
});
