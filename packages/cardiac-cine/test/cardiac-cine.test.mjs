import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeCardiacCine,
  parseGeometry,
  resolveLabels,
  computeApexToBaseNormal,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, "fixtures", "cardiac-cine-oracle-reference.json");

function buildAnnulusMask({
  nx = 64,
  ny = 64,
  nz = 3,
  edRi = 14,
  edW = 6,
  esRi = 10,
  esW = 9,
  gapDeg = 0,
  lvLabel = 2,
  myoLabel = 1,
  rvLabel = 0,
  addStrayMyo = false,
  addPapillaryHole = false,
  esMyo = true,
  edOnlyLastSlice = false,
}) {
  const msk = new Uint8Array(nx * ny * nz * 2);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  for (let z = 0; z < nz; z++) {
    for (let t = 0; t < 2; t++) {
      if (t === 1 && edOnlyLastSlice && z === nz - 1) continue;
      const ri = t === 0 ? edRi : esRi;
      const w = t === 0 ? edW : esW;
      const zOff = (t * nz + z) * nx * ny;
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const dx = x - cx;
          const dy = y - cy;
          const r = Math.hypot(dx, dy);
          const th = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
          if (addPapillaryHole && t === 0 && Math.hypot(dx - 3, dy) <= 2.2) {
            msk[zOff + x + y * nx] = myoLabel;
          } else if (r <= ri) {
            msk[zOff + x + y * nx] = lvLabel;
          } else if ((t === 0 || esMyo) && r <= ri + w && th >= gapDeg) {
            msk[zOff + x + y * nx] = myoLabel;
          } else if (addStrayMyo && t === 0 && Math.hypot(dx + edRi + edW + 6, dy) <= 2.2) {
            msk[zOff + x + y * nx] = myoLabel;
          } else if (rvLabel > 0 && Math.hypot(dx + ri + w + 5, dy) <= 4.5) {
            msk[zOff + x + y * nx] = rvLabel;
          }
        }
      }
    }
  }
  return msk;
}

test("disk summation volumetry, myocardial mass, CO, and BSA indexing", () => {
  const msk = buildAnnulusMask({ nx: 64, ny: 64, nz: 3, edRi: 14, edW: 6, esRi: 10, esW: 9 });
  const affine = [
    [1.5, 0, 0, 0],
    [0, 1.5, 0, 0],
    [0, 0, 8.0, 0],
    [0, 0, 0, 1],
  ];
  const res = analyzeCardiacCine({
    maskData: msk,
    dims: [64, 64, 3, 2],
    affine,
    heartRateBpm: 72,
    bsaM2: 1.8,
  });

  const voxMl = (1.5 * 1.5 * 8.0) / 1000;
  assert.equal(res.global.edFrame, 0);
  assert.equal(res.global.esFrame, 1);
  assert.ok(Math.abs(res.global.edvMl - res.global.edvVoxels * voxMl) < 1e-12);
  assert.ok(Math.abs(res.global.esvMl - res.global.esvVoxels * voxMl) < 1e-12);
  assert.ok(Math.abs(res.global.svMl - (res.global.edvMl - res.global.esvMl)) < 1e-12);
  assert.ok(Math.abs(res.global.efPct - (100 * res.global.svMl) / res.global.edvMl) < 1e-12);
  assert.ok(Math.abs(res.global.myoMassEdG - res.global.myoVoxelsEd * voxMl * 1.05) < 1e-12);
  assert.ok(Math.abs(res.global.cardiacOutputLMin - (res.global.svMl * 72) / 1000) < 1e-12);
  assert.ok(Math.abs(res.global.edviMlM2 - res.global.edvMl / 1.8) < 1e-12);
  assert.ok(Math.abs(res.mechanics.meanEdWallThicknessMm - 9.0) < 0.25);
  assert.ok(Math.abs(res.mechanics.meanEsWallThicknessMm - 13.5) < 0.25);
  assert.ok(Math.abs(res.mechanics.wallThickeningPct - 50.0) < 4.0);
  assert.ok(res.wallThicknessEdVolume instanceof Float32Array);
  assert.ok(res.wallThicknessEsVolume instanceof Float32Array);
  assert.ok(res.wallThicknessEdVolume.some((v) => v > 8 && v < 10));
});

test("open C-ring, papillary holes, and stray myocardial islands do not bias radial wall thickness", () => {
  const eye = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 5, 0],
    [0, 0, 0, 1],
  ];
  const closed = analyzeCardiacCine({
    maskData: buildAnnulusMask({ nx: 80, ny: 80, nz: 3, edRi: 20, edW: 8, esRi: 15, esW: 11 }),
    dims: [80, 80, 3, 2],
    affine: eye,
  });
  const open240 = analyzeCardiacCine({
    maskData: buildAnnulusMask({ nx: 80, ny: 80, nz: 3, edRi: 20, edW: 8, esRi: 15, esW: 11, gapDeg: 240 }),
    dims: [80, 80, 3, 2],
    affine: eye,
  });
  const withIslands = analyzeCardiacCine({
    maskData: buildAnnulusMask({
      nx: 80,
      ny: 80,
      nz: 3,
      edRi: 20,
      edW: 8,
      esRi: 15,
      esW: 11,
      addPapillaryHole: true,
      addStrayMyo: true,
    }),
    dims: [80, 80, 3, 2],
    affine: eye,
  });

  assert.ok(Math.abs(closed.mechanics.meanEdWallThicknessMm - 8.0) < 0.05);
  assert.ok(Math.abs(open240.mechanics.meanEdWallThicknessMm - 8.0) < 0.05);
  assert.equal(open240.slices[1].edRingStatus, "open");
  assert.ok(open240.warnings.some((w) => w.includes("Open myocardial ring")));
  assert.ok(Math.abs(withIslands.mechanics.meanEdWallThicknessMm - closed.mechanics.meanEdWallThicknessMm) < 1e-12);
  assert.ok(withIslands.mechanics.holesFilledEd > 0);
  assert.ok(withIslands.mechanics.strayMyoRemovedEd > 0);
});

test("whole-stack volumetry includes ED-only basal slices and handles absent ES myocardium cleanly", () => {
  const eye = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 8, 0],
    [0, 0, 0, 1],
  ];
  const msk = buildAnnulusMask({
    nx: 64,
    ny: 64,
    nz: 4,
    edRi: 14,
    edW: 6,
    esRi: 10,
    esW: 9,
    esMyo: false,
    edOnlyLastSlice: true,
  });
  const res = analyzeCardiacCine({ maskData: msk, dims: [64, 64, 4, 2], affine: eye });

  assert.equal(res.global.myoMassEsG, null);
  assert.equal(res.mechanics.meanEsWallThicknessMm, null);
  assert.equal(res.mechanics.wallThickeningPct, null);
  assert.equal(res.mechanics.midEquivRadiusChangePct, null);
  assert.equal(res.wallThicknessEsVolume, null);
  assert.ok(res.mechanics.meanEdWallThicknessMm > 5.5);
  assert.ok(res.mechanics.endoEquivRadiusChangePct < -20);
  assert.equal(res.mechanics.basalDescentFlag, true);
  assert.deepEqual(res.mechanics.edOnlyLvSlices, [3]);
  assert.equal(res.mechanics.pairedEndoSliceCount, 3);
  assert.equal(res.mechanics.totalEdLvSliceCount, 4);
  // Whole-stack EDV includes all 4 slices (not just 3 paired slices)
  assert.ok(res.slices[3].edLvVoxels > 500);
  assert.equal(res.slices[3].esLvVoxels, 0);
  assert.ok(res.global.edvVoxels > res.slices[0].edLvVoxels * 3.5);
});

test("3D RAS determinant-corrected AHA orientation is invariant to reflection and slice reversal", () => {
  const N = 64;
  const runCase = (detSign, order) => {
    const tilt = (25 * Math.PI) / 180;
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    const sz = order === "apex_to_base" ? -1 : 1;
    const affine = [
      [detSign, 0, 0, 0],
      [0, ct, -st * sz * 5, 0],
      [0, st, ct * sz * 5, 0],
      [0, 0, 0, 1],
    ];
    const msk = new Uint8Array(N * N * 3 * 2);
    for (let t = 0; t < 2; t++) {
      const ri = t === 0 ? 12 : 9;
      for (let z = 0; z < 3; z++) {
        const zOff = (t * 3 + z) * N * N;
        for (let y = 0; y < N; y++) {
          for (let x = 0; x < N; x++) {
            const xa = detSign * (x - 31.5);
            const ya = y - 31.5;
            const r = Math.hypot(xa, ya);
            const th = ((Math.atan2(ya, xa) * 180) / Math.PI + 360) % 360;
            const w = th >= 60 && th < 120 ? 10 : 5;
            if (r <= ri) msk[zOff + x + y * N] = 2;
            else if (r <= ri + w) msk[zOff + x + y * N] = 1;
            else if (Math.hypot(xa + 23, ya) <= 4.5) msk[zOff + x + y * N] = 3;
          }
        }
      }
    }
    return analyzeCardiacCine({
      maskData: msk,
      dims: [N, N, 3, 2],
      affine,
      sliceOrder: order,
      anatomicalAha: true,
    });
  };

  for (const detSign of [1, -1]) {
    for (const order of ["apex_to_base", "base_to_apex"]) {
      const r = runCase(detSign, order);
      assert.equal(r.regionalMode, "aha");
      assert.equal(r.orientationSource, "rv_centroid_ras");
      const ant = r.sectors.find((s) => s.label === "Mid Anterior");
      const inf = r.sectors.find((s) => s.label === "Mid Inferior");
      assert.ok(ant && ant.edWallThicknessMm > 9.5, `det=${detSign} order=${order} ant=${ant?.edWallThicknessMm}`);
      assert.ok(inf && inf.edWallThicknessMm < 5.5, `det=${detSign} order=${order} inf=${inf?.edWallThicknessMm}`);
    }
  }

  // Manual septalAngleDeg path uses the exact same determinant-corrected 3D RAS right-hand rule
  const runManual = (detSign, order) => {
    const sz = order === "apex_to_base" ? -1 : 1;
    const affine = [
      [detSign, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, sz * 5, 0],
      [0, 0, 0, 1],
    ];
    const msk = new Uint8Array(N * N * 3 * 2);
    for (let t = 0; t < 2; t++) {
      const ri = t === 0 ? 12 : 9;
      for (let z = 0; z < 3; z++) {
        const zOff = (t * 3 + z) * N * N;
        for (let y = 0; y < N; y++) {
          for (let x = 0; x < N; x++) {
            const xa = detSign * (x - 31.5);
            const ya = y - 31.5;
            const r = Math.hypot(xa, ya);
            const th = ((Math.atan2(ya, xa) * 180) / Math.PI + 360) % 360;
            const w = th >= 60 && th < 120 ? 10 : 5;
            if (r <= ri) msk[zOff + x + y * N] = 2;
            else if (r <= ri + w) msk[zOff + x + y * N] = 1;
          }
        }
      }
    }
    return analyzeCardiacCine({
      maskData: msk,
      dims: [N, N, 3, 2],
      affine,
      sliceOrder: order,
      anatomicalAha: true,
      septalAngleDeg: detSign === 1 ? 180 : 0,
    });
  };
  for (const detSign of [1, -1]) {
    for (const order of ["apex_to_base", "base_to_apex"]) {
      const rm = runManual(detSign, order);
      assert.equal(rm.regionalMode, "aha");
      assert.equal(rm.orientationSource, "manual_septal_angle");
      const ant = rm.sectors.find((s) => s.label === "Mid Anterior");
      const inf = rm.sectors.find((s) => s.label === "Mid Inferior");
      assert.ok(ant && ant.edWallThicknessMm > 9.5, `manual det=${detSign} order=${order} ant=${ant?.edWallThicknessMm}`);
      assert.ok(inf && inf.edWallThicknessMm < 5.5, `manual det=${detSign} order=${order} inf=${inf?.edWallThicknessMm}`);
    }
  }

  // <3 slices with anatomicalAha=true downgrades cleanly to geometric mode
  const tooFewSlices = analyzeCardiacCine({
    maskData: buildAnnulusMask({ nx: 48, ny: 48, nz: 2, edRi: 10, edW: 4, esRi: 7, esW: 6, rvLabel: 3 }),
    dims: [48, 48, 2, 2],
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]],
    sliceOrder: "apex_to_base",
    anatomicalAha: true,
    septalAngleDeg: 180,
  });
  assert.equal(tooFewSlices.regionalMode, "geometric");

  // Unconfirmed sliceOrder="auto" downgrades anatomicalAha to geometric sectors
  const geom = parseGeometry([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]]);
  const n = computeApexToBaseNormal(geom, "apex_to_base");
  assert.deepEqual(n, [0, 0, 1]);
  const downgraded = analyzeCardiacCine({
    maskData: buildAnnulusMask({ nx: 48, ny: 48, nz: 3, edRi: 10, edW: 4, esRi: 7, esW: 6, rvLabel: 3 }),
    dims: [48, 48, 3, 2],
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]],
    sliceOrder: "auto",
    anatomicalAha: true,
  });
  assert.equal(downgraded.regionalMode, "geometric");
  assert.equal(downgraded.orientationSource, "geometric_only");
});

test("PER/PFR enforces periodic vs non-periodic boundary handling and prevents prospective wraparound spikes", () => {
  const makeCurve = (ntTotal, ntAcquired, dtSeconds, heartRateBpm) => {
    const nx = 40;
    const ny = 40;
    const msk = new Uint8Array(nx * ny * ntAcquired);
    for (let t = 0; t < ntAcquired; t++) {
      const vox = Math.round(800 + 300 * Math.cos((2 * Math.PI * t) / ntTotal));
      const tOff = t * nx * ny;
      for (let i = 0; i < vox; i++) msk[tOff + i] = 2;
    }
    return analyzeCardiacCine({
      maskData: msk,
      dims: [nx, ny, 1, ntAcquired],
      affine: [[10, 0, 0, 0], [0, 10, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
      dtSeconds,
      heartRateBpm,
    });
  };

  const full = makeCurve(20, 20, 0.05, 60);
  const partial = makeCurve(20, 16, 0.05, 60);
  const noDt = makeCurve(20, 20, null, 60);

  assert.equal(full.dynamics.available, true);
  assert.equal(full.dynamics.periodicWrapped, true);
  assert.ok(Math.abs(full.dynamics.perMlS - 186) < 2);
  assert.ok(Math.abs(full.dynamics.pfrMlS - 186) < 2);

  assert.equal(partial.dynamics.available, true);
  assert.equal(partial.dynamics.periodicWrapped, false);
  assert.ok(partial.dynamics.pfrMlS < 195);
  assert.ok(partial.warnings.some((w) => w.includes("non-periodic")));

  // Never derives dt from heartRateBpm alone, and ignores implausible pixdim[4] > 5.0 s
  assert.equal(noDt.dynamics.available, false);
  const badDt = makeCurve(20, 20, 50.0, 60);
  assert.equal(badDt.dynamics.available, false);
  assert.ok(badDt.warnings.some((w) => w.includes("exceeds 5.0 s")));
});

test("label conventions (ACDC, M&Ms, custom), RV function, and swapped-label guard", () => {
  assert.deepEqual(resolveLabels({ labelConvention: "acdc" }), { convention: "acdc", rv: 1, myo: 2, lv: 3 });
  assert.deepEqual(resolveLabels({ labelConvention: "mnms" }), { convention: "mnms", lv: 1, myo: 2, rv: 3 });
  assert.throws(() => resolveLabels({ labelConvention: "custom", lvLabel: 2, myoLabel: 2 }), /distinct/);

  const acdcMask = buildAnnulusMask({
    nx: 64,
    ny: 64,
    nz: 3,
    edRi: 12,
    edW: 5,
    esRi: 8,
    esW: 7,
    lvLabel: 3,
    myoLabel: 2,
    rvLabel: 1,
  });
  // Shrink RV at ES so RV EF is computed
  for (let i = 64 * 64 * 3; i < acdcMask.length; i++) {
    if (acdcMask[i] === 1 && i % 2 === 0) acdcMask[i] = 0;
  }
  const res = analyzeCardiacCine({
    maskData: acdcMask,
    dims: [64, 64, 3, 2],
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]],
    labelConvention: "acdc",
  });
  assert.ok(res.rv !== null && res.rv.efPct > 40 && res.rv.efPct < 60);

  // Reading same mask with wrong M&Ms convention (LV=1, RV=3) triggers topology warning
  const wrongRes = analyzeCardiacCine({
    maskData: acdcMask,
    dims: [64, 64, 3, 2],
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]],
    labelConvention: "mnms",
  });
  assert.ok(wrongRes.warnings.some((w) => w.includes("do not touch")));
});

test("input validation rejects malformed masks, static volumes, and invalid parameters", () => {
  const eye = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]];
  assert.throws(() => analyzeCardiacCine({ maskData: new Uint8Array(32), dims: [4, 4, 1, 2], affine: eye }), /at least 2/);
  const staticMask = new Uint8Array(32);
  staticMask[5] = 2;
  staticMask[21] = 2;
  assert.throws(() => analyzeCardiacCine({ maskData: staticMask, dims: [4, 4, 1, 2], affine: eye }), /strictly exceed/);
  const floatMask = new Float32Array(32);
  floatMask[5] = 1.25;
  assert.throws(() => analyzeCardiacCine({ maskData: floatMask, dims: [4, 4, 1, 2], affine: eye }), /integer labels/);
  assert.throws(
    () => analyzeCardiacCine({ maskData: staticMask, dims: [4, 4, 1, 2], affine: [[1,0,0,0],[0,1,0,0],[0,0,0,0],[0,0,0,1]] }),
    /Degenerate|singular/i
  );
  assert.throws(
    () => analyzeCardiacCine({ maskData: staticMask, dims: [4, 4, 1, 2], affine: eye, myocardialDensity: 2.5 }),
    /Myocardial density/
  );
});

test("frozen container oracle reference fixture records all 4 passing gates", () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
  assert.equal(fixture.app, "cardiac-cine");
  assert.equal(fixture.gates.gate1_mouse.passed, true);
  assert.ok(fixture.gates.gate1_mouse.maxScalarDiff < 1e-11);
  assert.equal(fixture.gates.gate1_mouse.edvUl, 74.67);
  assert.equal(fixture.gates.gate1_mouse.holesFilledEd, 40);
  assert.equal(fixture.gates.gate2_sunnybrook.passed, true);
  assert.ok(fixture.gates.gate2_sunnybrook.maxScalarDiff < 1e-11);
  assert.equal(fixture.gates.gate2_sunnybrook.pairedEndoSlices, 8);
  assert.equal(fixture.gates.gate3_phantoms.passed, true);
  assert.equal(fixture.gates.gate3_phantoms.ahaInvarianceCombinationsPassed, 24);
  assert.equal(fixture.gates.gate3_phantoms.incompletePeriodicWrapped, false);
  assert.equal(fixture.gates.gate4_contracts.passed, true);
});
