// Analytic scientific tests for CBCT-to-Ceph (Kumar, Ludlow & Mol 2007; Siddon 1985):
// - Perspective vs orthogonal magnification factor and projected landmark spacing
// - Half-right vs half-left marker isolation on the synthetic craniofacial skull phantom
// - PA frontal orientation labels and radiographic left/right spatial convention
// - Frankfort Horizontal Euler angle recovery under arbitrary 3D head tilt
// - Strict parameter rejection and report/CSV/PNG export integrity
import test from "node:test";
import assert from "node:assert/strict";
import { decode as decodePng } from "fast-png";
import {
  buildEulerRotation3,
  buildSkullCbctPhantomData,
  decodeNiftiVolume,
  generateSkullCbctPhantom,
  sha256Hex,
} from "@neurodesk/dental-core";
import { PHANTOM_FILENAME, PHANTOM_SHA256, SettingsError } from "../src/config.js";
import {
  buildCephMetricsCsv,
  buildCephReportJson,
  computeFrankfortAngles,
  getDemoFrankfortLandmarks,
  isVerifiedSkullPhantom,
  renderAnnotatedCephPngHeadless,
  synthesizeCephFromVolume,
} from "../src/core/cbctCeph.js";

function makeDiagonalInvAffine(affine) {
  const sx = affine[0];
  const sy = affine[5];
  const sz = affine[10];
  return [
    1 / sx, 0, 0, -affine[3] / sx,
    0, 1 / sy, 0, -affine[7] / sy,
    0, 0, 1 / sz, -affine[11] / sz,
    0, 0, 0, 1,
  ];
}

function buildTwoBeadAnalyticVolume(beadPointsRas) {
  const nx = 64;
  const ny = 64;
  const nz = 64;
  const sp = 2.0;
  const ox = -(nx / 2) * sp;
  const oy = -(ny / 2) * sp;
  const oz = -(nz / 2) * sp;
  const affine = [
    sp, 0, 0, ox,
    0, sp, 0, oy,
    0, 0, sp, oz,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz).fill(-1000);
  for (let k = 0; k < nz; k++) {
    const z = oz + k * sp;
    for (let j = 0; j < ny; j++) {
      const y = oy + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = ox + i * sp;
        for (const [bx, by, bz] of beadPointsRas) {
          if (Math.hypot(x - bx, y - by, z - bz) <= 3.5) {
            data[k * nx * ny + j * nx + i] = 2500;
          }
        }
      }
    }
  }
  return {
    data,
    dims: [nx, ny, nz],
    spacing: [sp, sp, sp],
    affine,
    invAffine: makeDiagonalInvAffine(affine),
    affineSource: "sform",
  };
}

function centroidOfTopPixels(rawIntegral, width, height, { rowMin = 0, rowMax = height - 1 } = {}) {
  let maxVal = 0;
  for (let r = rowMin; r <= rowMax; r++) {
    for (let c = 0; c < width; c++) {
      const v = rawIntegral[r * width + c];
      if (v > maxVal) maxVal = v;
    }
  }
  const thresh = maxVal * 0.65;
  let sumW = 0;
  let sumC = 0;
  let sumR = 0;
  for (let r = rowMin; r <= rowMax; r++) {
    for (let c = 0; c < width; c++) {
      const v = rawIntegral[r * width + c];
      if (v >= thresh) {
        sumW += v;
        sumC += c * v;
        sumR += r * v;
      }
    }
  }
  return sumW > 0 ? { col: sumC / sumW, row: sumR / sumW, peak: maxVal } : null;
}

function mat3MulVec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

let cachedSkullVolume = null;
async function getSkullPhantomVolume() {
  if (!cachedSkullVolume) {
    const generated = await generateSkullCbctPhantom();
    const digest = await sha256Hex(generated.bytes);
    const volume = await decodeNiftiVolume(generated.bytes);
    cachedSkullVolume = { volume, digest, filename: generated.filename };
  }
  return cachedSkullVolume;
}

test("perspective vs orthogonal magnification matches Kumar et al. (2007) both in metrics and projected bead distance", () => {
  // Two beads on the midsagittal plane (X = 0) separated by exactly 60 mm along Z (+30 and -30)
  const vol = buildTwoBeadAnalyticVolume([
    [0, 0, 30],
    [0, 0, -30],
  ]);

  const persp = synthesizeCephFromVolume(vol, {
    view: "lateral-right",
    geometry: "perspective",
    mode: "ray-sum",
    sourceToMidplaneMm: 1524,
    midplaneToDetectorMm: 152,
    detectorMmPerPx: 0.8,
  });
  const ortho = synthesizeCephFromVolume(vol, {
    view: "lateral-right",
    geometry: "orthogonal",
    mode: "ray-sum",
    detectorMmPerPx: 0.8,
  });

  const expectedMag = (1524 + 152) / 1524; // ~1.099738
  assert.ok(Math.abs(persp.magnificationFactor - expectedMag) < 1e-4);
  assert.equal(ortho.magnificationFactor, 1.0);
  assert.ok(Math.abs(persp.midplaneMmPerPx - persp.detectorMmPerPx / expectedMag) < 1e-4);
  assert.equal(ortho.midplaneMmPerPx, ortho.detectorMmPerPx);

  // Measure actual vertical detector distance between the two beads in both projections
  const halfP = Math.floor(persp.height / 2);
  const topP = centroidOfTopPixels(persp.rawIntegral, persp.width, persp.height, { rowMin: 0, rowMax: halfP - 1 });
  const botP = centroidOfTopPixels(persp.rawIntegral, persp.width, persp.height, { rowMin: halfP, rowMax: persp.height - 1 });
  const perspDetectorDistMm = (botP.row - topP.row) * persp.detectorMmPerPx;

  const halfO = Math.floor(ortho.height / 2);
  const topO = centroidOfTopPixels(ortho.rawIntegral, ortho.width, ortho.height, { rowMin: 0, rowMax: halfO - 1 });
  const botO = centroidOfTopPixels(ortho.rawIntegral, ortho.width, ortho.height, { rowMin: halfO, rowMax: ortho.height - 1 });
  const orthoDetectorDistMm = (botO.row - topO.row) * ortho.detectorMmPerPx;

  // Orthogonal should recover 60.0 mm directly on the detector; perspective should magnify to ~65.98 mm
  assert.ok(
    Math.abs(orthoDetectorDistMm - 60.0) < 1.5,
    `Expected orthogonal separation ~60 mm, got ${orthoDetectorDistMm.toFixed(2)} mm`,
  );
  assert.ok(
    Math.abs(perspDetectorDistMm - 60.0 * expectedMag) < 1.5,
    `Expected perspective separation ~${(60 * expectedMag).toFixed(2)} mm, got ${perspDetectorDistMm.toFixed(2)} mm`,
  );
  assert.ok(
    Math.abs(perspDetectorDistMm / orthoDetectorDistMm - expectedMag) < 0.03,
    `Expected measured magnification ratio ~${expectedMag.toFixed(4)}, got ${(perspDetectorDistMm / orthoDetectorDistMm).toFixed(4)}`,
  );
  assert.match(persp.scaleBar.label, /midsagittal plane/i);
  assert.ok(Math.abs(persp.scaleBar.bar50MmPx - 50 / persp.midplaneMmPerPx) < 0.05);
});

test("half-right vs half-left lateral slabs isolate the asymmetric right-ramus marker bead", async () => {
  const { volume, digest, filename } = await getSkullPhantomVolume();
  assert.equal(filename, PHANTOM_FILENAME);
  assert.equal(digest, PHANTOM_SHA256);
  assert.equal(isVerifiedSkullPhantom(filename, digest), true);

  // Use MIP so the 2200 HU bead on the RIGHT ramus [44, -6, -30] stands out cleanly above bone (~1300 HU)
  const halfRight = synthesizeCephFromVolume(volume, {
    view: "half-right",
    geometry: "orthogonal",
    mode: "mip",
    detectorMmPerPx: 1.0,
    slabOverlapMm: 4,
  });
  const halfLeft = synthesizeCephFromVolume(volume, {
    view: "half-left",
    geometry: "orthogonal",
    mode: "mip",
    detectorMmPerPx: 1.0,
    slabOverlapMm: 4,
  });

  // In MIP mode, mu = (hu - (-1000)) / 1000 -> bead at 2200 HU gives ~3.2, whereas max enamel/bone elsewhere is <= 2.85
  // More specifically, inspect the ramus region around Y = -6 mm, Z = -30 mm!
  const sampleBeadRegionMax = (synth) => {
    const halfW = (synth.width - 1) * 0.5;
    const halfH = (synth.height - 1) * 0.5;
    const cCenter = Math.round(halfW + (-6) / synth.midplaneMmPerPx);
    const rCenter = Math.round(halfH - (-30) / synth.midplaneMmPerPx);
    let maxVal = 0;
    for (let r = Math.max(0, rCenter - 6); r <= Math.min(synth.height - 1, rCenter + 6); r++) {
      for (let c = Math.max(0, cCenter - 6); c <= Math.min(synth.width - 1, cCenter + 6); c++) {
        const v = synth.rawIntegral[r * synth.width + c];
        if (v > maxVal) maxVal = v;
      }
    }
    return maxVal;
  };

  const rightPeak = sampleBeadRegionMax(halfRight);
  const leftPeak = sampleBeadRegionMax(halfLeft);
  assert.ok(
    rightPeak > 3.0,
    `Expected half-right slab to capture 2200 HU right-ramus bead (mu > 3.0), got ${rightPeak.toFixed(3)}`,
  );
  assert.ok(
    leftPeak < 2.4,
    `Expected half-left slab to exclude right-ramus bead (mu < 2.4), got ${leftPeak.toFixed(3)}`,
  );
  assert.equal(halfRight.slabRangeMm.side, "right");
  assert.equal(halfLeft.slabRangeMm.side, "left");
});

test("PA projection uses radiographic R-on-left orientation labels and projects patient-right bead onto viewer left", () => {
  // Single high-density bead on Patient Right (+X = +40 mm)
  const vol = buildTwoBeadAnalyticVolume([[40, 0, 0]]);
  const pa = synthesizeCephFromVolume(vol, {
    view: "pa",
    geometry: "orthogonal",
    mode: "ray-sum",
    detectorMmPerPx: 1.0,
  });

  assert.equal(pa.orientationLabels.left, "R (Patient Right)");
  assert.equal(pa.orientationLabels.right, "L (Patient Left)");
  assert.equal(pa.orientationLabels.top, "S");
  assert.equal(pa.orientationLabels.bottom, "I");

  const spot = centroidOfTopPixels(pa.rawIntegral, pa.width, pa.height);
  assert.ok(spot !== null);
  assert.ok(
    spot.col < pa.width * 0.4,
    `Expected patient-right (+X) bead on viewer left (col < ${pa.width * 0.4}), got col ${spot.col.toFixed(1)}`,
  );

  // Also verify lateral-right vs lateral-left labels
  const latR = synthesizeCephFromVolume(vol, { view: "lateral-right", detectorMmPerPx: 1.5 });
  const latL = synthesizeCephFromVolume(vol, { view: "lateral-left", detectorMmPerPx: 1.5 });
  assert.equal(latR.orientationLabels.left, "P");
  assert.equal(latR.orientationLabels.right, "A (Facing Right)");
  assert.equal(latL.orientationLabels.left, "A (Facing Left)");
  assert.equal(latL.orientationLabels.right, "P");
});

test("Frankfort Horizontal Euler recovery levels arbitrarily tilted skull landmarks back to horizontal", () => {
  const base = getDemoFrankfortLandmarks();
  // Demo phantom is already leveled at Z = +8 mm
  const levelAngles = computeFrankfortAngles(base);
  assert.equal(levelAngles.yawDeg, 0);
  assert.equal(levelAngles.pitchDeg, 0);
  assert.equal(levelAngles.rollDeg, 0);

  // Rotate landmarks by a known 3D tilt (yaw 12°, pitch -8°, roll 6°)
  const tilt = buildEulerRotation3(12, -8, 6);
  const tilted = {
    porionRight: mat3MulVec(tilt, base.porionRight),
    porionLeft: mat3MulVec(tilt, base.porionLeft),
    orbitaleRight: mat3MulVec(tilt, base.orbitaleRight),
    orbitaleLeft: mat3MulVec(tilt, base.orbitaleLeft),
  };

  const recovered = computeFrankfortAngles(tilted);
  const correction = buildEulerRotation3(recovered.yawDeg, recovered.pitchDeg, recovered.rollDeg);

  const pr = mat3MulVec(correction, tilted.porionRight);
  const pl = mat3MulVec(correction, tilted.porionLeft);
  const orR = mat3MulVec(correction, tilted.orbitaleRight);
  const orL = mat3MulVec(correction, tilted.orbitaleLeft);

  // After reorientation, inter-Porion aligns along +X (ΔY ≈ 0, ΔZ ≈ 0, ΔX > 0)
  assert.ok(pr[0] - pl[0] > 100);
  assert.ok(Math.abs(pr[1] - pl[1]) < 1e-2, `Residual inter-Porion ΔY = ${pr[1] - pl[1]}`);
  assert.ok(Math.abs(pr[2] - pl[2]) < 1e-2, `Residual inter-Porion ΔZ = ${pr[2] - pl[2]}`);

  // Porion midpoint and Orbitale midpoint share the same Z plane (ΔZ ≈ 0)
  const poMidZ = 0.5 * (pr[2] + pl[2]);
  const orMidZ = 0.5 * (orR[2] + orL[2]);
  assert.ok(Math.abs(orMidZ - poMidZ) < 1e-2, `Residual Frankfort ΔZ = ${orMidZ - poMidZ}`);
});

test("invalid parameters and invalid volumes are strictly rejected", () => {
  const built = buildSkullCbctPhantomData();
  const vol = {
    data: built.data,
    dims: built.dims,
    spacing: built.spacing,
    affine: built.affine,
    invAffine: makeDiagonalInvAffine(built.affine),
    affineSource: "sform",
  };

  assert.throws(() => synthesizeCephFromVolume(null, {}), /valid 3D NIfTI-1/i);
  assert.throws(() => synthesizeCephFromVolume(vol, { view: "waters" }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { geometry: "panoramic" }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { mode: "median" }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { yawDeg: 60 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { pitchDeg: -46 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { rollDeg: 45.5 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { detectorMmPerPx: 0.2 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { detectorMmPerPx: 2.5 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { gamma: 0.3 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { gamma: 2.5 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { slabOverlapMm: -5 }), SettingsError);
  assert.throws(() => synthesizeCephFromVolume(vol, { slabOverlapMm: 40 }), SettingsError);
});

test("JSON report, CSV metrics, raw PNG, and headless annotated PNG artifacts are valid and complete", async () => {
  const { volume, digest, filename } = await getSkullPhantomVolume();
  const synth = synthesizeCephFromVolume(volume, {
    view: "lateral-right",
    geometry: "perspective",
    mode: "ray-sum",
    detectorMmPerPx: 1.0,
  });

  const rawPng = decodePng(synth.pngBytes);
  assert.equal(rawPng.width, synth.width);
  assert.equal(rawPng.height, synth.height);

  const annotatedBytes = renderAnnotatedCephPngHeadless(synth);
  const annotatedPng = decodePng(annotatedBytes);
  assert.equal(annotatedPng.width, synth.width);
  assert.equal(annotatedPng.height, synth.height);
  assert.equal(annotatedPng.channels, 4);

  const report = buildCephReportJson(synth, {
    inputName: filename,
    inputSha256: digest,
    isVerifiedPhantom: true,
  });
  assert.equal(report.app, "cbct-ceph");
  assert.equal(report.calibration.plane, "patient midsagittal plane");
  assert.ok(report.results.magnificationFactor > 1.09);
  assert.equal(report.citations.length, 2);
  assert.match(report.citations[0].reference, /Kumar/);
  assert.match(report.citations[1].reference, /Siddon/);

  const csv = buildCephMetricsCsv(synth, { inputName: filename });
  assert.match(csv, /magnification_factor/);
  assert.match(csv, /midplane_mm_per_px/);
  assert.match(csv, /detector_mm_per_px/);
  assert.match(csv, /scale_bar_50mm_px/);
});
