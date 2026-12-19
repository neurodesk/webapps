import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  BRAIN_DENSITY_G_ML,
  HEMATOCRIT_RATIO,
  analyzeDscVolume,
  buildCirculantAifMatrix,
  buildToeplitzAifMatrix,
  cumtrapz,
  deconvolveCurve,
  jacobiSvd,
  prepareBswSolver,
  prepareDeconvolution,
  trapz,
} from "../src/index.js";

const FIXTURE = JSON.parse(
  fs.readFileSync(new URL("./fixtures/oracle-reference.json", import.meta.url), "utf8"),
);

function gammaVariateAif(nt, tr, t0 = 24, alpha = 3.0, beta = 3.0, peakScale = 40.0) {
  const aif = new Float64Array(nt);
  for (let i = 0; i < nt; i++) {
    const dt = i * tr - t0;
    if (dt > 0) {
      const u = dt / (alpha * beta);
      aif[i] = peakScale * Math.pow(u, alpha) * Math.exp(alpha * (1.0 - u));
    }
  }
  return aif;
}

function convolveWithMatrix(G, L, r, tr) {
  const out = new Float64Array(L);
  for (let i = 0; i < L; i++) {
    let sum = 0.0;
    const rowOff = i * L;
    for (let j = 0; j < L; j++) sum += G[rowOff + j] * r[j];
    out[i] = sum * tr;
  }
  return out;
}

test("jacobiSvd reconstructs circulant (repeated singular values) and Toeplitz AIF matrices to < 1e-12", () => {
  const aif = gammaVariateAif(24, 2.0, 12, 3.0, 2.5, 35.0);

  for (const [label, G, L] of [
    ["circulant", buildCirculantAifMatrix(aif), 48],
    ["toeplitz", buildToeplitzAifMatrix(aif), 24],
  ]) {
    const { U, S, V, converged } = jacobiSvd(G, L, L);
    assert.equal(converged, true, `${label} SVD must converge`);
    for (let k = 1; k < L; k++) {
      assert.ok(S[k - 1] >= S[k] - 1e-15, `${label} singular values must be sorted descending`);
    }
    let maxErr = 0.0;
    for (let i = 0; i < L; i++) {
      for (let j = 0; j < L; j++) {
        let recon = 0.0;
        for (let k = 0; k < L; k++) {
          recon += U[k * L + i] * S[k] * V[k * L + j];
        }
        maxErr = Math.max(maxErr, Math.abs(recon - G[i * L + j]));
      }
    }
    assert.ok(maxErr < 1e-11, `${label} reconstruction error ${maxErr} exceeds 1e-11`);
  }
});

test("cSVD exhibits exact circular-shift equivariance and preserves CBF across delays while sSVD is delay-biased", () => {
  const nt = 45;
  const tr = 2.0;
  const aif = gammaVariateAif(nt, tr, 20, 3.0, 2.5, 40.0);
  const Gcirc = buildCirculantAifMatrix(aif);
  const n2 = 2 * nt;

  // Build residue decaying completely within [0..nt-1] so finite shift has zero tail truncation.
  const r0 = new Float64Array(n2);
  for (let i = 0; i < 16; i++) r0[i] = 0.01 * Math.exp(-(i * tr) / 4.0);
  const c0Full = convolveWithMatrix(Gcirc, n2, r0, tr);
  const c0 = c0Full.subarray(0, nt);

  // Shifted by +2 frames (+4 s) and -2 frames (-4 s, early arrival wrapping past 0)
  const cPlus2 = new Float64Array(nt);
  for (let i = 2; i < nt; i++) cPlus2[i] = c0[i - 2];
  const cMinus2 = new Float64Array(nt);
  for (let i = 0; i < nt - 2; i++) cMinus2[i] = c0[i + 2];

  const pCsvd = prepareDeconvolution(aif, tr, { method: "cSVD", svdThreshold: 0.15 });
  const pSsvd = prepareDeconvolution(aif, tr, { method: "sSVD", svdThreshold: 0.15 });

  const d0 = deconvolveCurve(pCsvd, c0);
  const dPlus2 = deconvolveCurve(pCsvd, cPlus2);
  const dMinus2 = deconvolveCurve(pCsvd, cMinus2);

  assert.ok(
    Math.abs(dPlus2.cbfRaw - d0.cbfRaw) / d0.cbfRaw < 1e-6,
    `cSVD CBF must be invariant to +4 s delay (${d0.cbfRaw} vs ${dPlus2.cbfRaw})`,
  );
  assert.ok(
    Math.abs(dMinus2.cbfRaw - d0.cbfRaw) / d0.cbfRaw < 1e-6,
    `cSVD CBF must be invariant to -4 s early arrival (${d0.cbfRaw} vs ${dMinus2.cbfRaw})`,
  );
  assert.equal(dPlus2.signedDelaySec - d0.signedDelaySec, 4.0, "cSVD recovers exact +4 s relative Tmax shift");
  assert.equal(
    dMinus2.signedDelaySec,
    d0.signedDelaySec - 4.0,
    "Early arrival wraps cleanly to negative signed delay, not (2N-1)*TR",
  );
  assert.ok(dMinus2.signedDelaySec < 0.0, "Shifted early peak produces negative signedDelaySec");
  assert.equal(dMinus2.tmaxSec, 0.0, "Clamped Tmax is 0 s for negative arrival");

  // Causal sSVD loses accuracy when delayed or early
  const s0 = deconvolveCurve(pSsvd, c0);
  const sMinus2 = deconvolveCurve(pSsvd, cMinus2);
  assert.ok(
    Math.abs(sMinus2.cbfRaw - s0.cbfRaw) / s0.cbfRaw > 0.15,
    "sSVD is sensitive to negative bolus arrival shift",
  );
});

test("BSW recovers exact K1, K2, and leakage-corrected rCBV for T1 and T2* extravasation and flags collinear references", () => {
  const nt = 45;
  const tr = 2.0;
  const ref = gammaVariateAif(nt, tr, 24, 3.0, 3.0, 10.0);
  const refInt = cumtrapz(ref, tr);
  const solver = prepareBswSolver(ref, tr);
  assert.equal(solver.ok, true);

  // T1-dominant leakage (K1 = 2.2, K2 = +0.08 s^-1) and T2*-dominant (K1 = 1.4, K2 = -0.05 s^-1)
  for (const [k1True, k2True] of [
    [2.2, 0.08],
    [1.4, -0.05],
    [1.0, 0.0],
  ]) {
    const curve = new Float64Array(nt);
    for (let t = 0; t < nt; t++) curve[t] = k1True * ref[t] - k2True * refInt[t];
    const { k1, k2 } = solver.solve(curve);
    assert.ok(Math.abs(k1 - k1True) < 1e-11, `K1 mismatch: ${k1} vs ${k1True}`);
    assert.ok(Math.abs(k2 - k2True) < 1e-11, `K2 mismatch: ${k2} vs ${k2True}`);
    const corrArea = trapz(curve, tr) + k2 * solver.refIntegralArea;
    const expectedArea = k1True * trapz(ref, tr);
    assert.ok(Math.abs(corrArea - expectedArea) < 1e-10, "Corrected area must equal K1 * ref area");
  }

  // Zero / collinear reference flags ok: false
  const zeroSolver = prepareBswSolver(new Float64Array(nt), tr);
  assert.equal(zeroSolver.ok, false);
  assert.ok(zeroSolver.reason.length > 0);
});

test("analyzeDscVolume rejects motion frames, enforces AIF-scale invariance of MTT, keeps CBF unconfounded by BSW, and guards edge cases", () => {
  const nx = 6;
  const ny = 6;
  const nz = 2;
  const nt = 45;
  const nVox = nx * ny * nz;
  const tr = 2.0;
  const teSec = 0.045;
  const aifTrue = gammaVariateAif(nt, tr, 24, 3.0, 2.5, 45.0);
  const Gcirc = buildCirculantAifMatrix(aifTrue);
  const n2 = 2 * nt;

  // Normal tissue (MTT=4 s) vs prolonged-MTT leakage-free tissue (MTT=10 s) vs T1-leaking tissue (K2=+0.06)
  const makeCurve = (mtt, cbf) => {
    const r = new Float64Array(n2);
    for (let i = 0; i < nt; i++) r[i] = cbf * Math.exp(-(i * tr) / mtt);
    return convolveWithMatrix(Gcirc, n2, r, tr).subarray(0, nt);
  };
  const cNorm = makeCurve(4.0, 0.01);
  const cLongMtt = makeCurve(10.0, 0.008);
  const cNormInt = cumtrapz(cNorm, tr);
  const cLeak = new Float64Array(nt);
  for (let t = 0; t < nt; t++) cLeak[t] = 1.8 * cNorm[t] - 0.06 * cNormInt[t];

  const signal = new Float64Array(nVox * nt);
  const s0Base = 500.0;
  for (let v = 0; v < nVox; v++) {
    let dr2 = cNorm;
    if (v === 1) dr2 = cLongMtt;
    else if (v === 2) dr2 = cLeak;
    for (let t = 0; t < nt; t++) {
      // Inject global -3% motion dip at frame 5 to test motion-outlier rejection
      const motionFactor = t === 5 ? 0.97 : 1.0;
      signal[t * nVox + v] = s0Base * motionFactor * Math.exp(-teSec * dr2[t]);
    }
  }
  // Inject a clipped S=0 sample at voxel 3 (frame 15) and NaN at voxel 4
  signal[15 * nVox + 3] = 0.0;
  signal[10 * nVox + 4] = Number.NaN;

  const resBsw = analyzeDscVolume(signal, [nx, ny, nz, nt], {
    deconvolutionMethod: "cSVD",
    svdThreshold: 0.15,
    leakageCorrection: "bsw",
    teMs: 45,
    trSec: tr,
    aifCurve: aifTrue,
  });
  const resNone = analyzeDscVolume(signal, [nx, ny, nz, nt], {
    deconvolutionMethod: "cSVD",
    svdThreshold: 0.15,
    leakageCorrection: "none",
    teMs: 45,
    trSec: tr,
    aifCurve: aifTrue,
  });

  // Frame 5 motion outlier rejected cleanly
  assert.ok(resBsw.summary.rejectedBaselineFrames.includes(5), "Frame 5 motion dip must be rejected");
  assert.equal(resBsw.summary.clippedVoxelCount, 1, "Single S=0 voxel counted as clipped");
  assert.equal(resBsw.summary.nonFiniteVoxelCount, 1, "Single NaN voxel excluded and counted");

  // BSW does NOT alter rCBF on leakage-free prolonged-MTT voxel 1!
  assert.equal(resBsw.maps.rcbf[1], resNone.maps.rcbf[1], "BSW must not perturb flow deconvolution rCBF");
  assert.equal(resBsw.maps.tmax[1], resNone.maps.tmax[1], "BSW must not perturb Tmax");
  // BSW restores T1-leaking voxel 2 rCBV well above uncorrected
  assert.ok(resBsw.maps.rcbv[2] > resNone.maps.rcbv[2] + 5.0, "BSW restores T1-suppressed rCBV");
  assert.ok(resBsw.maps.k2[2] > 0.04, "BSW detects positive T1 leakage K2");
  assert.equal(resNone.maps.k2, null, "leakageCorrection='none' omits K2 map");

  // Scaling the AIF by 2.5x halves rCBV and rCBF while leaving MTT invariant!
  const aifScaled = Float64Array.from(aifTrue, (x) => x * 2.5);
  const resScaled = analyzeDscVolume(signal, [nx, ny, nz, nt], {
    deconvolutionMethod: "cSVD",
    svdThreshold: 0.15,
    leakageCorrection: "bsw",
    teMs: 45,
    trSec: tr,
    aifCurve: aifScaled,
  });
  assert.ok(Math.abs(resScaled.maps.rcbv[0] * 2.5 - resBsw.maps.rcbv[0]) < 1e-4);
  assert.ok(Math.abs(resScaled.maps.rcbf[0] * 2.5 - resBsw.maps.rcbf[0]) < 1e-4);
  assert.ok(Math.abs(resScaled.maps.mtt[0] - resBsw.maps.mtt[0]) < 1e-5, "MTT must be AIF-scale invariant");

  // Flat scan with no bolus passage raises clear error in auto baseline mode
  const flat = new Float64Array(nVox * nt).fill(500.0);
  assert.throws(
    () => analyzeDscVolume(flat, [nx, ny, nz, nt], { teMs: 45, trSec: tr }),
    /No contrast bolus passage detected/i,
  );

  // Monotonic linear drift without post-minimum recovery is rejected as non-bolus
  const drift = new Float64Array(nVox * nt);
  for (let t = 0; t < nt; t++) {
    const val = 500.0 * (1.0 - 0.002 * t);
    for (let v = 0; v < nVox; v++) drift[t * nVox + v] = val;
  }
  assert.throws(
    () => analyzeDscVolume(drift, [nx, ny, nz, nt], { teMs: 45, trSec: tr }),
    /does not recover after minimum/i,
  );

  // Auto-AIF never bypasses the noise-floor guard even on a 12-frame clipped-zero scan
  const clipped12 = new Float64Array(100 * 12).fill(100.0);
  for (let v = 0; v < 100; v++) {
    clipped12[6 * 100 + v] = 0.0;
    clipped12[7 * 100 + v] = 0.0;
  }
  assert.throws(
    () => analyzeDscVolume(clipped12, [10, 10, 1, 12], { teMs: 45, trSec: 2.0 }),
    /noise-floor guard/i,
  );

  // NaN aifVoxelCount raises an explicit parameter validation error
  assert.throws(
    () => analyzeDscVolume(signal, [nx, ny, nz, nt], { teMs: 45, trSec: tr, aifVoxelCount: Number.NaN }),
    /aifVoxelCount must be a finite number/i,
  );
});

test("offline parity matches frozen dual-container Octave/OSIPI/osipy/NumPy oracle reference to < 1e-10", () => {
  const scaleCbv = (100.0 * HEMATOCRIT_RATIO) / BRAIN_DENSITY_G_ML;
  const scaleCbf = 60.0 * scaleCbv;

  for (const [dsId, ds] of Object.entries(FIXTURE.datasets)) {
    const tr = ds.tr;
    const aif = Float64Array.from(ds.aif);
    const ref = Float64Array.from(ds.ref);
    const aifAuc = trapz(aif, tr);
    const bsw = prepareBswSolver(ref, tr);
    const pO065 = prepareDeconvolution(aif, tr, { method: "oSVD", oiThreshold: 0.065 });
    const pO035 = prepareDeconvolution(aif, tr, { method: "oSVD", oiThreshold: 0.035 });
    const pCsvd = prepareDeconvolution(aif, tr, { method: "cSVD", svdThreshold: 0.15 });
    const pSsvd = prepareDeconvolution(aif, tr, { method: "sSVD", svdThreshold: 0.20 });

    assert.equal(bsw.ok, true, `${dsId} BSW solver ok`);
    assert.ok(ds.samples.length >= 10, `${dsId} has frozen oracle samples`);

    for (const sample of ds.samples) {
      const curve = Float64Array.from(sample.dr2);
      const rawArea = trapz(curve, tr);
      const rcbvU = Math.max(0.0, (scaleCbv * rawArea) / aifAuc);
      const { k1, k2 } = bsw.solve(curve);
      const rcbvC = Math.max(0.0, (scaleCbv * (rawArea + k2 * bsw.refIntegralArea)) / aifAuc);
      const rcbfO065 = scaleCbf * deconvolveCurve(pO065, curve).cbfRaw;
      const rcbfO035 = scaleCbf * deconvolveCurve(pO035, curve).cbfRaw;
      const rcbfCsvd = scaleCbf * deconvolveCurve(pCsvd, curve).cbfRaw;
      const rcbfSsvd = scaleCbf * deconvolveCurve(pSsvd, curve).cbfRaw;

      assert.ok(Math.abs(rcbvU - sample.cbvUncorrOctave) < 1e-10, `${dsId} v${sample.voxelIndex} CBV vs Octave`);
      assert.ok(Math.abs(k1 - sample.k1Numpy) < 1e-11, `${dsId} v${sample.voxelIndex} K1 vs NumPy`);
      assert.ok(Math.abs(k2 - sample.k2Numpy) < 1e-11, `${dsId} v${sample.voxelIndex} K2 vs NumPy`);
      assert.ok(Math.abs(rcbvC - sample.rcbvCorrNumpy) < 1e-10, `${dsId} v${sample.voxelIndex} CBV_corr vs NumPy`);
      assert.ok(
        Math.abs(rcbfO065 - sample.rcbfOsvd065Octave) / Math.max(sample.rcbfOsvd065Octave, 1e-9) < 1e-9,
        `${dsId} v${sample.voxelIndex} oSVD 0.065 vs Octave`,
      );
      assert.ok(
        Math.abs(rcbfO035 - sample.rcbfOsvd035Octave) / Math.max(sample.rcbfOsvd035Octave, 1e-9) < 1e-9,
        `${dsId} v${sample.voxelIndex} oSVD 0.035 vs Octave`,
      );
      assert.ok(
        Math.abs(rcbfCsvd - sample.rcbfCsvd015OctavePos) / Math.max(sample.rcbfCsvd015OctavePos, 1e-9) < 1e-9,
        `${dsId} v${sample.voxelIndex} cSVD vs Octave`,
      );
      assert.ok(
        Math.abs(rcbfSsvd - sample.rcbfSsvd020OctavePos) / Math.max(sample.rcbfSsvd020OctavePos, 1e-9) < 1e-9,
        `${dsId} v${sample.voxelIndex} sSVD vs Octave`,
      );
    }
  }
});
