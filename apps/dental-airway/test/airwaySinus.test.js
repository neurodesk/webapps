// Unit tests for the 3D CBCT airway MCA & maxillary sinus volumetry engine
// against the analytical synthetic phantom in @neurodesk/dental-core/phantoms3d.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeNiftiVolume,
  encodeNiftiGz,
  maskToBinaryStl,
} from "@neurodesk/dental-core/volume3d";
import { generateAirwaySinusCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { segmentAirwayOrSinus } from "../src/core/airwaySinus.js";
import { buildOutputFiles, buildProfileCsv } from "../src/outputs.js";

const phantomPromise = (async () => {
  const built = await generateAirwaySinusCbctPhantom();
  const vol = await decodeNiftiVolume(built.niiGz);
  return { built, vol };
})();

test("airway mode recovers MCA within ±12 mm² of 120.95 mm² at z ≈ 36 mm with leak-guard clean", async () => {
  const { built, vol } = await phantomPromise;
  const { groundTruth } = built;

  const { analysis, mask, graftMask } = segmentAirwayOrSinus(vol, {
    mode: "airway",
    maxIntensity: -450,
    zMinMm: groundTruth.airwayZRangeMm[0],
    zMaxMm: groundTruth.airwayZRangeMm[1],
    seedMm: groundTruth.airwaySeedMm,
  });

  assert.equal(analysis.mode, "airway");
  assert.equal(analysis.leakGuard.touchedBoundary, false);
  assert.equal(analysis.leakGuard.truncatedByBudget, false);
  assert.equal(analysis.leakGuard.passed, true);
  assert.equal(graftMask.length, 0);

  const mca = analysis.metrics.mca;
  assert.ok(mca, "MCA must be computed");
  assert.ok(
    Math.abs(mca.areaMm2 - 120.95) <= 12,
    `Expected MCA within ±12 mm² of 120.95, got ${mca.areaMm2}`,
  );
  assert.ok(
    Math.abs(mca.zMm - 36) <= 2,
    `Expected MCA Z near 36 mm, got ${mca.zMm}`,
  );
  assert.ok(mca.apMm > 8 && mca.apMm < 16, `Unexpected MCA AP diameter: ${mca.apMm}`);
  assert.ok(mca.lateralMm > 10 && mca.lateralMm < 18, `Unexpected MCA lateral diameter: ${mca.lateralMm}`);
  assert.ok(analysis.metrics.volumeCm3 > 5 && analysis.metrics.volumeCm3 < 20);
  assert.ok(analysis.metrics.heightMm >= 50 && analysis.metrics.heightMm <= 56);
  assert.ok(analysis.metrics.meanAreaMm2 > mca.areaMm2);
  assert.equal(mask.length, vol.dims[0] * vol.dims[1] * vol.dims[2]);
});

test("sinus mode recovers volume within ±0.6 cm³ of 7.74 cm³ and monotonic virtual graft fill (6 mm vs 10 mm)", async () => {
  const { built, vol } = await phantomPromise;
  const { groundTruth } = built;

  const res6 = segmentAirwayOrSinus(vol, {
    mode: "sinus",
    maxIntensity: -450,
    graftLiftMm: 6,
    seedMm: groundTruth.rightSinusSeedMm,
  });
  const res10 = segmentAirwayOrSinus(vol, {
    mode: "sinus",
    maxIntensity: -450,
    graftLiftMm: 10,
    seedMm: groundTruth.rightSinusSeedMm,
  });
  const res0 = segmentAirwayOrSinus(vol, {
    mode: "sinus",
    maxIntensity: -450,
    graftLiftMm: 0,
    seedMm: groundTruth.rightSinusSeedMm,
  });

  assert.equal(res6.analysis.leakGuard.touchedBoundary, false);
  assert.equal(res10.analysis.leakGuard.touchedBoundary, false);

  const s6 = res6.analysis.metrics.sinus;
  const s10 = res10.analysis.metrics.sinus;
  const s0 = res0.analysis.metrics.sinus;

  assert.ok(
    Math.abs(s6.volumeCm3 - 7.74) <= 0.6,
    `Expected sinus volume within ±0.6 cm³ of 7.74, got ${s6.volumeCm3}`,
  );
  assert.equal(s6.volumeCm3, s10.volumeCm3);
  assert.equal(s0.graftVolumeMm3, 0);
  assert.equal(s0.graftVolumeCm3, 0);
  assert.ok(s6.graftVolumeCm3 > 0.5, `Expected positive 6 mm graft volume, got ${s6.graftVolumeCm3}`);
  assert.ok(
    s10.graftVolumeCm3 > s6.graftVolumeCm3,
    `Expected 10 mm graft (${s10.graftVolumeCm3}) > 6 mm graft (${s6.graftVolumeCm3})`,
  );
  assert.ok(s10.graftVolumeCm3 < s10.volumeCm3);
  assert.ok(s6.superiorExtentMm >= 20 && s6.superiorExtentMm <= 28);
  assert.ok(s6.apExtentMm >= 24 && s6.apExtentMm <= 32);
  assert.ok(s6.mlExtentMm >= 18 && s6.mlExtentMm <= 26);
});

test("STL and NIfTI mask round-trip cleanly and outputs serialize expected filenames", async () => {
  const { built, vol } = await phantomPromise;
  const { analysis, mask } = segmentAirwayOrSinus(vol, {
    mode: "airway",
    maxIntensity: -450,
    zMinMm: built.groundTruth.airwayZRangeMm[0],
    zMaxMm: built.groundTruth.airwayZRangeMm[1],
    seedMm: built.groundTruth.airwaySeedMm,
  });

  const { stlBytes, triangleCount } = maskToBinaryStl(mask, vol, {
    headerText: "Test Airway STL",
  });
  assert.ok(triangleCount > 1000, `Expected substantial STL mesh, got ${triangleCount} triangles`);
  assert.equal(stlBytes.byteLength, 84 + triangleCount * 50);
  const dv = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  assert.equal(dv.getUint32(80, true), triangleCount);

  const maskNiftiGz = await encodeNiftiGz({
    dims: vol.dims,
    affine: vol.affine,
    data: mask,
    datatype: "UINT8",
    descrip: "airway mask test",
  });
  const decodedMask = await decodeNiftiVolume(maskNiftiGz);
  assert.deepEqual(decodedMask.dims, vol.dims);
  let ones = 0;
  for (let i = 0; i < decodedMask.data.length; i++) {
    const v = decodedMask.data[i];
    assert.ok(v === 0 || v === 1, `Mask must be binary, found ${v}`);
    if (v === 1) ones++;
  }
  assert.equal(ones, analysis.metrics.voxelCount);

  analysis.mesh = { triangleCount, byteLength: stlBytes.byteLength };
  const csv = buildProfileCsv(analysis);
  assert.ok(csv.startsWith("slice_index,z_mm,voxel_count,area_mm2,"));
  assert.ok(csv.includes(",true,false"));

  const out = buildOutputFiles(analysis, {
    inputName: "synthetic-cbct-airway-sinus.nii.gz",
    maskNiftiGz,
    stlBytes,
    annotatedPngBytes: new Uint8Array([137, 80, 78, 71]),
  });
  assert.equal(out.files.mask.file.name, "airway-sinus-mask.nii.gz");
  assert.equal(out.files.mesh.file.name, "airway-sinus.stl");
  assert.equal(out.files.annotated.file.name, "airway-sinus.png");
  assert.equal(out.files.profile.file.name, "airway-sinus-profile.csv");
  assert.equal(out.files.summary.file.name, "airway-sinus.json");
});

test("missing seed is rejected on non-example CBCT volumes", async () => {
  const { vol } = await phantomPromise;
  assert.throws(
    () =>
      segmentAirwayOrSinus(vol, {
        mode: "airway",
        maxIntensity: -450,
      }),
    /Place a seed point inside the target cavity/i,
  );
  assert.throws(
    () =>
      segmentAirwayOrSinus(vol, {
        mode: "sinus",
        maxIntensity: -450,
        seedMm: [999, 999, 999],
      }),
    /outside the CBCT volume bounds/i,
  );
});
