// Unit tests for the 3D CBCT airway MCA & maxillary sinus volumetry engine
// against the analytical synthetic phantom in @neurodesk/dental-core/phantoms3d.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeNiftiVolume,
  encodeNiftiGz,
  invertAffine4x4,
  maskToBinaryStl,
  spacingFromAffine,
  voxelToWorld,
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

function makeSyntheticVolume(dims, affine, fillFn) {
  const [nx, ny, nz] = dims;
  const invAffine = invertAffine4x4(affine);
  assert.ok(invAffine, "Synthetic volume affine must be invertible");
  const spacing = spacingFromAffine(affine);
  const det = Math.abs(
    affine[0] * (affine[5] * affine[10] - affine[6] * affine[9]) -
      affine[1] * (affine[4] * affine[10] - affine[6] * affine[8]) +
      affine[2] * (affine[4] * affine[9] - affine[5] * affine[8]),
  );
  const data = new Float32Array(nx * ny * nz);
  let minVal = Infinity;
  let maxVal = -Infinity;
  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const w = voxelToWorld(affine, i, j, k);
        const v = fillFn(i, j, k, w);
        data[i + j * nx + k * xy] = v;
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
    }
  }
  return {
    dims,
    spacing,
    voxelVolumeMm3: det,
    affine,
    invAffine,
    affineSource: "sform",
    datatype: "FLOAT32",
    minVal,
    maxVal,
    warnings: [],
    data,
  };
}

test("rotated 5x5x5 volume where world Z varies with i selects exactly 25 voxels in 0.2 mm world-Z interval", () => {
  // 90-deg rotation around Y (det = +1): worldX = -k, worldY = j, worldZ = i
  const affine = [
    0, 0, -1, 0,
    0, 1, 0, 0,
    1, 0, 0, 0,
    0, 0, 0, 1,
  ];
  const vol = makeSyntheticVolume([5, 5, 5], affine, () => -900);
  const seedMm = voxelToWorld(affine, 2, 2, 2); // [-2, 2, 2]

  const { analysis } = segmentAirwayOrSinus(vol, {
    mode: "airway",
    maxIntensity: -450,
    zMinMm: 1.9,
    zMaxMm: 2.1,
    seedMm,
  });

  assert.equal(analysis.metrics.voxelCount, 25);
  assert.equal(analysis.metrics.volumeMm3, 25);
});

test("cavity touching only k=0 exterior face triggers touchedBoundary and leak warning", () => {
  const affine = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ];
  const vol = makeSyntheticVolume([9, 9, 9], affine, (i, j, k) =>
    i >= 3 && i <= 5 && j >= 3 && j <= 5 && k >= 0 && k <= 3 ? -900 : 500,
  );

  const { analysis } = segmentAirwayOrSinus(vol, {
    mode: "airway",
    maxIntensity: -450,
    seedMm: [4, 4, 2],
  });

  assert.equal(analysis.metrics.voxelCount, 36);
  assert.equal(analysis.leakGuard.touchedBoundary, true);
  assert.equal(analysis.leakGuard.passed, false);
  assert.ok(
    analysis.warnings.some((w) => /touched volume exterior face/i.test(w)),
    `Expected exterior-face leak warning, got: ${JSON.stringify(analysis.warnings)}`,
  );
});

test("analytic ellipsoid sinus cap graft volume at 1.0 mm and 0.5 mm spacing (4 mm lift) matches analytic cap within 10%", () => {
  const rx = 11;
  const ry = 14;
  const rz = 12;
  const liftMm = 4;
  const analyticCapMm3 =
    (Math.PI * rx * ry * liftMm * liftMm * (3 * rz - liftMm)) / (3 * rz * rz);

  for (const sp of [1.0, 0.5]) {
    const nx = Math.ceil((2 * rx + 8) / sp);
    const ny = Math.ceil((2 * ry + 8) / sp);
    const nz = Math.ceil((2 * rz + 8) / sp);
    const cx = 22;
    const cy = 12;
    const cz = 44;
    // Voxel-centered grid so voxel bottom face aligns with ellipsoid floor (cz - rz = 32 mm).
    const ox = cx - (nx * 0.5 - 0.5) * sp;
    const oy = cy - (ny * 0.5 - 0.5) * sp;
    const oz = cz - (nz * 0.5 - 0.5) * sp;
    const affine = [
      sp, 0, 0, ox,
      0, sp, 0, oy,
      0, 0, sp, oz,
      0, 0, 0, 1,
    ];
    const vol = makeSyntheticVolume([nx, ny, nz], affine, (_i, _j, _k, [x, y, z]) => {
      const r2 = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 + ((z - cz) / rz) ** 2;
      return r2 <= 1 ? -950 : 600;
    });

    const { analysis } = segmentAirwayOrSinus(vol, {
      mode: "sinus",
      maxIntensity: -450,
      graftLiftMm: liftMm,
      seedMm: [cx, cy, cz],
    });

    assert.equal(analysis.leakGuard.passed, true);
    const sinus = analysis.metrics.sinus;
    assert.ok(sinus, "Sinus metrics must be present");
    assert.ok(
      Math.abs(sinus.floorZMm - (cz - rz)) <= sp * 0.5 + 1e-3,
      `Expected physical floorZ near ${cz - rz} mm at ${sp} mm spacing, got ${sinus.floorZMm}`,
    );
    const relErr = Math.abs(sinus.graftVolumeMm3 - analyticCapMm3) / analyticCapMm3;
    assert.ok(
      relErr <= 0.1,
      `Expected ${sp} mm spacing 4 mm graft (${sinus.graftVolumeMm3} mm³) within 10% of analytic cap (${analyticCapMm3.toFixed(1)} mm³), got ${(relErr * 100).toFixed(2)}%`,
    );
  }
});

test("axial MCA AP and lateral diameters reflect patient-space affine orientation (not raw i/j indices)", () => {
  // 90-deg in-plane rotation (det = +1): worldX = j, worldY = -i, worldZ = k
  const affine = [
    0, 1, 0, 0,
    -1, 0, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ];
  // 3 voxels along i (-> world Y = AP = 3 mm), 9 voxels along j (-> world X = lateral = 9 mm)
  const vol = makeSyntheticVolume([15, 15, 7], affine, (i, j, k) =>
    i >= 4 && i <= 6 && j >= 2 && j <= 10 && k >= 2 && k <= 4 ? -900 : 500,
  );
  const seedMm = voxelToWorld(affine, 5, 6, 3);

  const { analysis } = segmentAirwayOrSinus(vol, {
    mode: "airway",
    maxIntensity: -450,
    seedMm,
  });

  assert.equal(analysis.metrics.mca.plane, "axial");
  assert.equal(analysis.metrics.mca.apMm, 3);
  assert.equal(analysis.metrics.mca.lateralMm, 9);
  assert.equal(analysis.metrics.extentsMm.ap, 3);
  assert.equal(analysis.metrics.extentsMm.ml, 9);
});

test("sinus mode emits heuristic midline notice and flags ostium / nasal-cavity leak when volume > 35 cm³", () => {
  // Case 1: enclosed cavity crossing patient midline (x = -10 to +10 mm)
  const midlineAffine = [
    1, 0, 0, -14,
    0, 1, 0, -10,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ];
  const midlineVol = makeSyntheticVolume([29, 21, 13], midlineAffine, (_i, _j, _k, [x, y, z]) =>
    x >= -10 && x <= 10 && y >= -4 && y <= 4 && z >= 3 && z <= 9 ? -900 : 600,
  );
  const midlineRes = segmentAirwayOrSinus(midlineVol, {
    mode: "sinus",
    maxIntensity: -450,
    graftLiftMm: 4,
    seedMm: [8, 0, 6],
  });
  assert.equal(midlineRes.analysis.leakGuard.touchedBoundary, false);
  // Midline crossing is an informational heuristic notice (scanner X=0 may not be patient midline)
  // so it emits a warning without failing the enclosed-cavity leak guard.
  assert.equal(midlineRes.analysis.leakGuard.ostiumLeakSuspected, false);
  assert.equal(midlineRes.analysis.leakGuard.passed, true);
  assert.ok(
    midlineRes.analysis.warnings.some((w) => /heuristic notice/i.test(w) && /midline/i.test(w)),
    `Expected midline heuristic notice, got: ${JSON.stringify(midlineRes.analysis.warnings)}`,
  );

  // Case 2: unilateral cavity exceeding 35 cm³ (40 x 34 x 30 mm = 40.8 cm³ at 2 mm voxels)
  const bigAffine = [
    2, 0, 0, 6,
    0, 2, 0, 0,
    0, 0, 2, 0,
    0, 0, 0, 1,
  ];
  const bigVol = makeSyntheticVolume([24, 21, 19], bigAffine, (i, j, k) =>
    i >= 2 && i <= 21 && j >= 2 && j <= 18 && k >= 2 && k <= 16 ? -900 : 600,
  );
  const bigRes = segmentAirwayOrSinus(bigVol, {
    mode: "sinus",
    maxIntensity: -450,
    graftLiftMm: 6,
    seedMm: voxelToWorld(bigAffine, 10, 10, 9),
  });
  assert.equal(bigRes.analysis.leakGuard.touchedBoundary, false);
  assert.ok(bigRes.analysis.metrics.volumeCm3 > 35);
  assert.equal(bigRes.analysis.leakGuard.ostiumLeakSuspected, true);
  assert.equal(bigRes.analysis.leakGuard.passed, false);
  assert.ok(
    bigRes.analysis.warnings.some((w) => /ostium|nasal-cavity/i.test(w) && /35 cm³/i.test(w)),
    `Expected >35 cm³ ostium leak warning, got: ${JSON.stringify(bigRes.analysis.warnings)}`,
  );
});
