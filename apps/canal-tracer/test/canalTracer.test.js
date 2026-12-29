// Unit tests for the 3D mandibular canal tracing engine on the deterministic
// synthetic CBCT mandible phantom (Node, no browser required).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { decodeNiftiVolume, invertAffine4x4 } from "@neurodesk/dental-core/volume3d";
import {
  VERIFIED_PHANTOM,
  isVerifiedMandiblePhantom,
  referenceSeedsForSide,
  resolveSeedsForSide,
} from "../src/config.js";
import { resolveDisplayRadii, traceMandibularCanal } from "../src/core/canalTracer.js";
import { buildProfileCsv } from "../src/outputs.js";

function computeStlSignedVolume(stlBytes) {
  const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  const triCount = dv.getUint32(80, true);
  let sum = 0;
  for (let t = 0; t < triCount; t++) {
    const off = 84 + t * 50;
    const ax = dv.getFloat32(off + 12, true);
    const ay = dv.getFloat32(off + 16, true);
    const az = dv.getFloat32(off + 20, true);
    const bx = dv.getFloat32(off + 24, true);
    const by = dv.getFloat32(off + 28, true);
    const bz = dv.getFloat32(off + 32, true);
    const cx = dv.getFloat32(off + 36, true);
    const cy = dv.getFloat32(off + 40, true);
    const cz = dv.getFloat32(off + 44, true);
    sum +=
      (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  return sum;
}

function makeSyntheticVolume(dims, spacing, fillValue = 450) {
  const [nx, ny, nz] = dims;
  const [sx, sy, sz] = spacing;
  const affine = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
  const invAffine = invertAffine4x4(affine);
  const data = new Float32Array(nx * ny * nz);
  data.fill(fillValue);
  return {
    dims,
    spacing,
    voxelVolumeMm3: sx * sy * sz,
    affine,
    invAffine,
    affineSource: "sform",
    datatype: "FLOAT32",
    warnings: [],
    data,
  };
}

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

  // Verify CSV serialization uses relative CBCT grey value header (not HU)
  const csv = buildProfileCsv(result);
  assert.match(
    csv,
    /^station,side,arc_mm,x_mm,y_mm,z_mm,diameter_mm,radius_mm,lumen_grey_value,wall_rays,quality\n/,
  );
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, result.profile.length + 1);
  assert.equal(result.summary.measuredStationCount, result.profile.length);
  assert.equal(result.summary.unmeasuredStationCount, 0);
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

test("high-resolution 0.2 mm curved canal dipping 5.5 mm below chord traces with < 1 mm max centerline error", async () => {
  // 0.2 mm isotropic CBCT volume: chord along X from 4 mm to 24 mm at y = 8 mm, z = 10 mm;
  // true canal dips 5.5 mm below chord (down to z = 4.5 mm at x = 14 mm).
  // A fixed 12-voxel margin would clip at 2.4 mm and fail; physical marginMm = 14 mm must succeed.
  const vol = makeSyntheticVolume([141, 81, 81], [0.2, 0.2, 0.2], 450);
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const trueZ = (x) => 10.0 - 5.5 * Math.sin((Math.PI * (x - 4.0)) / 20.0);

  // Pre-sample dense curve for exact 3D distance-to-curve rasterization
  const curvePts = [];
  for (let s = 0; s <= 200; s++) {
    const x = 4.0 + (20.0 * s) / 200;
    curvePts.push([x, 8.0, trueZ(x)]);
  }

  for (let k = 0; k < nz; k++) {
    const z = k * 0.2;
    if (z < 1.5 || z > 13.0) continue;
    for (let j = 0; j < ny; j++) {
      const y = j * 0.2;
      const dy = y - 8.0;
      if (Math.abs(dy) > 2.6) continue;
      const rowBase = k * xy + j * nx;
      for (let i = 0; i < nx; i++) {
        const x = i * 0.2;
        if (x < 1.5 || x > 26.5) continue;
        // Approximate nearest curve sample around x
        const approxIdx = Math.max(0, Math.min(200, Math.round(((x - 4.0) / 20.0) * 200)));
        const lo = Math.max(0, approxIdx - 25);
        const hi = Math.min(200, approxIdx + 25);
        let minD2 = Infinity;
        for (let c = lo; c <= hi; c++) {
          const dx = x - curvePts[c][0];
          const dz = z - curvePts[c][2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < minD2) minD2 = d2;
        }
        const d = Math.sqrt(minD2);
        if (d <= 1.3) {
          vol.data[rowBase + i] = -200;
        } else if (d <= 2.2) {
          vol.data[rowBase + i] = 1100;
        }
      }
    }
  }

  const result = await traceMandibularCanal(vol, {
    side: "right",
    startMm: [4.0, 8.0, 10.0],
    endMm: [24.0, 8.0, 10.0],
    targetIntensity: -200,
  });

  let maxErrMm = 0;
  for (const st of result.profile) {
    let minD = Infinity;
    for (let c = 0; c < curvePts.length; c++) {
      const d = Math.hypot(
        st.pointMm[0] - curvePts[c][0],
        st.pointMm[1] - curvePts[c][1],
        st.pointMm[2] - curvePts[c][2],
      );
      if (d < minD) minD = d;
    }
    if (minD > maxErrMm) maxErrMm = minD;
  }

  assert.ok(
    maxErrMm < 1.0,
    `Expected < 1.0 mm max centerline error on 0.2 mm curved canal, got ${maxErrMm.toFixed(3)} mm`,
  );
  assert.ok(
    Math.abs(result.summary.lowestZMm - 4.5) < 1.0,
    `Expected lowest Z near 4.5 mm (5.5 mm dip), got ${result.summary.lowestZMm} mm`,
  );
});

test("canal without cortical walls (weak contrast) does NOT inject fabricated 3.0 mm diameter into stats or wall clearance", async () => {
  // Volume has a weak-contrast dark lumen (-200) inside low-contrast background (-120; delta = 80 < 200).
  const vol = makeSyntheticVolume([60, 40, 40], [0.5, 0.5, 0.5], -120);
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    const z = k * 0.5;
    for (let j = 0; j < ny; j++) {
      const y = j * 0.5;
      const rowBase = k * xy + j * nx;
      for (let i = 0; i < nx; i++) {
        const x = i * 0.5;
        if (x >= 4 && x <= 26 && Math.hypot(y - 10, z - 10) <= 1.4) {
          vol.data[rowBase + i] = -200;
        }
      }
    }
  }

  const result = await traceMandibularCanal(vol, {
    side: "right",
    startMm: [5.0, 10.0, 10.0],
    endMm: [25.0, 10.0, 10.0],
    rootApexMm: [15.0, 10.0, 14.0],
    targetIntensity: -200,
  });

  assert.equal(result.summary.measuredStationCount, 0);
  assert.equal(result.summary.unmeasuredStationCount, result.profile.length);
  assert.equal(result.summary.minDiameterMm, null);
  assert.equal(result.summary.meanDiameterMm, null);
  assert.equal(result.summary.maxDiameterMm, null);
  assert.equal(result.summary.nominalDisplayRadiusMm, 1.5);
  assert.ok(
    result.profile.every(
      (st) => st.diameterMm === null && st.radiusMm === null && st.quality === "weak-wall-contrast",
    ),
  );
  assert.ok(result.warnings.some((w) => /wall contrast was insufficient/i.test(w)));

  // Root apex reports centerline distance (~4.0 mm) but withholds wall clearance.
  assert.ok(result.summary.rootApex);
  assert.ok(Math.abs(result.summary.rootApex.centerlineDistanceMm - 4.0) < 0.6);
  assert.equal(result.summary.rootApex.wallClearanceMm, null);
  assert.equal(result.summary.rootApex.localDiameterMm, null);
  assert.equal(result.summary.rootApex.proximityFlag, "wall-unmeasured");

  // CSV must not contain a fabricated 3.000 diameter value.
  const csv = buildProfileCsv(result);
  assert.doesNotMatch(csv, /,3\.000,1\.500,/);
});

test("partial unmeasured stations exclude weak walls from diameter stats and interpolate display radii from measured neighbors", () => {
  const profile = [
    { arcMm: 0, radiusMm: 1.0 },
    { arcMm: 1, radiusMm: null },
    { arcMm: 2, radiusMm: null },
    { arcMm: 3, radiusMm: 2.2 },
    { arcMm: 4, radiusMm: null },
  ];
  const { radiiMm, usedNominalDisplayRadius } = resolveDisplayRadii(profile);
  assert.equal(usedNominalDisplayRadius, false);
  assert.ok(Math.abs(radiiMm[0] - 1.0) < 1e-6);
  assert.ok(Math.abs(radiiMm[1] - 1.4) < 1e-6);
  assert.ok(Math.abs(radiiMm[2] - 1.8) < 1e-6);
  assert.ok(Math.abs(radiiMm[3] - 2.2) < 1e-6);
  assert.ok(Math.abs(radiiMm[4] - 2.2) < 1e-6);
});

test("outward-wound binary STL has positive signed volume matching tubular geometry", async () => {
  const { phantom, volume } = await getMandiblePhantom();
  const result = await traceMandibularCanal(volume, {
    side: "right",
    startMm: phantom.groundTruth.rightCanalStartMm,
    endMm: phantom.groundTruth.rightCanalEndMm,
    targetIntensity: -200,
  });

  const signedVol = computeStlSignedVolume(result.stlBytes);
  assert.ok(
    signedVol > 0,
    `Expected positive outward-wound STL signed volume, got ${signedVol.toFixed(2)} mm^3`,
  );
  // Analytic cylinder approximation: pi * (meanDiameter / 2)^2 * length (~240 mm^3)
  const approxVol =
    Math.PI * (result.summary.meanDiameterMm * 0.5) ** 2 * result.summary.lengthMm;
  assert.ok(
    Math.abs(signedVol - approxVol) / approxVol < 0.25,
    `Expected STL signed volume (${signedVol.toFixed(1)} mm^3) near pi*r^2*L (${approxVol.toFixed(1)} mm^3)`,
  );
});

test("Dijkstra failure (maxExpanded: 1) throws cleanly instead of exporting a straight line", async () => {
  const { phantom, volume } = await getMandiblePhantom();
  await assert.rejects(
    () =>
      traceMandibularCanal(volume, {
        side: "right",
        startMm: phantom.groundTruth.rightCanalStartMm,
        endMm: phantom.groundTruth.rightCanalEndMm,
        targetIntensity: -200,
        maxExpanded: 1,
      }),
    /Could not trace a continuous canal path/,
  );
});

test("switching side clears prior side seeds so partial override cannot mix right and left endpoints", async () => {
  const { phantom, volume } = await getMandiblePhantom();
  const rightSeeds = referenceSeedsForSide("right");

  // Arbitrary scan: switching right -> left with only startMmJson clears right endMm,
  // so tracing rejects instead of mixing left start + right end across the midline.
  const partialCustom = resolveSeedsForSide({
    currentSeeds: { ...rightSeeds, rootApexMm: null },
    previousSide: "right",
    nextSide: "left",
    isVerifiedPhantom: false,
    startMm: phantom.groundTruth.leftCanalStartMm,
    endMm: null,
  });
  assert.equal(partialCustom.endMm, null);
  await assert.rejects(
    () =>
      traceMandibularCanal(volume, {
        side: "left",
        startMm: partialCustom.startMm,
        endMm: partialCustom.endMm,
      }),
    /Place both Mandibular Foramen/,
  );

  // Verified phantom: switching right -> left with partial startMm override loads left reference endMm.
  const partialPhantom = resolveSeedsForSide({
    currentSeeds: { ...rightSeeds, rootApexMm: null },
    previousSide: "right",
    nextSide: "left",
    isVerifiedPhantom: true,
    startMm: phantom.groundTruth.leftCanalStartMm,
    endMm: null,
  });
  assert.ok(partialPhantom.startMm[0] < 0 && partialPhantom.endMm[0] < 0);
  const tracedLeft = await traceMandibularCanal(volume, {
    side: "left",
    startMm: partialPhantom.startMm,
    endMm: partialPhantom.endMm,
    targetIntensity: -200,
  });
  assert.ok(tracedLeft.profile.every((st) => st.pointMm[0] < 0));
});

test("traces a 42 mm canal at 0.25 mm spacing with default budget and reports spacing/budget when exhausted", async () => {
  const vol = makeSyntheticVolume([200, 64, 64], [0.25, 0.25, 0.25], 450);
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    const z = k * 0.25;
    if (Math.abs(z - 8.0) > 2.0) continue;
    for (let j = 0; j < ny; j++) {
      const y = j * 0.25;
      if (Math.abs(y - 8.0) > 2.0) continue;
      for (let i = 16; i <= 184; i++) {
        if (Math.hypot(y - 8.0, z - 8.0) <= 1.4) {
          vol.data[i + j * nx + k * xy] = -200;
        }
      }
    }
  }

  const res = await traceMandibularCanal(vol, {
    side: "right",
    startMm: [4.0, 8.0, 8.0],
    endMm: [46.0, 8.0, 8.0],
    targetIntensity: -200,
  });
  assert.ok(
    res.summary.lengthMm >= 41.0 && res.summary.lengthMm <= 44.0,
    `expected ~42 mm canal length, got ${res.summary.lengthMm}`,
  );

  await assert.rejects(
    () =>
      traceMandibularCanal(vol, {
        side: "right",
        startMm: [4.0, 8.0, 8.0],
        endMm: [46.0, 8.0, 8.0],
        targetIntensity: -200,
        maxExpanded: 5,
      }),
    /5 \/ 5 voxels at 0\.25×0\.25×0\.25 mm spacing/,
  );
});
