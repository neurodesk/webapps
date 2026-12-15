// Intravoxel Incoherent Motion (IVIM) bi-exponential perfusion-diffusion engine:
//   S(b) = S0 * [ f * exp(-bt * D*) + (1 - f) * exp(-bt * D) ],  bt = b / 1000 (ms/um^2)
// Uses exact sufficient-statistic grouping over identical b-values (mathematically identical to
// unweighted full-acquisition least squares), segmented initialization, and multi-start bounded
// Levenberg-Marquardt enforcing D* in [max(2D, D + 2), maxDStar] directly.

import { groupExactIvimBvals } from './gradients.js';
import { solveCholesky } from './linalg.js';

export const IVIM_ESTIMATORS = Object.freeze(['segmented-nlls', 'segmented']);
export const IVIM_D_MIN = 0.01; // 10^-3 mm^2/s
export const IVIM_D_MAX = 5.0; // 10^-3 mm^2/s
export const IVIM_DELTA_MIN = 2.0; // D* >= max(2*D, D + 2.0e-3 mm^2/s)
export const IVIM_F_IDENTIFIABLE = 0.01; // f >= 1% required for identifiable D*

export function ivimDStarMin(D) {
  return Math.max(2 * D, D + IVIM_DELTA_MIN);
}

/**
 * Validate IVIM b-value schedule and build exact sufficient-statistic groups.
 */
export function prepareIvimAcquisition(bvals, { bSplit = 200, maxBValue = 0 } = {}) {
  const activeIndices = [];
  for (let i = 0; i < bvals.length; i++) {
    if (maxBValue > 0 && bvals[i] > maxBValue) continue;
    activeIndices.push(i);
  }
  const activeB = Float64Array.from(activeIndices, (i) => bvals[i]);
  const rawGroups = groupExactIvimBvals(activeB);
  const groups = rawGroups.map((g) => ({
    b: g.b,
    bt: g.b / 1000,
    count: g.count,
    indices: g.indices.map((localIdx) => activeIndices[localIdx]),
  }));

  const baselineGroups = groups.filter((g) => g.b <= 5);
  const lowGroups = groups.filter((g) => g.b > 5 && g.b < bSplit);
  const highGroups = groups.filter((g) => g.b >= bSplit);
  const maxB = groups.length ? groups[groups.length - 1].b : 0;

  if (baselineGroups.length < 1) {
    throw new Error('IVIM requires at least one baseline volume (b <= 5 s/mm²).');
  }
  if (lowGroups.length < 2) {
    throw new Error(
      `IVIM requires at least 2 distinct low b-values strictly between 5 and bSplit (${bSplit} s/mm²); found ${lowGroups.length}.`,
    );
  }
  if (highGroups.length < 2) {
    throw new Error(
      `IVIM requires at least 2 distinct high b-values >= bSplit (${bSplit} s/mm²); found ${highGroups.length}.`,
    );
  }
  if (maxB < 300) {
    throw new Error(`IVIM requires max b-value >= 300 s/mm² for diffusion separation (found ${maxB} s/mm²).`);
  }

  const minPosB = lowGroups[0].b;
  const warnings = [];
  if (minPosB > 30) {
    warnings.push(
      `Lowest positive b-value is ${minPosB} s/mm² (>30 s/mm²); fast pseudo-diffusion D* precision may be limited.`,
    );
  }

  return {
    activeIndices,
    groups,
    baselineGroupIndices: groups.map((g, k) => (g.b <= 5 ? k : -1)).filter((k) => k >= 0),
    highGroupIndices: groups.map((g, k) => (g.b >= bSplit ? k : -1)).filter((k) => k >= 0),
    minPosB,
    maxB,
    warnings,
  };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Evaluate exact bi-exponential model SSE on grouped sufficient statistics:
 *   SSE_between = sum_k n_k * (S0 * (f * exp(-bt_k * D*) + (1 - f) * exp(-bt_k * D)) - mean_k)^2
 */
function ivimBetweenSse(bt, counts, means, s0, f, D, dStar) {
  const oneMinusF = 1 - f;
  let sse = 0;
  for (let k = 0; k < bt.length; k++) {
    const pred = s0 * (f * Math.exp(-bt[k] * dStar) + oneMinusF * Math.exp(-bt[k] * D));
    const r = pred - means[k];
    sse += counts[k] * r * r;
  }
  return sse;
}

/**
 * Stage 1: High-b (b >= bSplit) mono-exponential fit S(b) = S_int * exp(-bt * D)
 * using signal-weighted log-linear initialization followed by profiled 1D raw-signal Gauss-Newton.
 */
function fitHighBMonoExp(bt, counts, means, highIdx) {
  let wSum = 0;
  let wbSum = 0;
  let wySum = 0;
  let wbbSum = 0;
  let wbySum = 0;
  let posCount = 0;

  for (let h = 0; h < highIdx.length; h++) {
    const k = highIdx[h];
    const s = means[k];
    if (!(s > 0)) continue;
    posCount++;
    const w = counts[k] * s * s;
    const b = bt[k];
    const y = Math.log(s);
    wSum += w;
    wbSum += w * b;
    wySum += w * y;
    wbbSum += w * b * b;
    wbySum += w * b * y;
  }

  let D = 1.0;
  if (posCount >= 2) {
    const det = wSum * wbbSum - wbSum * wbSum;
    if (det > 1e-20) {
      const slope = (wSum * wbySum - wbSum * wySum) / det;
      D = clamp(-slope, IVIM_D_MIN, IVIM_D_MAX);
    }
  }

  // Profile optimal linear amplitude S_int(D) = sum(n_k e_k mean_k) / sum(n_k e_k^2)
  const profile = (dVal) => {
    let num = 0;
    let den = 0;
    for (let h = 0; h < highIdx.length; h++) {
      const k = highIdx[h];
      const e = Math.exp(-bt[k] * dVal);
      num += counts[k] * e * means[k];
      den += counts[k] * e * e;
    }
    const sInt = den > 1e-30 ? Math.max(0, num / den) : 0;
    let sse = 0;
    for (let h = 0; h < highIdx.length; h++) {
      const k = highIdx[h];
      const r = sInt * Math.exp(-bt[k] * dVal) - means[k];
      sse += counts[k] * r * r;
    }
    return { sInt, sse };
  };

  let best = profile(D);
  // 1D Gauss-Newton polish on (S_int, D)
  let sInt = best.sInt;
  for (let iter = 0; iter < 15; iter++) {
    let h00 = 0;
    let h01 = 0;
    let h11 = 0;
    let g0 = 0;
    let g1 = 0;
    for (let h = 0; h < highIdx.length; h++) {
      const k = highIdx[h];
      const b = bt[k];
      const n = counts[k];
      const e = Math.exp(-b * D);
      const j0 = e;
      const j1 = -sInt * b * e;
      const r = sInt * e - means[k];
      h00 += n * j0 * j0;
      h01 += n * j0 * j1;
      h11 += n * j1 * j1;
      g0 -= n * j0 * r;
      g1 -= n * j1 * r;
    }
    const det = (h00 + 1e-12) * (h11 + 1e-12) - h01 * h01;
    if (!(det > 1e-24)) break;
    const dS = ((h11 + 1e-12) * g0 - h01 * g1) / det;
    const dD = (-h01 * g0 + (h00 + 1e-12) * g1) / det;
    const nextD = clamp(D + dD, IVIM_D_MIN, IVIM_D_MAX);
    const nextProf = profile(nextD);
    if (nextProf.sse < best.sse - 1e-12 * (best.sse + 1)) {
      D = nextD;
      sInt = nextProf.sInt;
      best = nextProf;
      if (Math.abs(dD) < 1e-7 && Math.abs(dS) < 1e-7 * (sInt + 1)) break;
    } else {
      break;
    }
  }
  return { D, sInt: best.sInt };
}

/**
 * Projected damped Levenberg-Marquardt on bounded IVIM parameters:
 *   theta = [s0, f, D, dStar]
 * Coupled feasible set:
 *   s0    in [s0Min, s0Max]
 *   f     in [0, maxF]
 *   D     in [IVIM_D_MIN, IVIM_D_MAX]
 *   dStar in [max(2*D, D + IVIM_DELTA_MIN), maxDStar]
 */
function runProjectedLmIvim(bt, counts, means, init, bounds, maxIter = 60) {
  const { s0Min, s0Max, maxF, maxDStar } = bounds;

  let p0 = clamp(init[0], s0Min, s0Max);
  let p1 = clamp(init[1], 0, maxF);
  let p2 = clamp(init[2], IVIM_D_MIN, IVIM_D_MAX);
  let p3 = clamp(init[3], ivimDStarMin(p2), maxDStar);
  let sse = ivimBetweenSse(bt, counts, means, p0, p1, p2, p3);
  let lam = 1e-3;
  const H = new Float64Array(16);
  const g = new Float64Array(4);
  const J = new Float64Array(4);
  const K = bt.length;

  for (let iter = 0; iter < maxIter; iter++) {
    H.fill(0);
    g.fill(0);
    const oneMinusF = 1 - p1;

    for (let k = 0; k < K; k++) {
      const b = bt[k];
      const n = counts[k];
      const eD = Math.exp(-b * p2);
      const eP = Math.exp(-b * p3);
      const mix = p1 * eP + oneMinusF * eD;
      const r = p0 * mix - means[k];

      J[0] = mix;
      J[1] = p0 * (eP - eD);
      J[2] = -p0 * oneMinusF * b * eD;
      J[3] = -p0 * p1 * b * eP;

      for (let a = 0; a < 4; a++) {
        const nJa = n * J[a];
        g[a] -= nJa * r;
        for (let c = a; c < 4; c++) {
          H[a * 4 + c] += nJa * J[c];
        }
      }
    }
    for (let a = 0; a < 4; a++) {
      for (let c = 0; c < a; c++) H[a * 4 + c] = H[c * 4 + a];
    }

    // Active-set projection: freeze variables at bounds whose gradient points outward
    const lo = [s0Min, 0, IVIM_D_MIN, ivimDStarMin(p2)];
    const hi = [s0Max, maxF, IVIM_D_MAX, maxDStar];
    const free = [true, true, true, true];
    const cur = [p0, p1, p2, p3];
    for (let a = 0; a < 4; a++) {
      if ((cur[a] <= lo[a] + 1e-12 && g[a] <= 0) || (cur[a] >= hi[a] - 1e-12 && g[a] >= 0)) {
        free[a] = false;
      }
    }

    let accepted = false;
    for (let trial = 0; trial < 8; trial++) {
      const Hd = new Float64Array(16);
      const gd = new Float64Array(4);
      for (let a = 0; a < 4; a++) {
        if (!free[a]) {
          Hd[a * 4 + a] = 1;
          gd[a] = 0;
          continue;
        }
        gd[a] = g[a];
        for (let c = 0; c < 4; c++) {
          if (!free[c]) continue;
          Hd[a * 4 + c] = H[a * 4 + c];
        }
        Hd[a * 4 + a] += lam * Math.max(H[a * 4 + a], 1e-6);
      }
      const step = solveCholesky(Hd, gd, 4);
      if (!step) {
        lam = Math.min(lam * 10, 1e10);
        continue;
      }
      const n0 = clamp(p0 + step[0], s0Min, s0Max);
      const n1 = clamp(p1 + step[1], 0, maxF);
      const n2 = clamp(p2 + step[2], IVIM_D_MIN, IVIM_D_MAX);
      const n3 = clamp(p3 + step[3], ivimDStarMin(n2), maxDStar);
      const newSse = ivimBetweenSse(bt, counts, means, n0, n1, n2, n3);
      if (newSse < sse) {
        const relImp = (sse - newSse) / (sse + 1e-30);
        const relStep =
          Math.abs(n0 - p0) / (Math.abs(p0) + 1) +
          Math.abs(n1 - p1) +
          Math.abs(n2 - p2) / (p2 + 0.1) +
          Math.abs(n3 - p3) / (p3 + 1);
        p0 = n0;
        p1 = n1;
        p2 = n2;
        p3 = n3;
        sse = newSse;
        lam = Math.max(lam * 0.3, 1e-9);
        accepted = true;
        if (relImp < 1e-10 && relStep < 1e-7) {
          return { s0: p0, f: p1, D: p2, dStar: p3, sse };
        }
        break;
      }
      lam = Math.min(lam * 10, 1e10);
    }
    if (!accepted) break;
  }

  return { s0: p0, f: p1, D: p2, dStar: p3, sse };
}

/**
 * Fit one voxel's IVIM model using grouped sufficient statistics.
 * Returns exact acquisition-level SSE & centred R^2 alongside S0, f (fraction), D, D*, f*D*.
 */
export function fitIvimVoxel(
  signals,
  acq,
  { estimator = 'segmented-nlls', maxPerfusionFraction = 0.8, maxDStar = 300 } = {},
) {
  const { groups, baselineGroupIndices, highGroupIndices } = acq;
  const K = groups.length;
  const bt = new Float64Array(K);
  const counts = new Float64Array(K);
  const means = new Float64Array(K);

  let totalN = 0;
  let totalSum = 0;
  let ssw = 0;
  let maxSignal = 0;

  for (let k = 0; k < K; k++) {
    const grp = groups[k];
    bt[k] = grp.bt;
    const n = grp.count;
    counts[k] = n;
    let sum = 0;
    for (let j = 0; j < n; j++) {
      const s = signals[grp.indices[j]];
      if (!Number.isFinite(s)) return { ok: false, reason: 'non_finite_signal' };
      sum += s;
      if (s > maxSignal) maxSignal = s;
    }
    const mean = sum / n;
    means[k] = mean;
    totalN += n;
    totalSum += sum;
    for (let j = 0; j < n; j++) {
      const diff = signals[grp.indices[j]] - mean;
      ssw += diff * diff;
    }
  }

  if (!(maxSignal > 0) || totalN < 5) {
    return { ok: false, reason: 'non_positive_signal' };
  }

  // Baseline S0 estimate from b <= 5 groups
  let b0Sum = 0;
  let b0N = 0;
  for (let i = 0; i < baselineGroupIndices.length; i++) {
    const k = baselineGroupIndices[i];
    b0Sum += means[k] * counts[k];
    b0N += counts[k];
  }
  const s0Obs = b0N > 0 ? b0Sum / b0N : maxSignal;
  if (!(s0Obs > 0)) return { ok: false, reason: 'non_positive_b0' };

  const maxF = clamp(maxPerfusionFraction, 0.1, 0.95);
  const capDStar = Math.max(ivimDStarMin(IVIM_D_MAX) + 1, maxDStar);
  const bounds = {
    s0Min: 0.1 * s0Obs,
    s0Max: 3.0 * Math.max(s0Obs, maxSignal),
    maxF,
    maxDStar: capDStar,
  };

  // Stage 1: Segmented high-b mono-exponential fit
  const stage1 = fitHighBMonoExp(bt, counts, means, highGroupIndices);
  const Dseg = stage1.D;
  const fSeg = clamp(1 - stage1.sInt / s0Obs, 0, maxF);
  const dStarLoSeg = ivimDStarMin(Dseg);

  // Stage 2: 24-point log-spaced D* grid in [max(2*Dseg, Dseg+2), maxDStar], profiling S0 linearly
  const logMin = Math.log(dStarLoSeg);
  const logMax = Math.log(capDStar);
  let bestDStar = clamp(30, dStarLoSeg, capDStar);
  let bestS0Seg = s0Obs;
  let bestSseSeg = Infinity;
  const oneMinusFSeg = 1 - fSeg;

  for (let gIdx = 0; gIdx < 24; gIdx++) {
    const dStar = Math.exp(logMin + ((logMax - logMin) * gIdx) / 23);
    let num = 0;
    let den = 0;
    for (let k = 0; k < K; k++) {
      const m = fSeg * Math.exp(-bt[k] * dStar) + oneMinusFSeg * Math.exp(-bt[k] * Dseg);
      num += counts[k] * m * means[k];
      den += counts[k] * m * m;
    }
    const s0Opt = clamp(den > 1e-30 ? num / den : s0Obs, bounds.s0Min, bounds.s0Max);
    const sse = ivimBetweenSse(bt, counts, means, s0Opt, fSeg, Dseg, dStar);
    if (sse < bestSseSeg) {
      bestSseSeg = sse;
      bestDStar = dStar;
      bestS0Seg = s0Opt;
    }
  }

  let fit;
  if (estimator === 'segmented') {
    // Polish (S0, D*) over all retained b-values while holding (fSeg, Dseg) fixed via golden-section search
    let loD = Math.max(dStarLoSeg, bestDStar * 0.5);
    let hiD = Math.min(capDStar, bestDStar * 2.0);
    const phi = (Math.sqrt(5) - 1) / 2;
    const evalDStar = (dStar) => {
      let num = 0;
      let den = 0;
      for (let k = 0; k < K; k++) {
        const m = fSeg * Math.exp(-bt[k] * dStar) + oneMinusFSeg * Math.exp(-bt[k] * Dseg);
        num += counts[k] * m * means[k];
        den += counts[k] * m * m;
      }
      const s0Opt = clamp(den > 1e-30 ? num / den : s0Obs, bounds.s0Min, bounds.s0Max);
      return { s0Opt, sse: ivimBetweenSse(bt, counts, means, s0Opt, fSeg, Dseg, dStar) };
    };
    let c = hiD - phi * (hiD - loD);
    let d = loD + phi * (hiD - loD);
    let fc = evalDStar(c);
    let fd = evalDStar(d);
    for (let it = 0; it < 20; it++) {
      if (fc.sse < fd.sse) {
        hiD = d;
        d = c;
        fd = fc;
        c = hiD - phi * (hiD - loD);
        fc = evalDStar(c);
      } else {
        loD = c;
        c = d;
        fc = fd;
        d = loD + phi * (hiD - loD);
        fd = evalDStar(d);
      }
    }
    const mid = 0.5 * (loD + hiD);
    const fm = evalDStar(mid);
    if (fm.sse < bestSseSeg) {
      bestDStar = mid;
      bestS0Seg = fm.s0Opt;
      bestSseSeg = fm.sse;
    }
    fit = { s0: bestS0Seg, f: fSeg, D: Dseg, dStar: bestDStar, sse: bestSseSeg };
  } else {
    // Multi-start joint bounded Levenberg-Marquardt (4 deterministic starts)
    const starts = [
      [bestS0Seg, fSeg, Dseg, bestDStar],
      [s0Obs, Math.min(0.15, maxF), Dseg, clamp(30, dStarLoSeg, capDStar)],
      [s0Obs, Math.min(0.05, maxF), Dseg, clamp(100, dStarLoSeg, capDStar)],
      [s0Obs, Math.min(0.25, maxF), Dseg, clamp(dStarLoSeg * 1.5, dStarLoSeg, capDStar)],
    ];
    fit = null;
    for (const st of starts) {
      const cand = runProjectedLmIvim(bt, counts, means, st, bounds);
      if (!fit || cand.sse < fit.sse) fit = cand;
    }
  }

  // Exact acquisition-level SSE = SSW + SSE_between, and centred SST = SSW + SSB (cancellation-free)
  const totalSse = ssw + fit.sse;
  const totalMean = totalSum / totalN;
  let ssb = 0;
  for (let k = 0; k < K; k++) {
    const dev = means[k] - totalMean;
    ssb += counts[k] * dev * dev;
  }
  const totalSst = ssw + ssb;
  const r2 = totalSst > 1e-30 ? 1 - totalSse / totalSst : 0;

  const dStarRaw = fit.dStar;
  const dStarLo = ivimDStarMin(fit.D);
  const fAtMax = fit.f >= maxF - 1e-6;
  const dStarAtLo = dStarRaw <= dStarLo + 1e-3;
  const dStarAtHi = dStarRaw >= capDStar - 1e-3;
  const dStarAtBound = dStarAtLo || dStarAtHi;
  const dStarIdentifiable = fit.f >= IVIM_F_IDENTIFIABLE && !fAtMax && !dStarAtBound;
  // Consistent policy for BOTH exported maps and summaries: non-identifiable D* and f*D* write 0
  const dStarOut = dStarIdentifiable ? dStarRaw : 0;
  const fDStarOut = dStarIdentifiable ? fit.f * dStarRaw : 0;

  return {
    ok: Number.isFinite(fit.s0) && Number.isFinite(fit.f) && Number.isFinite(fit.D) && Number.isFinite(dStarRaw),
    s0: fit.s0,
    f: fit.f, // fraction in [0, maxF]
    fPct: 100 * fit.f,
    D: fit.D, // 10^-3 mm^2/s
    dStar: dStarOut, // 10^-3 mm^2/s (0 when non-identifiable)
    dStarRaw, // raw fitted D* used only for model signal reconstruction
    fDStar: fDStarOut, // fraction * D* in 10^-3 mm^2/s (0 when non-identifiable)
    dStarIdentifiable,
    dStarAtBound,
    sse: totalSse,
    r2,
  };
}
