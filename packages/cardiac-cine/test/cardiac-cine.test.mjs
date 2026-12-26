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

test("automatic ED/ES skips partially contoured mid-slice and stray-blob frames instead of yielding bogus ~95% EF", () => {
  const nx = 32;
  const ny = 32;
  const nz = 8;
  const nt = 10;
  const nSlice = nx * ny;
  const nVol = nSlice * nz;
  const msk = new Uint8Array(nVol * nt);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;

  const paintSlice = (t, z, rLv, rMyo) => {
    const off = t * nVol + z * nSlice;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const r = Math.hypot(x - cx, y - cy);
        if (r <= rLv) msk[off + x + y * nx] = 2;
        else if (r <= rMyo) msk[off + x + y * nx] = 1;
      }
    }
  };

  // Frame 0 (ED): all 8 slices contoured; Frame 4 (ES): 7 of 8 slices contoured (normal basal descent).
  for (let z = 0; z < nz; z++) paintSlice(0, z, 8, 11);
  for (let z = 0; z < nz - 1; z++) paintSlice(4, z, 5, 9);
  // Other frames: only mid-slice z=4 contoured (or stray blob on frame 5) -> must be skipped!
  for (let t = 1; t < nt; t++) {
    if (t === 4) continue;
    paintSlice(t, 4, t === 5 ? 2 : 6, 10);
  }

  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 8, 0], [0, 0, 0, 1]];
  const res = analyzeCardiacCine({ maskData: msk, dims: [nx, ny, nz, nt], affine, dtSeconds: 0.05 });

  assert.equal(res.global.edFrame, 0);
  assert.equal(res.global.esFrame, 4, "must pick fully contoured ES frame 4, not mid-slice frame 5");
  assert.ok(res.global.efPct > 55 && res.global.efPct < 75, `expected physiological EF ~65%, got ${res.global.efPct}`);
  assert.equal(res.dynamics.available, false, "PER/PFR must not run when intermediate frames are partially contoured");
  assert.ok(res.warnings.some((w) => /partially contoured frame/i.test(w)));

  // 3-slice stack where true ES has 1 of 3 slices due to basal descent must NOT skip the true ES frame
  const nz3 = 3;
  const msk3 = new Uint8Array(nSlice * nz3 * 4);
  const paint3 = (t, z, rLv) => {
    const off = t * nSlice * nz3 + z * nSlice;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        if (Math.hypot(x - cx, y - cy) <= rLv) msk3[off + x + y * nx] = 2;
      }
    }
  };
  for (let z = 0; z < 3; z++) paint3(0, z, 8); // ED: 3 slices
  for (let z = 0; z < 2; z++) paint3(1, z, 6); // mid: 2 slices
  paint3(2, 1, 5); // true ES: 1 of 3 slices
  for (let z = 0; z < 2; z++) paint3(3, z, 7);
  const res3 = analyzeCardiacCine({ maskData: msk3, dims: [nx, ny, nz3, 4], affine });
  assert.equal(res3.global.esFrame, 2, "3-slice stack must retain true 1-of-3 ES frame");

  // 9-slice stack where ES has only 5 of 9 slices must emit an explicit coverage warning
  const nz9 = 9;
  const msk9 = new Uint8Array(nSlice * nz9 * 2);
  const paint9 = (t, z, rLv) => {
    const off = t * nSlice * nz9 + z * nSlice;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        if (Math.hypot(x - cx, y - cy) <= rLv) msk9[off + x + y * nx] = 2;
      }
    }
  };
  for (let z = 0; z < 9; z++) paint9(0, z, 8);
  for (let z = 2; z <= 6; z++) paint9(1, z, 6); // 5 of 9 slices
  const res9 = analyzeCardiacCine({ maskData: msk9, dims: [nx, ny, nz9, 2], affine });
  assert.ok(res9.warnings.some((w) => /only 5 of 9 slices/i.test(w)));
});

test("default pixdim[4]=1.0 s header is ignored for PER/PFR with warning while explicit frameDurationMs wins", () => {
  const nx = 32;
  const ny = 32;
  const nt = 20;
  const msk = new Uint8Array(nx * ny * nt);
  for (let t = 0; t < nt; t++) {
    const vox = Math.round(400 + 150 * Math.cos((2 * Math.PI * t) / nt));
    const tOff = t * nx * ny;
    for (let i = 0; i < vox; i++) msk[tOff + i] = 2;
  }
  const affine = [[10, 0, 0, 0], [0, 10, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];

  // Default 1.0 s pixdim[4] on a 20-frame cine (20 s span) must omit PER/PFR and warn
  const res1s = analyzeCardiacCine({ maskData: msk, dims: [nx, ny, 1, nt], affine, dtSeconds: 1.0 });
  assert.equal(res1s.dynamics.available, false);
  assert.equal(res1s.dynamics.perMlS, null);
  assert.equal(res1s.dynamics.pfrMlS, null);
  assert.ok(res1s.warnings.some((w) => /implausible for a single cardiac cycle/i.test(w)));

  // True 0.045 s header computes PER/PFR normally without timing warning
  const resTrue = analyzeCardiacCine({ maskData: msk, dims: [nx, ny, 1, nt], affine, dtSeconds: 0.045 });
  assert.equal(resTrue.dynamics.available, true);
  assert.ok(resTrue.dynamics.perMlS > 50);
  assert.equal(resTrue.warnings.some((w) => /implausible/i.test(w)), false);

  // Unverified NIfTI pixdim[4] exceeding 1.5x RR omits PER/PFR
  const resBadHeaderHr = analyzeCardiacCine({
    maskData: msk,
    dims: [nx, ny, 1, nt],
    affine,
    dtSeconds: 0.09, // 1.8 s span vs 0.6 s RR at 100 bpm
    heartRateBpm: 100,
  });
  assert.equal(resBadHeaderHr.dynamics.available, false);
  assert.ok(resBadHeaderHr.warnings.some((w) => /exceeds 1\.5× the RR interval/i.test(w)));

  // Explicit user-supplied frameDurationMs wins on multi-beat cines (warns on RR difference, keeps PER/PFR)
  const resMultiBeatExplicit = analyzeCardiacCine({
    maskData: msk,
    dims: [nx, ny, 1, nt],
    affine,
    frameDurationMs: 45,
    heartRateBpm: 134, // 2 beats in 20 frames
  });
  assert.equal(resMultiBeatExplicit.dynamics.available, true);
  assert.ok(resMultiBeatExplicit.dynamics.perMlS > 50);
  assert.ok(resMultiBeatExplicit.warnings.some((w) => /differs from RR interval/i.test(w)));

  // Genuine 2-beat cine (20 frames, 80 ms explicit duration, 75 bpm -> 1.6 s > 1.25 * 0.8 s) where
  // global max ED is at frame 5 and global min ES is at the last frame (19): PER and PFR must both
  // be evaluated over interior frames [1..nt-2], never collapsing PFR to 0 mL/s.
  const nx2 = 24;
  const ny2 = 24;
  const nz2 = 4;
  const nt2 = 20;
  const radii2Beat = [6.0, 6.8, 7.5, 8.2, 8.8, 9.5, 8.5, 7.2, 6.0, 5.2, 4.6, 5.8, 7.0, 8.0, 8.8, 9.1, 8.2, 6.8, 5.4, 4.0];
  const mask2Beat = new Uint8Array(nx2 * ny2 * nz2 * nt2);
  for (let t = 0; t < nt2; t++) {
    const r = radii2Beat[t];
    for (let z = 0; z < nz2; z++) {
      for (let y = 0; y < ny2; y++) {
        for (let x = 0; x < nx2; x++) {
          if (Math.hypot(x - 11.5, y - 11.5) <= r) {
            mask2Beat[x + nx2 * (y + ny2 * (z + nz2 * t))] = 2;
          }
        }
      }
    }
  }
  const res2Beat = analyzeCardiacCine({
    maskData: mask2Beat,
    dims: [nx2, ny2, nz2, nt2],
    affine: [[5, 0, 0, 0], [0, 5, 0, 0], [0, 0, 10, 0], [0, 0, 0, 1]],
    frameDurationMs: 80,
    heartRateBpm: 75,
  });
  assert.equal(res2Beat.global.edFrame, 5);
  assert.equal(res2Beat.global.esFrame, 19);
  assert.equal(res2Beat.dynamics.available, true);
  assert.ok(res2Beat.dynamics.perMlS > 500, `expected real PER, got ${res2Beat.dynamics.perMlS}`);
  assert.ok(res2Beat.dynamics.pfrMlS > 500, `expected real PFR on 2-beat cine, got ${res2Beat.dynamics.pfrMlS}`);
  assert.equal(res2Beat.dynamics.pfrFrame, 12);

  // Non-periodic single-beat cine (no HR given) ending at ES (frame 9 of 10): filling after ES is not
  // captured, so PFR must be null (never 0) with an explicit reason while PER remains positive.
  const nt10 = 10;
  const maskEndsAtEs = new Uint8Array(nx2 * ny2 * nz2 * nt10);
  const radiiEndEs = [9.5, 9.2, 8.8, 8.2, 7.5, 6.8, 6.0, 5.2, 4.6, 4.0];
  for (let t = 0; t < nt10; t++) {
    const r = radiiEndEs[t];
    for (let z = 0; z < nz2; z++) {
      for (let y = 0; y < ny2; y++) {
        for (let x = 0; x < nx2; x++) {
          if (Math.hypot(x - 11.5, y - 11.5) <= r) {
            maskEndsAtEs[x + nx2 * (y + ny2 * (z + nz2 * t))] = 2;
          }
        }
      }
    }
  }
  const resEndEs = analyzeCardiacCine({
    maskData: maskEndsAtEs,
    dims: [nx2, ny2, nz2, nt10],
    affine: [[5, 0, 0, 0], [0, 5, 0, 0], [0, 0, 10, 0], [0, 0, 0, 1]],
    frameDurationMs: 40,
  });
  assert.equal(resEndEs.global.edFrame, 0);
  assert.equal(resEndEs.global.esFrame, 9);
  assert.equal(resEndEs.dynamics.available, true);
  assert.ok(resEndEs.dynamics.perMlS > 0);
  assert.equal(resEndEs.dynamics.pfrMlS, null);
  assert.equal(resEndEs.dynamics.pfrEdvS, null);
  assert.equal(resEndEs.dynamics.pfrFrame, null);
  assert.match(resEndEs.dynamics.pfrReason, /filling after end-systole was not captured/i);
});

test("validateMaskData rejects swapped continuous intensity image (>128 labels) and allows multi-organ masks with warning", () => {
  const eye = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]];
  // Simulated swapped cine MRI with 200 distinct integer intensity levels
  const cineAsMask = new Uint16Array(16 * 16 * 2 * 2);
  for (let i = 0; i < cineAsMask.length; i++) cineAsMask[i] = i % 200;
  assert.throws(
    () => analyzeCardiacCine({ maskData: cineAsMask, dims: [16, 16, 2, 2], affine: eye }),
    /distinct non-zero integer values.*swapped/i
  );

  // Multi-organ integer mask (e.g. 29 labels including labels 4..29) is accepted with an unexpected-label warning
  const withOrgans = buildAnnulusMask({ nx: 48, ny: 48, nz: 2, edRi: 10, edW: 4, esRi: 7, esW: 6 });
  for (let k = 4; k < 30; k++) withOrgans[k] = k;
  const resOrgans = analyzeCardiacCine({ maskData: withOrgans, dims: [48, 48, 2, 2], affine: eye });
  assert.ok(resOrgans.global.efPct > 0);
  assert.ok(resOrgans.warnings.some((w) => /outside the selected "standard_lv" convention/i.test(w)));
});
