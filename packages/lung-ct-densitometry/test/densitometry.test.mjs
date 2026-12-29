import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  schneiderDensityGPerCm3,
  voxelAirFraction,
  computeRegionDensitometry,
  detectAxialAxis,
  computeVoxelVolumeMm3,
  segmentLungAuto,
  analyzeLungCtVolume,
} from "../src/index.js";

describe("Schneider mass density, CIP thresholds, and exact percentiles", () => {
  it("matches all four Schneider (2000) / CIP mass branches including -1000 clamp and discontinuities", () => {
    // Low branch clamped at -1000 HU: density = 1.21e-3 g/cm^3
    assert.ok(Math.abs(schneiderDensityGPerCm3(-1000) - 1.21e-3) < 1e-12);
    assert.ok(Math.abs(schneiderDensityGPerCm3(-1200) - 1.21e-3) < 1e-12);
    // Just below -98 HU approaches 0.93 g/cm^3
    assert.ok(Math.abs(schneiderDensityGPerCm3(-98.000001) - 0.93) < 1e-5);
    // [-98, 18] branch
    assert.ok(Math.abs(schneiderDensityGPerCm3(-98) - (1.018 + 0.893 * (-0.098))) < 1e-12);
    assert.ok(Math.abs(schneiderDensityGPerCm3(18) - (1.018 + 0.893 * 0.018)) < 1e-12);
    // (18, 100] branch (preserves CIP discontinuity at 18 HU)
    assert.ok(Math.abs(schneiderDensityGPerCm3(18.5) - (1.003 + 1.169 * 0.0185)) < 1e-12);
    assert.ok(Math.abs(schneiderDensityGPerCm3(100) - (1.003 + 1.169 * 0.1)) < 1e-12);
    // > 100 branch (preserves CIP discontinuity at 100 HU)
    assert.ok(Math.abs(schneiderDensityGPerCm3(101) - (1.017 + 0.592 * 0.101)) < 1e-12);
  });

  it("enforces strict < for LAA, strict > for HAA, exact integer vs float percentile parity, and SciPy small-sample moments", () => {
    // Exact boundary values: -950 must NOT count in LAA-950 (< -950), -700 must NOT count in HAA-700 (> -700)
    const vals = new Float64Array([-1020, -951, -950, -900, -856, -700, -600, -500, -250, -100, 0, 250]);
    const idx = Array.from({ length: vals.length }, (_, i) => i);
    const thresholds = { hyperHu: -900, normUpperHu: -500, nonAeratedHu: -100 };
    const rInt = computeRegionDensitometry(vals, idx, 1.0, thresholds, { includeHistogram: true });

    // Integer fast path vs non-integer sort fallback (+1e-9 perturbation inside same bins)
    const valsFloat = Float64Array.from(vals, (v) => v + 1e-7);
    const rFloat = computeRegionDensitometry(valsFloat, idx, 1.0, thresholds);

    assert.ok(Math.abs(rInt.laa950Pct - (2 / 12) * 100) < 1e-12); // -1020, -951 only
    assert.ok(Math.abs(rInt.haa700Pct - (6 / 12) * 100) < 1e-12); // -600, -500, -250, -100, 0, 250
    assert.ok(Math.abs(rInt.hyperinflatedPct - (3 / 12) * 100) < 1e-12); // < -900: -1020, -951, -950
    assert.ok(Math.abs(rInt.normallyAeratedPct - (4 / 12) * 100) < 1e-12); // [-900, -500): -900, -856, -700, -600
    assert.ok(Math.abs(rInt.poorlyAeratedPct - (2 / 12) * 100) < 1e-12); // [-500, -100): -500, -250
    assert.ok(Math.abs(rInt.nonAeratedPct - (3 / 12) * 100) < 1e-12); // >= -100: -100, 0, 250

    // Integer fast-path percentiles match float sort fallback
    assert.ok(Math.abs(rInt.perc15Hu - rFloat.perc15Hu) < 1e-6);
    assert.ok(Math.abs(rInt.medianHu - rFloat.medianHu) < 1e-6);

    // Histogram accounting reconciles exactly (underflow + 122 bins + overflow == total voxels)
    const histSum = rInt.histogram.bins.reduce((acc, b) => acc + b.voxelCount, 0);
    assert.equal(histSum, vals.length);
    assert.equal(rInt.histogram.overflowCount, 1); // +250 > +200
    assert.ok(Math.abs(rInt.histogram.bins.at(-1).cumulativePct - 100) < 1e-12);

    // SciPy small-sample rules: [1, 2] -> skew=0, kurt=-2; [1, 2, 3] -> skew=0, kurt=-1.5
    const r2 = computeRegionDensitometry(new Float64Array([-800, -700]), [0, 1], 1.0, thresholds);
    assert.ok(Math.abs(r2.skewness - 0) < 1e-12);
    assert.ok(Math.abs(r2.kurtosis - -2) < 1e-12);
    const r3 = computeRegionDensitometry(new Float64Array([-800, -700, -600]), [0, 1, 2], 1.0, thresholds);
    assert.ok(Math.abs(r3.skewness - 0) < 1e-12);
    assert.ok(Math.abs(r3.kurtosis - -1.5) < 1e-12);

    // Air fraction clamping outside [-1000, 0]
    assert.equal(voxelAirFraction(-1200), 1);
    assert.equal(voxelAirFraction(-500), 0.5);
    assert.equal(voxelAirFraction(150), 0);
  });
});

describe("axial axis orientation, sheared affine volume, and automatic lung segmentation", () => {
  it("selects axial axis via normalized direction cosines independent of anisotropic spacing and computes sheared |det(A)|", () => {
    // Axis 1 is world Z (coronal storage) with thin 0.5 mm spacing vs 2.0 mm in-plane
    const coronalAffine = [
      [2.0, 0, 0, 0],
      [0, 0, 2.0, 0],
      [0, 0.5, 0, 0],
      [0, 0, 0, 1],
    ];
    const orient = detectAxialAxis(coronalAffine);
    assert.equal(orient.axialAxis, 1);
    assert.equal(orient.isStronglyOblique, false);

    // Sheared gantry-tilted affine: |det(A)| = 1 * 1 * 2 = 2.0 mm^3 (while column norm product is 1 * sqrt(2) * 2 = 2.828)
    const sheared = [
      [1, 0, 0, 0],
      [0, 1, 0.5, 0],
      [0, 1, 2.0, 0],
      [0, 0, 0, 1],
    ];
    assert.ok(Math.abs(computeVoxelVolumeMm3(sheared) - 1.5) < 1e-12);
  });

  it("segments bilateral enclosed lungs on coronal-permuted storage, fills internal vessel holes, rejects small bowel gas, and excludes non-finite voxels", () => {
    // Build a 24 x 16 x 24 phantom where axis 1 (ny=16) is superior-inferior!
    // Exterior = -1000 HU; body cylinder = +50 HU; two lungs = -700 HU with an internal +40 HU vessel hole;
    // plus a small 8-voxel bowel gas pocket = -800 HU (< 0.35 ratio) and a trachea opening to y=15!
    const nx = 24;
    const ny = 16;
    const nz = 24;
    const n = nx * ny * nz;
    const data = new Float32Array(n).fill(-1000);
    const idx = (x, y, z) => x + nx * (y + ny * z);

    for (let y = 0; y < ny; y++) {
      for (let z = 3; z < 21; z++) {
        for (let x = 3; x < 21; x++) {
          data[idx(x, y, z)] = 50; // soft-tissue torso
        }
      }
    }
    // Right lung (x=5..10, y=4..12, z=6..18) and Left lung (x=13..18, y=4..12, z=6..18)
    for (let y = 4; y <= 12; y++) {
      for (let z = 6; z <= 18; z++) {
        for (let x = 5; x <= 10; x++) data[idx(x, y, z)] = -700;
        for (let x = 13; x <= 18; x++) data[idx(x, y, z)] = -720;
      }
    }
    // Internal pulmonary vessel (+40 HU) inside right lung -> must be recovered by 2D hole-filling
    data[idx(7, 8, 12)] = 40;
    // Trachea exiting y=13..15 into top cap (must NOT leak exterior air into lungs because y is axialAxis!)
    for (let y = 12; y <= 15; y++) data[idx(10, y, 12)] = -980;
    // Small abdominal bowel gas bubble at y=1..2 (8 voxels, far below 0.35 ratio -> must be rejected!)
    for (let y = 1; y <= 2; y++) {
      for (let z = 10; z <= 11; z++) {
        for (let x = 10; x <= 11; x++) data[idx(x, y, z)] = -850;
      }
    }
    // One NaN voxel inside left lung -> must be excluded gracefully from statistics
    data[idx(15, 8, 12)] = Number.NaN;

    const coronalAffine = [
      [1, 0, 0, 0],
      [0, 0, 1, 0],
      [0, 1, 0, 0],
      [0, 0, 0, 1],
    ];

    const seg = segmentLungAuto(data, [nx, ny, nz], {
      affine: coronalAffine,
      autoUpperHu: -200,
      autoLowerHu: -1050,
      minSecondComponentRatio: 0.35,
      fillHoles2d: true,
    });

    assert.equal(seg.axialAxis, 1);
    assert.equal(seg.keptComponents.length, 2); // Both separated lungs kept
    assert.equal(seg.mask[idx(7, 8, 12)], 1); // Vessel hole filled
    assert.equal(seg.mask[idx(10, 1, 10)], 0); // Bowel gas rejected
    assert.equal(seg.mask[idx(0, 8, 0)], 0); // Exterior air rejected

    const res = analyzeLungCtVolume(
      { data, dims: [nx, ny, nz], affine: coronalAffine },
      { aerationPreset: "clinical_gattinoni", fillHoles2d: "yes" }
    );
    assert.equal(res.diagnostics.autoSegmented, true);
    assert.equal(res.diagnostics.preliminaryThresholdMask, true);
    assert.equal(res.diagnostics.nonFiniteVoxels, 1);
    assert.ok(res.warnings.some((w) => /Preliminary automatic HU-threshold mask/.test(w)));
    assert.ok(res.warnings.some((w) => /Excluded 1 non-finite/.test(w)));
  });

  it("rejects non-HU positive-only volumes and invalid custom threshold ordering", () => {
    const posVol = new Float32Array(8 * 8 * 8).fill(500);
    assert.throws(
      () => analyzeLungCtVolume({ data: posVol, dims: [8, 8, 8], spacingMm: [1, 1, 1] }),
      /no negative Hounsfield Unit values/
    );

    const huVol = new Float32Array(8 * 8 * 8).fill(-1000);
    assert.throws(
      () =>
        analyzeLungCtVolume(
          { data: huVol, dims: [8, 8, 8], spacingMm: [1, 1, 1] },
          { aerationPreset: "custom", hyperHu: -400, normUpperHu: -500, nonAeratedHu: -100 }
        ),
      /must satisfy hyperHu/
    );
  });

  it("handles histogram 199.99999999999997 boundary, near-constant SciPy moments, >255 ROI labels, and dropped-lung warning", () => {
    // 1. Histogram near +200 HU boundary must reconcile 5/5 voxels (100%)
    const edgeVals = new Float64Array([-900, -500, 0, 199.99999999999997, 200]);
    const rEdge = computeRegionDensitometry(
      edgeVals,
      [0, 1, 2, 3, 4],
      1.0,
      { hyperHu: -900, normUpperHu: -500, nonAeratedHu: -100 },
      { includeHistogram: true }
    );
    const total = rEdge.histogram.bins.reduce((s, b) => s + b.voxelCount, 0);
    assert.equal(total, 5);
    assert.ok(Math.abs(rEdge.histogram.bins.at(-1).cumulativePct - 100) < 1e-12);

    // 2. Near-constant float array matches SciPy FinFo eps guard (finite skewness & kurtosis, not NaN)
    const tinySpread = new Float64Array([-800, -800 + 1e-12, -800 + 2e-12]);
    const rTiny = computeRegionDensitometry(tinySpread, [0, 1, 2], 1.0, {
      hyperHu: -900,
      normUpperHu: -500,
      nonAeratedHu: -100,
    });
    assert.ok(Number.isFinite(rTiny.skewness));
    assert.ok(Number.isFinite(rTiny.kurtosis));

    // 3. Large ROI labels (255, 256, 65535) must not clamp to 255 in maps.lungMask
    const ct = new Int16Array(8 * 8 * 8).fill(-1000);
    const mask = new Int32Array(8 * 8 * 8).fill(0);
    ct[10] = -800; mask[10] = 255;
    ct[11] = -700; mask[11] = 256;
    ct[12] = -600; mask[12] = 65535;
    const resLbl = analyzeLungCtVolume(
      { data: ct, dims: [8, 8, 8], spacingMm: [1, 1, 1], mask },
      { aerationPreset: "clinical_gattinoni" }
    );
    assert.equal(resLbl.maps.lungMask[10], 255);
    assert.equal(resLbl.maps.lungMask[11], 256);
    assert.equal(resLbl.maps.lungMask[12], 65535);

    // 4. Dropped secondary component (>= 5% of largest, < 0.35 ratio) emits an explicit warning
    const dims = [20, 16, 12];
    const body = new Int16Array(20 * 16 * 12).fill(-1000);
    const ix = (x, y, z) => x + 20 * (y + 16 * z);
    for (let z = 0; z < 12; z++) {
      for (let y = 2; y < 14; y++) {
        for (let x = 2; x < 18; x++) body[ix(x, y, z)] = 50;
      }
    }
    // Large right lung: 6*8*6 = 288 voxels
    for (let z = 3; z < 9; z++) {
      for (let y = 4; y < 12; y++) {
        for (let x = 4; x < 10; x++) body[ix(x, y, z)] = -750;
      }
    }
    // Smaller collapsed left lung: 3*4*4 = 48 voxels (16.7% of largest -> >= 5%, < 35%)
    for (let z = 4; z < 8; z++) {
      for (let y = 6; y < 10; y++) {
        for (let x = 13; x < 16; x++) body[ix(x, y, z)] = -700;
      }
    }
    const resDrop = analyzeLungCtVolume(
      { data: body, dims, spacingMm: [1, 1, 1] },
      { aerationPreset: "clinical_gattinoni", minSecondComponentRatio: 0.35 }
    );
    assert.ok(resDrop.warnings.some((w) => /excluded a second component/.test(w)));
  });

  it("excludes room air inside 0-HU or NaN resampled/circular border padding instead of counting it as lung", () => {
    // 24x24x10 axial phantom:
    // outer border ring (x<3 || x>=21 || y<3 || y>=21) = 0 HU (or NaN) padding
    // inside ring (3..20) = -1000 HU room air
    // patient torso (6..17) = +50 HU soft tissue
    // enclosed lung (8..15, z=2..7) = -750 HU (8*8*6 = 384 voxels)
    const dims = [24, 24, 10];
    const [nx, ny, nz] = dims;
    const ix = (x, y, z) => x + nx * (y + ny * z);
    const buildPadded = (padValue) => {
      const vol = new Float32Array(nx * ny * nz).fill(-1000);
      for (let z = 0; z < nz; z++) {
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            if (x < 3 || x >= 21 || y < 3 || y >= 21) {
              vol[ix(x, y, z)] = padValue;
            } else if (x >= 6 && x <= 17 && y >= 6 && y <= 17) {
              vol[ix(x, y, z)] = 50;
            }
          }
        }
      }
      for (let z = 2; z <= 7; z++) {
        for (let y = 8; y <= 15; y++) {
          for (let x = 8; x <= 15; x++) {
            vol[ix(x, y, z)] = -750;
          }
        }
      }
      return vol;
    };

    const baselineAir = buildPadded(-1000);
    const zeroPad = buildPadded(0);
    const nanPad = buildPadded(Number.NaN);

    const resBase = analyzeLungCtVolume({ data: baselineAir, dims, spacingMm: [1, 1, 1] });
    const resZero = analyzeLungCtVolume({ data: zeroPad, dims, spacingMm: [1, 1, 1] });
    const resNan = analyzeLungCtVolume({ data: nanPad, dims, spacingMm: [1, 1, 1] });

    for (const r of [resBase, resZero, resNan]) {
      assert.equal(r.roiSummary[0].voxelCount, 384, "must segment only enclosed lung, not room air");
      assert.ok(Math.abs(r.roiSummary[0].meanHu - -750) < 1e-6);
      assert.equal(r.roiSummary[0].laa950Pct, 0);
    }
    assert.ok(resZero.diagnostics.exteriorFillVoxels > 0);
    assert.ok(resNan.diagnostics.exteriorFillVoxels > 0);
  });

  it("preserves lungs touching 0/NaN fill (lungs-only, clipped [-1000, 0], round FOV) and rejects tiny speckle masks", () => {
    const dims = [24, 24, 10];
    const [nx, ny, nz] = dims;
    const ix = (x, y, z) => x + nx * (y + ny * z);

    // 1. Lungs-only CT with 0 HU or NaN everywhere outside the lungs (384 lung voxels at -750 HU)
    for (const outside of [0, Number.NaN]) {
      const vol = new Float32Array(nx * ny * nz).fill(outside);
      for (let z = 2; z <= 7; z++) {
        for (let y = 8; y <= 15; y++) {
          for (let x = 8; x <= 15; x++) vol[ix(x, y, z)] = -750;
        }
      }
      const res = analyzeLungCtVolume({ data: vol, dims, spacingMm: [1, 1, 1] });
      assert.equal(res.roiSummary[0].voxelCount, 384, `lungs-only (${outside}) must keep full lung`);
      assert.ok(Math.abs(res.roiSummary[0].meanHu - -750) < 1e-6);
    }

    // 2. Chest CT clipped to [-1000, 0] where soft-tissue torso (0 HU) touches border and lung directly
    const clipped = new Float32Array(nx * ny * nz).fill(-1000);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          // Soft tissue reaching bottom border (y >= 6, x in 6..17) clipped to 0 HU
          if (x >= 6 && x <= 17 && y >= 6) clipped[ix(x, y, z)] = 0;
        }
      }
    }
    for (let z = 2; z <= 7; z++) {
      for (let y = 8; y <= 15; y++) {
        for (let x = 8; x <= 15; x++) clipped[ix(x, y, z)] = -760;
      }
    }
    const resClipped = analyzeLungCtVolume({ data: clipped, dims, spacingMm: [1, 1, 1] });
    assert.equal(resClipped.roiSummary[0].voxelCount, 384);
    assert.ok(Math.abs(resClipped.roiSummary[0].meanHu - -760) < 1e-6);

    // 3. Degenerate speckle-only volume (only 4 enclosed air voxels) must be refused instead of reporting 0.004 mL
    const speckle = new Float32Array(nx * ny * nz).fill(50);
    speckle[ix(12, 12, 5)] = -700;
    speckle[ix(13, 12, 5)] = -700;
    speckle[ix(12, 13, 5)] = -700;
    speckle[ix(13, 13, 5)] = -700;
    assert.throws(
      () => analyzeLungCtVolume({ data: speckle, dims, spacingMm: [1, 1, 1] }),
      /too small to represent a lung volume/
    );
  });

  it("keeps severe emphysema (~55% <= -950 HU) touching 0 fill even beside an enclosed airway, drops room air, and warns on dropped table-like fill components", () => {
    const dims = [28, 28, 12];
    const [nx, ny, nz] = dims;
    const ix = (x, y, z) => x + nx * (y + ny * z);

    // Helper: fill a 3D box with severe-emphysema HU distribution (55% -970 HU, 35% -880 HU, 10% -650 HU)
    const fillEmphysema = (vol, x0, x1, y0, y1, z0, z1) => {
      let k = 0;
      for (let z = z0; z <= z1; z++) {
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const m = k++ % 20;
            vol[ix(x, y, z)] = m < 11 ? -970 : m < 18 ? -880 : -650;
          }
        }
      }
      return k;
    };

    // 1. Severe emphysema lung (55% <= -950 HU, 10% > -700 HU) touching 0-HU outside (lungs-only) -> kept with exact volume
    const emphOnly = new Float32Array(nx * ny * nz).fill(0);
    const lungVox = fillEmphysema(emphOnly, 8, 19, 8, 19, 2, 9); // 12*12*8 = 1152 voxels
    const resEmphOnly = analyzeLungCtVolume({ data: emphOnly, dims, spacingMm: [1, 1, 1] });
    assert.equal(resEmphOnly.roiSummary[0].voxelCount, lungVox);
    assert.ok(resEmphOnly.roiSummary[0].laa950Pct >= 50, "must preserve high-LAA950 emphysema");

    // 2. Severe emphysema lung touching 0 fill PLUS a smaller strictly enclosed airway (80 voxels inside +50 HU wall)
    //    -> smaller enclosed airway must NOT cause the larger fill-touching emphysema lung to be dropped!
    const emphPlusAirway = new Float32Array(nx * ny * nz).fill(0);
    fillEmphysema(emphPlusAirway, 12, 23, 8, 19, 2, 9); // 1152 voxels touching 0 fill
    for (let z = 3; z <= 8; z++) {
      for (let y = 10; y <= 17; y++) {
        for (let x = 2; x <= 9; x++) emphPlusAirway[ix(x, y, z)] = 50; // enclosing soft-tissue wall
      }
    }
    for (let z = 4; z <= 7; z++) {
      for (let y = 12; y <= 15; y++) {
        for (let x = 4; x <= 7; x++) emphPlusAirway[ix(x, y, z)] = -980; // 4*4*4 = 64 enclosed airway voxels
      }
    }
    const resEmphAirway = analyzeLungCtVolume({ data: emphPlusAirway, dims, spacingMm: [1, 1, 1] });
    assert.equal(resEmphAirway.roiSummary[0].voxelCount, lungVox, "emphysema lung must not be dropped by smaller enclosed airway");

    // 3. Pure room air (>= 75% <= -950 HU, < 7% > -700 HU) trapped behind 0-HU border padding is still dropped silently
    const paddedRoomAir = new Float32Array(nx * ny * nz).fill(-1000);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          if (x < 3 || x >= 25 || y < 3 || y >= 25) paddedRoomAir[ix(x, y, z)] = 0;
          else if (x >= 7 && x <= 20 && y >= 7 && y <= 20) paddedRoomAir[ix(x, y, z)] = 50;
        }
      }
    }
    const enclLungVox = fillEmphysema(paddedRoomAir, 9, 18, 9, 18, 2, 9); // 10*10*8 = 800 enclosed lung voxels
    const resPaddedAir = analyzeLungCtVolume({ data: paddedRoomAir, dims, spacingMm: [1, 1, 1] });
    assert.equal(resPaddedAir.roiSummary[0].voxelCount, enclLungVox);
    assert.equal(
      resPaddedAir.warnings.some((w) => /border-fill-adjacent air component/i.test(w)),
      false,
      "clear room air dropped by rule 1 must not emit a table-drop warning"
    );

    // 4. Large non-room-air table-like fill-touching component (80% -920 HU, 20% -650 HU -> fails rule 1,
    //    hits rule 2 because a larger enclosed lung exists) is dropped WITH an explicit volume + overlay warning (rule 3)
    const withTable = new Float32Array(nx * ny * nz).fill(0);
    // Larger enclosed lung (1000 voxels at -750 HU inside +50 HU chest wall)
    for (let z = 1; z <= 10; z++) {
      for (let y = 2; y <= 15; y++) {
        for (let x = 2; x <= 15; x++) withTable[ix(x, y, z)] = 50;
      }
    }
    for (let z = 2; z <= 9; z++) {
      for (let y = 4; y <= 13; y++) {
        for (let x = 4; x <= 13; x++) withTable[ix(x, y, z)] = -750; // 10*10*8 = 800 voxels enclosed
      }
    }
    // Smaller fill-touching table cavity (500 voxels: >= 35% of 800, 80% -920 HU, 20% -650 HU)
    let tk = 0;
    for (let z = 2; z <= 9; z++) {
      for (let y = 17; y <= 24; y++) {
        for (let x = 17; x <= 24; x++) {
          withTable[ix(x, y, z)] = tk++ % 5 === 0 ? -650 : -920; // 8*8*8 = 512 voxels touching 0 fill
        }
      }
    }
    const resTable = analyzeLungCtVolume({ data: withTable, dims, spacingMm: [1, 1, 1] });
    assert.equal(resTable.roiSummary[0].voxelCount, 800, "enclosed lung must be retained and table cavity excluded");
    assert.ok(
      resTable.warnings.some((w) => /border-fill-adjacent air component.*0\.51 mL.*512 voxels.*overlay/i.test(w)),
      `expected rule 3 warning naming volume and overlay, got: ${JSON.stringify(resTable.warnings)}`
    );
  });

  it("propagates fill adjacency through multi-voxel -2048 HU scanner borders without losing emphysema touching the ring", () => {
    const nx = 36;
    const ny = 36;
    const nz = 12;
    const dims = [nx, ny, nz];
    const ix = (x, y, z) => x + nx * (y + ny * z);

    // Build a chest CT with a 3-voxel-thick -2048 HU circular scanner border outside -1000 HU room air.
    const buildChest = (addZeroPad) => {
      const vol = new Float32Array(nx * ny * nz).fill(-1000);
      for (let z = 0; z < nz; z++) {
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const r = Math.hypot(x - 17.5, y - 17.5);
            if (r < 5.5 && z >= 2 && z <= 9) vol[ix(x, y, z)] = -750;
            else if (r <= 10.5 && z >= 1 && z <= 10) vol[ix(x, y, z)] = 40;
            else if (r > 13.5) vol[ix(x, y, z)] = -2048; // multi-voxel below-cutoff scanner ring
            if (addZeroPad && (x < 2 || x >= nx - 2 || y < 2 || y >= ny - 2)) vol[ix(x, y, z)] = 0;
          }
        }
      }
      return vol;
    };

    const unpadded = analyzeLungCtVolume({ data: buildChest(false), dims, spacingMm: [1, 1, 1] });
    const padded = analyzeLungCtVolume({ data: buildChest(true), dims, spacingMm: [1, 1, 1] });
    assert.equal(padded.roiSummary[0].voxelCount, unpadded.roiSummary[0].voxelCount);
    assert.equal(padded.roiSummary[0].laa950Pct, unpadded.roiSummary[0].laa950Pct);
    assert.equal(padded.roiSummary[0].laa950Pct, 0);

    // Severe emphysema (~55% <= -950 HU, ~12% > -700 HU) directly touching a multi-voxel -2048 HU ring
    // behind 0 HU padding must still be preserved by the 3D rule with exact volume and LAA-950.
    const emphTouchingRing = new Float32Array(nx * ny * nz).fill(0);
    let expectedVox = 0;
    let expectedLaa = 0;
    let k = 0;
    for (let z = 2; z <= 9; z++) {
      for (let y = 2; y <= ny - 3; y++) {
        for (let x = 2; x <= nx - 3; x++) {
          const r = Math.hypot(x - 17.5, y - 17.5);
          if (r > 12.5) {
            emphTouchingRing[ix(x, y, z)] = -2048;
          } else if (x >= 8 && x <= 23 && y >= 8 && y <= 23) {
            const m = k++ % 20;
            const hu = m < 11 ? -965 : m < 17 ? -860 : -650;
            emphTouchingRing[ix(x, y, z)] = hu;
            expectedVox++;
            if (hu <= -950) expectedLaa++;
          } else {
            emphTouchingRing[ix(x, y, z)] = 40;
          }
        }
      }
    }
    const resEmph = analyzeLungCtVolume({ data: emphTouchingRing, dims, spacingMm: [1, 1, 1] });
    assert.equal(resEmph.roiSummary[0].voxelCount, expectedVox);
    assert.ok(Math.abs(resEmph.roiSummary[0].laa950Pct - (100 * expectedLaa) / expectedVox) < 0.01);
  });
});
