import assert from "node:assert/strict";
import test from "node:test";
import { correctConcentrations, WATER_CONCENTRATION, WATER_RELAXATION } from "../src/tissue.js";
import { measurePlacementSensitivity, sampleVoxelFractions } from "../src/voxel.js";
import { DEFAULT_UNCERTAINTY_PRIORS, metaboliteRelaxationCv } from "../src/uncertainty-constants.js";
import {
  computeErrorBudget,
  errorBudgetCsv,
  errorBudgetSvg,
  estimateEccNoiseFactor,
  estimateWaterAmplitudeUncertainty,
  gasparovicLogDerivatives,
  manualFractionCovariance,
  summarizePairedJackknife,
} from "../src/error-budget.js";

/** Mulberry32 deterministic PRNG + Box-Muller Gaussian for reproducible Monte Carlo tests. */
function makeRng(seed) {
  let a = seed >>> 0;
  const uniform = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare = null;
  const normal = () => {
    if (spare != null) {
      const v = spare;
      spare = null;
      return v;
    }
    const u1 = Math.max(1e-12, uniform());
    const u2 = uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    spare = r * Math.sin(2 * Math.PI * u2);
    return r * Math.cos(2 * Math.PI * u2);
  };
  return { uniform, normal };
}

function makeRawText(complexPairs) {
  const lines = [" $NMID ID='test', FMTDAT='(2E15.6)'", " $END"];
  for (const [re, im] of complexPairs) {
    lines.push(`${re.toExponential(6)} ${im.toExponential(6)}`);
  }
  return lines.join("\n") + "\n";
}

function makeSyntheticCorrection({ fieldT = 3, trMs = 2000, teMs = 35, waterTrMs = 2000, waterTeMs = 35, fractions = { gm: 0.55, wm: 0.35, csf: 0.10 }, metaboliteRelaxation = true, alpha = true } = {}) {
  const rows = [
    { name: "NAA+NAAG", concentration: 11.4, sdPercent: 3.0, stdError: 0.342, combination: true, identifiable: true, ratio: 1.4 },
    { name: "Cr+PCr", concentration: 8.1, sdPercent: 4.0, stdError: 0.324, combination: true, identifiable: true, ratio: 1.0 },
    { name: "Ins", concentration: 5.5, sdPercent: 6.0, stdError: 0.33, combination: false, identifiable: true, ratio: 0.68 },
    { name: "GABA", concentration: 1.9, sdPercent: 18.0, stdError: 0.342, combination: false, identifiable: true, ratio: 0.23 },
    { name: "Lac", concentration: 0.0, sdPercent: 999, stdError: null, combination: false, identifiable: false, ratio: 0 },
  ];
  const correction = correctConcentrations(rows, {
    fractions,
    fieldT,
    metabolite: { trMs, teMs },
    water: { trMs: waterTrMs, teMs: waterTeMs },
    metaboliteRelaxation,
    alpha,
  });
  return { rows, correction };
}

test("gasparovicLogDerivatives matches central finite differences for Gasparovic and Harris alpha at 3T and 7T", () => {
  const eps = 1e-6;
  for (const fieldT of [3, 7]) {
    for (const metaboliteRelaxation of [true, false]) {
      const { correction } = makeSyntheticCorrection({ fieldT, metaboliteRelaxation });
      const row = correction.rows[0]; // NAA+NAAG
      const f0 = correction.fractions;
      const W0 = correction.constants.waterConcentration;
      const wR0 = correction.constants.waterRelaxation;
      const [tr, te] = [correction.constants.metabolite.trMs / 1000, correction.constants.metabolite.teMs / 1000];
      const [trW, teW] = [correction.constants.water.trMs / 1000, correction.constants.water.teMs / 1000];

      const evalLogC = (f, W, wR, t1m, t2m, alpha) => {
        const att = (tR, tE, t1, t2) => (1 - Math.exp(-tR / t1)) * Math.exp(-tE / t2);
        const N = f.gm * W.gm * att(trW, teW, wR.gm.t1, wR.gm.t2)
          + f.wm * W.wm * att(trW, teW, wR.wm.t1, wR.wm.t2)
          + f.csf * W.csf * att(trW, teW, wR.csf.t1, wR.csf.t2);
        const D = alpha ? (f.gm + 0.5 * f.wm) : (f.gm * W.gm + f.wm * W.wm);
        const RM = metaboliteRelaxation ? att(tr, te, t1m, t2m) : 1;
        return Math.log((N / D) / RM);
      };

      for (const alpha of [false, true]) {
        const d = gasparovicLogDerivatives(row, correction, { alpha });
        for (const t of ["gm", "wm", "csf"]) {
          // d ln C / d f_t
          const fp = { ...f0, [t]: f0[t] + eps };
          const fm = { ...f0, [t]: f0[t] - eps };
          const fdF = (evalLogC(fp, W0, wR0, row.t1, row.t2, alpha) - evalLogC(fm, W0, wR0, row.t1, row.t2, alpha)) / (2 * eps);
          assert.ok(Math.abs(d.dF[t] - fdF) < 1e-8, `dF[${t}] alpha=${alpha}: ${d.dF[t]} vs ${fdF}`);

          // d ln C / d ln W_t
          const Wp = { ...W0, [t]: W0[t] * Math.exp(eps) };
          const Wm = { ...W0, [t]: W0[t] * Math.exp(-eps) };
          const fdW = (evalLogC(f0, Wp, wR0, row.t1, row.t2, alpha) - evalLogC(f0, Wm, wR0, row.t1, row.t2, alpha)) / (2 * eps);
          assert.ok(Math.abs(d.dLnW[t] - fdW) < 1e-8, `dLnW[${t}] alpha=${alpha}: ${d.dLnW[t]} vs ${fdW}`);

          // d ln C / d ln T1_{w,t}
          const wRp1 = { ...wR0, [t]: { ...wR0[t], t1: wR0[t].t1 * Math.exp(eps) } };
          const wRm1 = { ...wR0, [t]: { ...wR0[t], t1: wR0[t].t1 * Math.exp(-eps) } };
          const fdT1 = (evalLogC(f0, W0, wRp1, row.t1, row.t2, alpha) - evalLogC(f0, W0, wRm1, row.t1, row.t2, alpha)) / (2 * eps);
          assert.ok(Math.abs(d.dLnWaterT1[t] - fdT1) < 1e-8, `dLnWaterT1[${t}]`);

          // d ln C / d ln T2_{w,t}
          const wRp2 = { ...wR0, [t]: { ...wR0[t], t2: wR0[t].t2 * Math.exp(eps) } };
          const wRm2 = { ...wR0, [t]: { ...wR0[t], t2: wR0[t].t2 * Math.exp(-eps) } };
          const fdT2 = (evalLogC(f0, W0, wRp2, row.t1, row.t2, alpha) - evalLogC(f0, W0, wRm2, row.t1, row.t2, alpha)) / (2 * eps);
          assert.ok(Math.abs(d.dLnWaterT2[t] - fdT2) < 1e-8, `dLnWaterT2[${t}]`);
        }

        // d ln C / d ln T1_M and d ln T2_M
        const fdMT1 = (evalLogC(f0, W0, wR0, row.t1 * Math.exp(eps), row.t2, alpha) - evalLogC(f0, W0, wR0, row.t1 * Math.exp(-eps), row.t2, alpha)) / (2 * eps);
        const fdMT2 = (evalLogC(f0, W0, wR0, row.t1, row.t2 * Math.exp(eps), alpha) - evalLogC(f0, W0, wR0, row.t1, row.t2 * Math.exp(-eps), alpha)) / (2 * eps);
        assert.ok(Math.abs(d.dLnMetabT1 - fdMT1) < 1e-8, `dLnMetabT1`);
        assert.ok(Math.abs(d.dLnMetabT2 - fdMT2) < 1e-8, `dLnMetabT2`);
      }
    }
  }
});

test("measurePlacementSensitivity produces simplex-preserving covariance (Sigma_f * 1 = 0) and exact gradients", () => {
  // 20x20x20 1 mm isotropic image where GM ramps along x, WM along y, CSF is remainder.
  const nx = 20;
  const ny = 20;
  const nz = 20;
  const total = nx * ny * nz;
  const gm = new Float32Array(total);
  const wm = new Float32Array(total);
  const csf = new Float32Array(total);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const i = x + nx * (y + ny * z);
        gm[i] = 0.2 + 0.02 * x;
        wm[i] = 0.2 + 0.015 * y;
        csf[i] = Math.max(0, 1 - gm[i] - wm[i]);
      }
    }
  }
  const image = {
    dims: [nx, ny, nz],
    affine: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
  };
  // 6x6x6 mm voxel centered at (10, 10, 10)
  const voxelAffine = [
    [6, 0, 0, 10],
    [0, 6, 0, 10],
    [0, 0, 6, 10],
    [0, 0, 0, 1],
  ];
  const base = sampleVoxelFractions(voxelAffine, image, { gm, wm, csf });
  assert.ok(Math.abs(base.gm + base.wm + base.csf - 1) < 1e-12);

  const sens = measurePlacementSensitivity(voxelAffine, image, { gm, wm, csf }, { deltaMm: 1.0, placementSdMm: 1.5 });
  // Check exact slopes: d(gm)/dx = 0.02, d(wm)/dy = 0.015, d(csf)/dx = -0.02, d(csf)/dy = -0.015
  assert.ok(Math.abs(sens.jacobian[0][0] - 0.02) < 1e-3, `dGM/dx=${sens.jacobian[0][0]}`);
  assert.ok(Math.abs(sens.jacobian[1][1] - 0.015) < 1e-3, `dWM/dy=${sens.jacobian[1][1]}`);
  assert.ok(Math.abs(sens.jacobian[2][0] + 0.02) < 1e-3, `dCSF/dx=${sens.jacobian[2][0]}`);
  // Check simplex property: every row sum of Sigma_f is 0!
  for (let i = 0; i < 3; i += 1) {
    const rowSum = sens.covariance[i][0] + sens.covariance[i][1] + sens.covariance[i][2];
    assert.ok(Math.abs(rowSum) < 1e-12, `Sigma_f row ${i} sum = ${rowSum}`);
  }
  // Check manualFractionCovariance also satisfies Sigma_f * 1 = 0
  const mCov = manualFractionCovariance(base, 0.03);
  for (let i = 0; i < 3; i += 1) {
    const rowSum = mCov[i][0] + mCov[i][1] + mCov[i][2];
    assert.ok(Math.abs(rowSum) < 1e-12, `manual cov row ${i} sum = ${rowSum}`);
  }
});

test("computeErrorBudget matches 50,000-draw Monte Carlo for total SD and variance shares", () => {
  const { rows, correction } = makeSyntheticCorrection({ fieldT: 3, trMs: 2000, teMs: 35 });
  const placement = {
    deltaMm: 1.0,
    placementSdMm: 1.0,
    jacobian: [
      [0.025, -0.01, 0.008],
      [-0.015, 0.018, -0.005],
      [-0.010, -0.008, -0.003],
    ],
    covariance: null,
    method: "synthetic",
  };
  placement.covariance = [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
    placement.jacobian[i][0] * placement.jacobian[j][0]
    + placement.jacobian[i][1] * placement.jacobian[j][1]
    + placement.jacobian[i][2] * placement.jacobian[j][2],
  ));

  const budget = computeErrorBudget({
    rows,
    unit: "mM",
    waterScaled: true,
    fitMethod: "lcmodel",
    ecc: false,
    correction,
    placement,
    tier: "analytic",
  });

  const naa = budget.metabolites.find((m) => m.name === "NAA+NAAG");
  const corrRow = correction.rows[0];
  const f0 = correction.fractions;
  const W0 = WATER_CONCENTRATION;
  const wR0 = WATER_RELAXATION[3];
  const priors = DEFAULT_UNCERTAINTY_PRIORS;
  const mCv = metaboliteRelaxationCv("NAA+NAAG", 3, corrRow.relaxationKnown, priors);
  const [tr, te] = [2.0, 0.035];
  const att = (tR, tE, t1, t2) => (1 - Math.exp(-tR / t1)) * Math.exp(-tE / t2);

  const rng = makeRng(20260808);
  const N = 50000;
  let sum = 0;
  let sum2 = 0;
  for (let s = 0; s < N; s += 1) {
    // Draw random spectral fit concentration
    const q = rows[0].concentration * (1 + (rows[0].sdPercent / 100) * rng.normal());
    // Draw 3D world placement shift
    const dx = rng.normal();
    const dy = rng.normal();
    const dz = rng.normal();
    const fgm = f0.gm + placement.jacobian[0][0] * dx + placement.jacobian[0][1] * dy + placement.jacobian[0][2] * dz;
    const fwm = f0.wm + placement.jacobian[1][0] * dx + placement.jacobian[1][1] * dy + placement.jacobian[1][2] * dz;
    const fcsf = f0.csf + placement.jacobian[2][0] * dx + placement.jacobian[2][1] * dy + placement.jacobian[2][2] * dz;
    // Draw log-normal relaxation & water constants
    const Wgm = W0.gm * Math.exp(priors.waterConcentrationCv.gm * rng.normal());
    const Wwm = W0.wm * Math.exp(priors.waterConcentrationCv.wm * rng.normal());
    const Wcsf = W0.csf * Math.exp(priors.waterConcentrationCv.csf * rng.normal());
    const t1gm = wR0.gm.t1 * Math.exp(priors.waterRelaxationCv[3].gm.t1 * rng.normal());
    const t2gm = wR0.gm.t2 * Math.exp(priors.waterRelaxationCv[3].gm.t2 * rng.normal());
    const t1wm = wR0.wm.t1 * Math.exp(priors.waterRelaxationCv[3].wm.t1 * rng.normal());
    const t2wm = wR0.wm.t2 * Math.exp(priors.waterRelaxationCv[3].wm.t2 * rng.normal());
    const t1csf = wR0.csf.t1 * Math.exp(priors.waterRelaxationCv[3].csf.t1 * rng.normal());
    const t2csf = wR0.csf.t2 * Math.exp(priors.waterRelaxationCv[3].csf.t2 * rng.normal());
    const t1m = corrRow.t1 * Math.exp(mCv.t1 * rng.normal());
    const t2m = corrRow.t2 * Math.exp(mCv.t2 * rng.normal());
    const num = fgm * Wgm * att(tr, te, t1gm, t2gm) + fwm * Wwm * att(tr, te, t1wm, t2wm) + fcsf * Wcsf * att(tr, te, t1csf, t2csf);
    const den = (fgm * Wgm + fwm * Wwm) * att(tr, te, t1m, t2m);
    const C = q * (55.55 * num / den);
    sum += C;
    sum2 += C * C;
  }
  const mean = sum / N;
  const sd = Math.sqrt(sum2 / N - mean * mean);
  const mcSdPct = (100 * sd) / mean;
  assert.ok(Math.abs(mcSdPct - naa.totalSdPercent) < 0.25, `Monte Carlo SD%=${mcSdPct.toFixed(3)} vs analytic=${naa.totalSdPercent}`);

  // Variance shares across assessed steps must sum to ~100%.
  const shareSum = Object.values(naa.steps).reduce((acc, st) => acc + (st.varianceShare ?? 0), 0);
  assert.ok(Math.abs(shareSum - 100) < 0.1, `variance shares sum=${shareSum}`);

  // Unidentifiable Lac (999%) must stay unidentifiable with null totalSdPercent.
  const lac = budget.metabolites.find((m) => m.name === "Lac");
  assert.equal(lac.status, "unidentifiable");
  assert.equal(lac.totalSdPercent, null);
});

test("estimateWaterAmplitudeUncertainty matches Monte Carlo CRLB and skips attenuated Bruker point 0", () => {
  const dt = 0.0005;
  const A = 1000;
  const alpha = 25;
  const omega = 12;
  const phi = 0.4;
  const sigma = 2.5;
  const N = 512;
  const rng = makeRng(42);

  // Build noisy FID
  const makeFid = (attenuate0) => {
    const pts = [];
    for (let k = 0; k < N; k += 1) {
      const t = k * dt;
      const env = A * Math.exp(-alpha * t);
      let re = env * Math.cos(omega * t + phi) + sigma * rng.normal();
      let im = env * Math.sin(omega * t + phi) + sigma * rng.normal();
      if (attenuate0 && k === 0) {
        re *= 0.25;
        im *= 0.25;
      }
      pts.push([re, im]);
    }
    return makeRawText(pts);
  };

  const wStd = estimateWaterAmplitudeUncertainty(makeFid(false), { deltat: dt });
  assert.equal(wStd.startIndex, 0);
  assert.ok(Math.abs(wStd.amplitude - A) / A < 0.03, `amplitude=${wStd.amplitude}`);
  assert.ok(wStd.sdPercent > 0.05 && wStd.sdPercent < 0.5, `sdPercent=${wStd.sdPercent}`);

  const wBruker = estimateWaterAmplitudeUncertainty(makeFid(true), { deltat: dt });
  assert.equal(wBruker.startIndex, 1);
  assert.ok(Math.abs(wBruker.amplitude - A) / A < 0.03, `Bruker extrapolated amplitude=${wBruker.amplitude}`);

  // Also check ECC noise transfer factor is finite & tiny when water SNR >> metab SNR
  const mPts = Array.from({ length: N }, (_, k) => [10 * Math.exp(-20 * k * dt) + 0.5 * rng.normal(), 0.5 * rng.normal()]);
  const ecc = estimateEccNoiseFactor(makeRawText(mPts), makeFid(false));
  assert.ok(ecc && ecc.kappa > 0 && ecc.kappa < 0.05, `ecc kappa=${ecc?.kappa}`);
});

test("summarizePairedJackknife yields exact zero when preprocessing is off and separates jitter without double-counting", () => {
  // Preprocessing off -> full === frozen on every group -> preprocessingStdError === 0 even though frozen fluctuates with thermal noise!
  const noPre = Array.from({ length: 8 }, (_, g) => {
    const val = 10 + 0.1 * (g - 3.5);
    return { full: { NAA: val }, frozen: { NAA: val } };
  });
  const resOff = summarizePairedJackknife(noPre);
  assert.equal(resOff.byMetabolite.NAA.preprocessingStdError, 0);
  assert.equal(resOff.byMetabolite.NAA.preprocessingSdPercent, 0);
  assert.ok(resOff.byMetabolite.NAA.frozenStdError > 0);

  // Preprocessing active -> full differs from frozen -> strictly positive preprocessingStdError
  const withPre = Array.from({ length: 8 }, (_, g) => {
    const base = 10 + 0.1 * (g - 3.5);
    const preShift = (g % 2 === 0 ? 0.15 : -0.15);
    return { full: { NAA: base + preShift }, frozen: { NAA: base } };
  });
  const resOn = summarizePairedJackknife(withPre);
  assert.ok(resOn.byMetabolite.NAA.preprocessingStdError > 0.2);
  assert.ok(resOn.byMetabolite.NAA.preprocessingSdPercent > 2.0);
});

test("errorBudgetCsv and errorBudgetSvg render well-formed output without hardcoded hex colors", () => {
  const { rows, correction } = makeSyntheticCorrection();
  const budget = computeErrorBudget({
    rows,
    unit: "mM",
    waterScaled: true,
    correction,
    manualFractionSd: 0.02,
  });
  const csv = errorBudgetCsv(budget);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, rows.length + 1);
  assert.match(lines[0], /Total SD \(%\)/);
  assert.match(lines[1], /^NAA\+NAAG,/);

  const svg = errorBudgetSvg(budget);
  assert.match(svg, /^<svg /);
  assert.match(svg, /NAA\+NAAG/);
  assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,6}/);
});

test("review invariants: unrounded concentrationExact, unidentifiable shares, diagnostic ECC, isotropic manual SD, unequal jackknife", () => {
  // 1. Isotropic manualFractionCovariance has exact marginal SD = s for GM, WM, and CSF, and Sigma * 1 = 0
  const mCov = manualFractionCovariance({ gm: 0.5, wm: 0.3, csf: 0.2 }, 0.04);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(Math.sqrt(mCov[i][i]) - 0.04) < 1e-12);
    assert.ok(Math.abs(mCov[i][0] + mCov[i][1] + mCov[i][2]) < 1e-12);
  }

  // 2. Unidentifiable metabolite has null totalSdPercent AND null varianceShare for EVERY step
  const { rows, correction } = makeSyntheticCorrection();
  const budget = computeErrorBudget({
    rows,
    unit: "mM",
    waterScaled: true,
    ecc: true,
    correction,
    manualFractionSd: 0.02,
  });
  const lac = budget.metabolites.find((m) => m.name === "Lac");
  assert.equal(lac.status, "unidentifiable");
  assert.equal(lac.totalSdPercent, null);
  for (const st of Object.values(lac.steps)) {
    assert.equal(st.varianceShare, null);
  }

  // 3. ECC is marked diagnostic (includedInTotal === false) and not double-counted in total
  const eccStep = budget.steps.find((s) => s.id === "ecc");
  assert.equal(eccStep.includedInTotal, false);
  assert.equal(eccStep.kind, "diagnostic");

  // 4. concentrationExact is used over rounded .TABLE concentration for fitRelSd
  const exactBudget = computeErrorBudget({
    rows: [{ name: "NAA", concentration: 1230, concentrationExact: 1234.56, stdError: 12.3456, sdPercent: 1, identifiable: true }],
    unit: "a.u.",
  });
  assert.equal(exactBudget.metabolites[0].steps.spectralFit.sdPercent, 1.0);

  // 5. Unequal delete-m_g jackknife handles varying group sizes cleanly
  const unequal = [
    { dropped: 2, full: { NAA: 10.1 }, frozen: { NAA: 10.0 } },
    { dropped: 3, full: { NAA: 9.95 }, frozen: { NAA: 10.0 } },
    { dropped: 2, full: { NAA: 10.05 }, frozen: { NAA: 10.0 } },
    { dropped: 3, full: { NAA: 9.9 }, frozen: { NAA: 10.0 } },
  ];
  const jk = summarizePairedJackknife(unequal, { requestedGroups: 4, droppedGroups: 0 });
  assert.ok(jk.byMetabolite.NAA.preprocessingStdError > 0 && Number.isFinite(jk.byMetabolite.NAA.preprocessingStdError));
});
