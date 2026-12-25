import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  analyzeFieldMap,
  buildMetricsCsv,
  computeB0DualEcho,
  computeB1Afi,
  computeB1BlochSiegert,
  computeB1Dam,
  convertPhaseToRadians,
  fft1d,
  fft3d,
  unwrapLaplacian3D,
  unwrapLaplacianCongruent3D,
  unwrapSunwrap,
  voxelSpacingFromAffine,
  wrapPhaseDiff,
} from "../src/index.js";

const ISO_AFFINE = [
  [2, 0, 0, 0],
  [0, 2, 0, 0],
  [0, 0, 2, 0],
  [0, 0, 0, 1],
];

test("offline CC BY 4.0 / CC0 oracle fixture matches qMRLab and SciPy to machine precision", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/b1-b0-oracle-reference.json", import.meta.url), "utf8")
  );

  // 1. AFI subblock (raw vs qMRLab, 6mm smoothed vs SciPy)
  const afi = fixture.afi_subblock;
  const afiRes = computeB1Afi(
    Float64Array.from(afi.s1),
    Float64Array.from(afi.s2),
    Uint8Array.from(afi.mask),
    afi.dims,
    afi.spacingMm,
    { nominalFlipDeg: 60, tr1Ms: 20, tr2Ms: 100, smoothingFwhmMm: 6 }
  );
  let maxAfiRaw = 0;
  let maxAfiSm = 0;
  for (let i = 0; i < afi.qmr_b1_raw.length; i += 1) {
    if (afi.qmr_b1_raw[i] !== null) {
      maxAfiRaw = Math.max(maxAfiRaw, Math.abs(afiRes.b1Raw[i] - afi.qmr_b1_raw[i]));
    }
    if (afi.scipy_b1_smooth_6mm[i] !== null) {
      maxAfiSm = Math.max(maxAfiSm, Math.abs(afiRes.b1Relative[i] - afi.scipy_b1_smooth_6mm[i]));
    }
  }
  assert.ok(maxAfiRaw <= 1e-13, `AFI raw err ${maxAfiRaw}`);
  assert.ok(maxAfiSm <= 1e-12, `AFI smooth err ${maxAfiSm}`);

  // 2. DAM subblock (raw vs qMRLab)
  const dam = fixture.dam_subblock;
  const damRes = computeB1Dam(
    Float64Array.from(dam.s1),
    Float64Array.from(dam.s2),
    Uint8Array.from(dam.mask),
    dam.dims,
    dam.spacingMm,
    { nominalFlipDeg: 60, smoothingFwhmMm: 0 }
  );
  let maxDamRaw = 0;
  for (let i = 0; i < dam.qmr_b1_raw.length; i += 1) {
    if (dam.qmr_b1_raw[i] !== null) {
      maxDamRaw = Math.max(maxDamRaw, Math.abs(damRes.b1Raw[i] - dam.qmr_b1_raw[i]));
    }
  }
  assert.ok(maxDamRaw <= 1e-13, `DAM raw err ${maxDamRaw}`);

  // 3. NARPS B0 3D Laplacian subblock
  const b0 = fixture.b0_subblock;
  const uw = unwrapLaplacian3D(Float64Array.from(b0.phaseRad), Uint8Array.from(b0.mask), b0.dims);
  const radToHz = 1 / (2 * Math.PI * b0.deltaTeMs * 1e-3);
  let maxB0Err = 0;
  for (let i = 0; i < b0.lap_hz.length; i += 1) {
    if (b0.mask[i]) {
      maxB0Err = Math.max(maxB0Err, Math.abs(uw[i] * radToHz - b0.lap_hz[i]));
    }
  }
  assert.ok(maxB0Err <= 1e-10, `B0 Laplacian subblock err ${maxB0Err}`);

  // 4. Frozen full-dataset summary consistency
  assert.equal(fixture.full_dataset_summaries.afi.validVoxels, 135408);
  assert.equal(fixture.full_dataset_summaries.dam.validVoxels, 253214);
  assert.equal(fixture.full_dataset_summaries.b0_narps_congruent.maskedVoxels, 153098);
});

test("1D and 3D FFT/IFFT round-trip accurately on arbitrary non-power-of-two lengths", () => {
  for (const n of [7, 12, 16, 20, 44]) {
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      re[i] = Math.sin(0.37 * i + 0.2);
      im[i] = Math.cos(0.51 * i - 0.4);
    }
    const re0 = Float64Array.from(re);
    const im0 = Float64Array.from(im);
    fft1d(re, im, false);
    fft1d(re, im, true);
    let maxErr = 0;
    for (let i = 0; i < n; i += 1) {
      maxErr = Math.max(maxErr, Math.abs(re[i] - re0[i]), Math.abs(im[i] - im0[i]));
    }
    assert.ok(maxErr < 1e-13, `1D FFT round-trip error at n=${n}: ${maxErr}`);
  }

  const [nx, ny, nz] = [12, 20, 11];
  const total = nx * ny * nz;
  const re = new Float64Array(total);
  const im = new Float64Array(total);
  for (let i = 0; i < total; i += 1) {
    re[i] = Math.sin(0.13 * i);
    im[i] = Math.cos(0.07 * i);
  }
  const re0 = Float64Array.from(re);
  const im0 = Float64Array.from(im);
  fft3d(re, im, nx, ny, nz, false);
  fft3d(re, im, nx, ny, nz, true);
  let maxErr = 0;
  for (let i = 0; i < total; i += 1) {
    maxErr = Math.max(maxErr, Math.abs(re[i] - re0[i]), Math.abs(im[i] - im0[i]));
  }
  assert.ok(maxErr < 1e-13, `3D FFT round-trip error: ${maxErr}`);
});

test("AFI and DAM validate physical domains, support 4D vs paired 3D inputs, and reject negative magnitudes", () => {
  const dims = [4, 4, 2];
  const n = 32;
  const s1 = new Float64Array(n).fill(1000);
  const s2 = new Float64Array(n);
  // True AFI B1 = 1.0 at alpha=60deg, n=5 -> cos(60)=0.5 -> (5r-1)/(5-r)=0.5 -> 5.5r = 3.5 -> r = 7/11
  s2.fill((1000 * 7) / 11);
  // Make voxel 0 out of domain (r > 1)
  s2[0] = 1200;

  const mask = new Uint8Array(n).fill(1);
  const resPair = analyzeFieldMap({
    primaryFrames: [s1],
    secondaryFrames: [s2],
    labelMask: mask,
    dims,
    affine: ISO_AFFINE,
    options: { mode: "b1_afi", nominalFlipDeg: 60, tr1Ms: 20, tr2Ms: 100, smoothingFwhmMm: 0 },
  });
  const res4d = analyzeFieldMap({
    primaryFrames: [s1, s2],
    labelMask: mask,
    dims,
    affine: ISO_AFFINE,
    options: { mode: "b1_afi", nominalFlipDeg: 60, tr1Ms: 20, tr2Ms: 100, smoothingFwhmMm: 0 },
  });
  assert.equal(resPair.summary.validVoxels, 31);
  assert.equal(resPair.summary.outOfDomainVoxels, 1);
  assert.equal(resPair.maps.validityMask[0], 2);
  assert.equal(resPair.maps.usableMask[0], 0);
  assert.ok(Math.abs(resPair.summary.primaryMedian - 1.0) < 1e-13);
  assert.ok(Math.abs(res4d.summary.primaryMedian - 1.0) < 1e-13);

  // Reject simultaneous 4D primary + secondary
  assert.throws(
    () =>
      analyzeFieldMap({
        primaryFrames: [s1, s2],
        secondaryFrames: [s2],
        dims,
        affine: ISO_AFFINE,
        options: { mode: "b1_afi" },
      }),
    /not both/i
  );

  // Reject negative magnitude in DAM
  const neg = Float64Array.from(s1);
  neg[5] = -10;
  assert.throws(
    () => computeB1Dam(neg, s2, mask, dims, [2, 2, 2], { nominalFlipDeg: 60, smoothingFwhmMm: 0 }),
    /negative intensities/i
  );

  // DAM out-of-domain |S2/(2*S1)| > 1 rejected (never MATLAB complex abs(acos))
  const dam1 = new Float64Array(n).fill(100);
  const dam2 = new Float64Array(n).fill(100); // q = 0.5 -> acos(0.5) = 60deg -> B1 = 1.0
  dam2[1] = 250; // q = 1.25 > 1
  const damRes = computeB1Dam(dam1, dam2, mask, dims, [2, 2, 2], { nominalFlipDeg: 60, smoothingFwhmMm: 0 });
  assert.equal(damRes.validCount, 31);
  assert.equal(damRes.outOfDomainCount, 1);
  assert.ok(Number.isNaN(damRes.b1Raw[1]));
  assert.ok(Math.abs(damRes.b1Raw[2] - 1.0) < 1e-14);
});

test("Bloch-Siegert enforces explicit pair/difference mode, polarity, K_BS, and disallows raw Laplacian", () => {
  const dims = [8, 8, 4];
  const n = 256;
  const kBs = 0.007401;
  const pPlus = new Float64Array(n);
  const pMinus = new Float64Array(n);
  const mask = new Uint8Array(n).fill(1);
  const b1True = 10.0; // dphi = 2 * 0.007401 * 100 = 1.4802 rad
  for (let i = 0; i < n; i += 1) {
    pPlus[i] = 0.25 + kBs * b1True * b1True;
    pMinus[i] = 0.25 - kBs * b1True * b1True;
  }

  // Pair mode positive polarity
  const resPos = computeB1BlochSiegert(pPlus, pMinus, null, mask, dims, [2, 2, 2], {
    bsPhaseInput: "pair",
    bsPolarity: "positive",
    bsConstantRadPerUt2: kBs,
    nominalB1Ut: 0,
    unwrapMethod: "none",
    smoothingFwhmMm: 0,
  });
  assert.equal(resPos.b1Relative, null);
  assert.ok(Math.abs(resPos.b1PeakUt[10] - b1True) < 1e-13);

  // Swapped order with positive polarity marks voxels out-of-domain rather than taking abs()
  const resWrongPol = computeB1BlochSiegert(pMinus, pPlus, null, mask, dims, [2, 2, 2], {
    bsPhaseInput: "pair",
    bsPolarity: "positive",
    bsConstantRadPerUt2: kBs,
    unwrapMethod: "none",
    smoothingFwhmMm: 0,
  });
  assert.equal(resWrongPol.validCount, 0);
  assert.equal(resWrongPol.outOfDomainCount, n);

  // Swapped order with explicit negative polarity recovers exact B1+
  const resNegPol = computeB1BlochSiegert(pMinus, pPlus, null, mask, dims, [2, 2, 2], {
    bsPhaseInput: "pair",
    bsPolarity: "negative",
    bsConstantRadPerUt2: kBs,
    nominalB1Ut: 10.0,
    unwrapMethod: "none",
    smoothingFwhmMm: 0,
  });
  assert.ok(Math.abs(resNegPol.b1PeakUt[10] - b1True) < 1e-13);
  assert.ok(Math.abs(resNegPol.b1Relative[10] - 1.0) < 1e-13);

  // Raw laplacian must be rejected for Bloch-Siegert
  assert.throws(
    () =>
      computeB1BlochSiegert(pPlus, pMinus, null, mask, dims, [2, 2, 2], {
        bsPhaseInput: "pair",
        unwrapMethod: "laplacian",
      }),
    /Raw Laplacian.*invalid for Bloch-Siegert/i
  );

  // Pair mode without secondary must throw
  assert.throws(
    () =>
      computeB1BlochSiegert(pPlus, null, null, mask, dims, [2, 2, 2], {
        bsPhaseInput: "pair",
      }),
    /requires both/i
  );
});

test("phase unit conversion, deterministic pi ties, 3D congruent/sunwrap unwrapping, and zero-magnitude safety", () => {
  // Deterministic exact pi tie handling
  assert.equal(wrapPhaseDiff(Math.PI, 0), Math.PI);
  assert.equal(wrapPhaseDiff(-Math.PI, 0), Math.PI);

  // Phase unit auto-detection & ambiguous range rejection
  const rad = convertPhaseToRadians(Float64Array.from([-3.1, 0, 3.1]), "auto");
  assert.equal(rad.resolvedPhaseUnits, "radians");
  const signed = convertPhaseToRadians(Float64Array.from([-4096, 0, 4094]), "auto");
  assert.equal(signed.resolvedPhaseUnits, "siemens_signed");
  assert.ok(Math.abs(signed.radians[0] + Math.PI) < 1e-15);
  const unsigned = convertPhaseToRadians(Float64Array.from([0, 2048, 4095]), "auto");
  assert.equal(unsigned.resolvedPhaseUnits, "siemens_unsigned");
  assert.ok(Math.abs(unsigned.radians[1]) < 1e-15);
  assert.throws(() => convertPhaseToRadians(Float64Array.from([-32768, 0, 32767]), "auto"), /Ambiguous phase range/i);

  // Explicit phaseUnits also validate data range so signed [-4096..4092] cannot be misread as Siemens unsigned
  assert.throws(
    () => convertPhaseToRadians(Float64Array.from([-4096, 0, 4092]), "siemens_unsigned"),
    /outside Siemens unsigned 12-bit/i
  );
  assert.throws(
    () => convertPhaseToRadians(Float64Array.from([-5000, 0, 5000]), "siemens_signed"),
    /outside Siemens signed 12-bit/i
  );
  assert.throws(
    () => convertPhaseToRadians(Float64Array.from([-4096, 0, 4092]), "radians"),
    /outside radians/i
  );
  // Siemens modes reject radian-range data (±2pi) and tell the user it looks like radians
  assert.throws(
    () => convertPhaseToRadians(Float64Array.from([-3.14, 0, 3.14]), "siemens_unsigned"),
    /looks like radians/i
  );
  assert.throws(
    () => convertPhaseToRadians(Float64Array.from([-3.14, 0, 3.14]), "siemens_signed"),
    /looks like radians/i
  );
  // Valid explicit choices still succeed
  assert.equal(convertPhaseToRadians(Float64Array.from([0, 2048, 4095]), "siemens_unsigned").resolvedPhaseUnits, "siemens_unsigned");
  assert.equal(convertPhaseToRadians(Float64Array.from([-4096, 0, 4092]), "siemens_signed").resolvedPhaseUnits, "siemens_signed");

  // 3D smooth localized B0 bump spanning > 2*pi + global +1.2 rad offset + zero-magnitude background
  const dims = [16, 16, 8];
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const truePhase = new Float64Array(n);
  const wrapped = new Float64Array(n);
  const mag = new Float64Array(n);
  const mask = new Uint8Array(n);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * z);
        const r2 = ((x - 7.5) / 5.5) ** 2 + ((y - 7.5) / 5.5) ** 2 + ((z - 3.5) / 3.0) ** 2;
        if (r2 <= 1.0) {
          // Smooth bell peaking at +5.2 rad (> pi) with +1.2 rad global offset -> spans [1.2, 6.4] rad
          const phi = 1.2 + 5.2 * Math.exp(-2.2 * r2);
          truePhase[idx] = phi;
          let w = phi % (2 * Math.PI);
          if (w > Math.PI) w -= 2 * Math.PI;
          else if (w <= -Math.PI) w += 2 * Math.PI;
          wrapped[idx] = w;
          mag[idx] = 1000 * (1.2 - 0.5 * r2);
          mask[idx] = 1;
        } else {
          mag[idx] = 0;
        }
      }
    }
  }

  const cong = unwrapLaplacianCongruent3D(wrapped, mask, dims);
  const su = unwrapSunwrap(wrapped, mag, dims, { mask });
  assert.ok(cong.wrappedCount > 0);
  // Both sunwrap and congruent Laplacian must match truePhase up to at most a constant 2*pi multiple
  const refIdx = 7 + nx * (7 + ny * 3);
  const suOffset = su[refIdx] - truePhase[refIdx];
  const cgOffset = cong.unwrapped[refIdx] - truePhase[refIdx];
  assert.ok(Math.abs(suOffset / (2 * Math.PI) - Math.round(suOffset / (2 * Math.PI))) < 1e-12);
  assert.ok(Math.abs(cgOffset / (2 * Math.PI) - Math.round(cgOffset / (2 * Math.PI))) < 1e-12);
  let maxSuDiff = 0;
  let maxCgDiff = 0;
  for (let i = 0; i < n; i += 1) {
    if (!mask[i]) {
      assert.ok(Number.isNaN(su[i]));
      continue;
    }
    maxSuDiff = Math.max(maxSuDiff, Math.abs(su[i] - truePhase[i] - suOffset));
    maxCgDiff = Math.max(maxCgDiff, Math.abs(cong.unwrapped[i] - truePhase[i] - cgOffset));
  }
  assert.ok(maxSuDiff < 1e-12, `3D sunwrap smooth bump error ${maxSuDiff}`);
  assert.ok(maxCgDiff < 1e-12, `3D congruent smooth bump error ${maxCgDiff}`);
});

test("review regressions: naive DFT, sunwrap zero-mag exclusion, branch-cut congruence, strict phase auto-detect, micro-spacing smooth, AFI S2=0", () => {
  // 1. Direct naive DFT check on prime length N=13 (not just round-trip)
  const N = 13;
  const xRe = Float64Array.from({ length: N }, (_, i) => Math.sin(0.7 * i) + 0.3 * i);
  const xIm = Float64Array.from({ length: N }, (_, i) => Math.cos(1.1 * i));
  const fftRe = Float64Array.from(xRe);
  const fftIm = Float64Array.from(xIm);
  fft1d(fftRe, fftIm, false);
  let maxDftErr = 0;
  for (let k = 0; k < N; k += 1) {
    let re = 0;
    let im = 0;
    for (let j = 0; j < N; j += 1) {
      const a = (-2 * Math.PI * k * j) / N;
      const c = Math.cos(a);
      const s = Math.sin(a);
      re += xRe[j] * c - xIm[j] * s;
      im += xRe[j] * s + xIm[j] * c;
    }
    maxDftErr = Math.max(maxDftErr, Math.hypot(fftRe[k] - re, fftIm[k] - im));
  }
  assert.ok(maxDftErr < 1e-11, `Naive DFT prime-13 error ${maxDftErr}`);

  // 2. sunwrap zero-magnitude voxel must be excluded (validity=2, usable=0, NaN), never 0 Hz usable
  const b0ZeroMag = computeB0DualEcho(
    Float64Array.from([0.4, 0.6]),
    null,
    Float64Array.from([1, 0]),
    null,
    Uint8Array.from([1, 1]),
    [2, 1, 1],
    [2, 2, 2],
    { deltaTeMs: 2.5, fieldStrengthT: 3, unwrapMethod: "sunwrap", smoothingFwhmMm: 0 }
  );
  assert.equal(b0ZeroMag.validCount, 1);
  assert.equal(b0ZeroMag.outOfDomainCount, 1);
  assert.equal(b0ZeroMag.usableMask[0], 1);
  assert.equal(b0ZeroMag.usableMask[1], 0);
  assert.equal(b0ZeroMag.validityMask[1], 2);
  assert.ok(Number.isNaN(b0ZeroMag.b0Hz[1]));

  // 3. Congruent Laplacian resolves [3.10, -3.10] branch-cut jump and preserves constant +pi
  const pairCong = unwrapLaplacianCongruent3D(Float64Array.from([3.1, -3.1]), Uint8Array.from([1, 1]), [2, 1, 1]);
  assert.ok(Math.abs(Math.abs(pairCong.unwrapped[1] - pairCong.unwrapped[0]) - (2 * Math.PI - 6.2)) < 1e-12);
  const piConst = unwrapLaplacianCongruent3D(Float64Array.from([Math.PI, Math.PI]), Uint8Array.from([1, 1]), [2, 1, 1]);
  assert.ok(Math.abs(piConst.unwrapped[0] - Math.PI) < 1e-12);

  // 4. Strict phase unit auto-detection rejects ambiguous ranges & checks pairs jointly
  for (const bad of [
    [0, 410],
    [-180, 180],
    [-3142, 3141],
    [-300, 300],
  ]) {
    assert.throws(() => convertPhaseToRadians(Float64Array.from(bad), "auto"), /Ambiguous phase range/i);
  }
  const pairRes = analyzeFieldMap({
    primaryFrames: [Float64Array.from([0, 0, 0, 0, 0, 0, 0, 0])],
    secondaryFrames: [Float64Array.from([-4096, 4094, 410, 410, 410, 410, 410, 410])],
    magnitudeFrames: [Float64Array.from([0, 0, 500, 500, 500, 500, 500, 500])],
    dims: [2, 2, 2],
    affine: ISO_AFFINE,
    options: { mode: "b0_dual_echo", deltaTeMs: 2.5, fieldStrengthT: 3, phaseUnits: "auto", unwrapMethod: "none", smoothingFwhmMm: 0 },
  });
  assert.equal(pairRes.resolvedPhaseUnits, "siemens_signed");

  // 5. Tiny 10 um spacing with 6 mm FWHM smoothing on 2x2x2 preserves constant value without zeroing
  const tinyAffine = [
    [0.01, 0, 0, 0],
    [0, 0.01, 0, 0],
    [0, 0, 0.01, 0],
    [0, 0, 0, 1],
  ];
  const tinyRes = analyzeFieldMap({
    primaryFrames: [new Float64Array(8).fill(0.5)],
    magnitudeFrames: [new Float64Array(8).fill(100)],
    dims: [2, 2, 2],
    affine: tinyAffine,
    options: { mode: "b0_dual_echo", deltaTeMs: 2.5, fieldStrengthT: 3, unwrapMethod: "none", smoothingFwhmMm: 6 },
  });
  assert.equal(tinyRes.roiRows[0].validVoxels, 8);
  assert.ok(Math.abs(tinyRes.roiRows[0].primary.median - 0.5 / (2 * Math.PI * 0.0025)) < 1e-9);

  // 6. AFI marks S2 = 0 out-of-domain (validity=2, usable=0)
  const afiZeroS2 = computeB1Afi(
    Float64Array.from([1000, 1000]),
    Float64Array.from([0, (1000 * 7) / 11]),
    Uint8Array.from([1, 1]),
    [2, 1, 1],
    [2, 2, 2],
    { nominalFlipDeg: 60, tr1Ms: 20, tr2Ms: 100, smoothingFwhmMm: 0 }
  );
  assert.equal(afiZeroS2.validCount, 1);
  assert.equal(afiZeroS2.usableMask[0], 0);
  assert.equal(afiZeroS2.validityMask[0], 2);
});

test("rejects sheared affines, preserves multi-label integer ROIs, and neutralizes CSV formula text", () => {
  assert.throws(
    () =>
      voxelSpacingFromAffine([
        [2, 0.5, 0, 0],
        [0, 2, 0, 0],
        [0, 0, 2, 0],
        [0, 0, 0, 1],
      ]),
    /Sheared NIfTI affine/i
  );

  // Multi-label ROI mask (labels 10 and 300 > 255)
  const dims = [4, 4, 2];
  const n = 32;
  const ph = new Float64Array(n).fill(-0.15);
  const mag = new Float64Array(n).fill(100);
  const labels = new Uint16Array(n);
  for (let i = 0; i < 16; i += 1) labels[i] = 10;
  for (let i = 16; i < 32; i += 1) labels[i] = 300;

  const res = analyzeFieldMap({
    primaryFrames: [ph],
    magnitudeFrames: [mag],
    labelMask: labels,
    dims,
    affine: ISO_AFFINE,
    options: { mode: "b0_dual_echo", deltaTeMs: 2.5, fieldStrengthT: 3.0, unwrapMethod: "none", smoothingFwhmMm: 0 },
  });
  assert.equal(res.roiRows.length, 3); // Whole Mask + ROI 10 + ROI 300
  assert.equal(res.roiRows[1].label, "ROI 10");
  assert.equal(res.roiRows[2].label, "ROI 300");

  // CSV formula neutralization on untrusted ROI text while preserving negative numeric columns
  const cloned = { ...res, roiRows: [{ ...res.roiRows[0], label: "=HYPERLINK(\"http://evil\")" }] };
  const csv = buildMetricsCsv(cloned);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.ok(csv.includes(",-9.549297,"));
  assert.ok(!csv.includes(",'-9.549297,"));
});
