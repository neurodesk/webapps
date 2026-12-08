/**
 * Deterministic relaxometry curve fitting (T1 IR, T2 MESE) and ADC temperature calibration.
 * Mirrors upstream phantomkit/plotting/maps_ir.py, maps_te.py, and calibration_plotter.py.
 * Validated against Python/SciPy (phantomkit_analytics.py) in unit tests.
 */
import { autoconvertAdc, buildVialMap, detectAdcUnit, getDiffusionFormulations, resolveFormulation } from './calibration.js';

// Mulberry32 deterministic PRNG + Box-Muller Gaussian for reproducible CI / Monte Carlo bands.
function createRng(seed = 42) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    normal() {
      const u1 = Math.max(1e-12, next());
      const u2 = next();
      return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    },
  };
}

export function invRecModel(ti, s0, t1) {
  return Math.abs(s0 * (1 - 2 * Math.exp(-ti / t1)));
}

export function monoExpModel(te, s0, t2) {
  return s0 * Math.exp(-te / t2);
}

export function calcR2(yTrue, yPred) {
  const n = yTrue.length;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += yTrue[i];
  mean /= n;
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i += 1) {
    const r = yTrue[i] - yPred[i];
    const d = yTrue[i] - mean;
    ssRes += r * r;
    ssTot += d * d;
  }
  return ssTot === 0 ? NaN : 1 - ssRes / ssTot;
}

/**
 * 2-parameter Levenberg-Marquardt nonlinear least-squares solver with finite-difference
 * Jacobian and asymptotic covariance estimate pcov = (J^T J)^-1 * s^2.
 */
function levenbergMarquardt2(fn, x, y, p0, options = {}) {
  const maxIter = options.maxIter ?? 400;
  const minP1 = options.minP1 ?? 1e-3;
  let [p0v, p1v] = p0;
  const n = x.length;
  if (n < 2) {
    throw new Error('At least 2 data points are required for curve fitting.');
  }

  const evalCost = (a, b) => {
    let s = 0;
    for (let i = 0; i < n; i += 1) {
      const r = y[i] - fn(x[i], a, b);
      s += r * r;
    }
    return s;
  };

  let cost = evalCost(p0v, p1v);
  let lambda = 1e-3;

  for (let iter = 0; iter < maxIter; iter += 1) {
    const eps0 = Math.max(1e-6, Math.abs(p0v) * 1e-6);
    const eps1 = Math.max(1e-6, Math.abs(p1v) * 1e-6);
    let h00 = 0;
    let h01 = 0;
    let h11 = 0;
    let g0 = 0;
    let g1 = 0;

    for (let i = 0; i < n; i += 1) {
      const f = fn(x[i], p0v, p1v);
      const r = y[i] - f;
      const j0 = (fn(x[i], p0v + eps0, p1v) - fn(x[i], p0v - eps0, p1v)) / (2 * eps0);
      const j1 = (fn(x[i], p0v, p1v + eps1) - fn(x[i], p0v, Math.max(minP1 * 0.5, p1v - eps1))) /
        (p1v + eps1 - Math.max(minP1 * 0.5, p1v - eps1));
      h00 += j0 * j0;
      h01 += j0 * j1;
      h11 += j1 * j1;
      g0 += j0 * r;
      g1 += j1 * r;
    }

    const d00 = h00 + lambda * Math.max(h00, 1e-8);
    const d11 = h11 + lambda * Math.max(h11, 1e-8);
    const det = d00 * d11 - h01 * h01;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-24) {
      lambda *= 10;
      if (lambda > 1e12) break;
      continue;
    }

    const step0 = (d11 * g0 - h01 * g1) / det;
    const step1 = (-h01 * g0 + d00 * g1) / det;
    const cand0 = p0v + step0;
    const cand1 = Math.max(minP1, p1v + step1);
    const candCost = evalCost(cand0, cand1);

    if (Number.isFinite(candCost) && candCost < cost) {
      const improvement = Math.abs(cost - candCost) / Math.max(cost, 1e-12);
      p0v = cand0;
      p1v = cand1;
      cost = candCost;
      lambda = Math.max(1e-9, lambda * 0.3);
      if (improvement < 1e-12 && Math.hypot(step0, step1) < 1e-9) {
        break;
      }
    } else {
      lambda *= 5;
      if (lambda > 1e12) break;
    }
  }

  // Final Jacobian for covariance matrix.
  const eps0 = Math.max(1e-6, Math.abs(p0v) * 1e-6);
  const eps1 = Math.max(1e-6, Math.abs(p1v) * 1e-6);
  let j00 = 0;
  let j01 = 0;
  let j11 = 0;
  for (let i = 0; i < n; i += 1) {
    const j0 = (fn(x[i], p0v + eps0, p1v) - fn(x[i], p0v - eps0, p1v)) / (2 * eps0);
    const j1 = (fn(x[i], p0v, p1v + eps1) - fn(x[i], p0v, Math.max(minP1 * 0.5, p1v - eps1))) /
      (p1v + eps1 - Math.max(minP1 * 0.5, p1v - eps1));
    j00 += j0 * j0;
    j01 += j0 * j1;
    j11 += j1 * j1;
  }
  const dof = n - 2;
  const det = j00 * j11 - j01 * j01;
  let pcov = null;
  if (dof > 0 && Number.isFinite(det) && det > 1e-24) {
    const s2 = cost / dof;
    pcov = [
      [(j11 / det) * s2, (-j01 / det) * s2],
      [(-j01 / det) * s2, (j00 / det) * s2],
    ];
  }
  return { popt: [p0v, p1v], pcov, cost, dof };
}

function buildCurveAndCi(fn, xMax, popt, pcov, seed = 42, samplesCount = 200) {
  const nPts = 100;
  const xFit = [];
  const yFit = [];
  for (let i = 0; i < nPts; i += 1) {
    const x = (i / (nPts - 1)) * xMax;
    xFit.push(x);
    yFit.push(fn(x, popt[0], popt[1]));
  }
  if (!pcov || pcov[0][0] <= 0 || pcov[1][1] <= 0) {
    return { xFit, yFit, ciLower: null, ciUpper: null };
  }
  const l00 = Math.sqrt(pcov[0][0]);
  const l10 = pcov[1][0] / l00;
  const diag = pcov[1][1] - l10 * l10;
  if (!Number.isFinite(diag) || diag <= 0) {
    return { xFit, yFit, ciLower: null, ciUpper: null };
  }
  const l11 = Math.sqrt(diag);
  const rng = createRng(seed);
  const sampledParams = [];
  for (let s = 0; s < samplesCount; s += 1) {
    const z0 = rng.normal();
    const z1 = rng.normal();
    const a = popt[0] + l00 * z0;
    const b = popt[1] + l10 * z0 + l11 * z1;
    if (b > 1e-3) sampledParams.push([a, b]);
  }
  if (sampledParams.length < 10) {
    return { xFit, yFit, ciLower: null, ciUpper: null };
  }
  const ciLower = [];
  const ciUpper = [];
  const buf = new Float64Array(sampledParams.length);
  for (let i = 0; i < nPts; i += 1) {
    const x = xFit[i];
    for (let s = 0; s < sampledParams.length; s += 1) {
      buf[s] = fn(x, sampledParams[s][0], sampledParams[s][1]);
    }
    buf.sort();
    ciLower.push(buf[Math.floor(0.025 * (buf.length - 1))]);
    ciUpper.push(buf[Math.floor(0.975 * (buf.length - 1))]);
  }
  return { xFit, yFit, ciLower, ciUpper };
}

function validateFitInputs(x, rawY, minDistinctTimes) {
  if (!Array.isArray(rawY) || x.length < minDistinctTimes || x.length !== rawY.length) {
    return `Insufficient points (need >= ${minDistinctTimes}).`;
  }
  if (rawY.some((v) => v == null || v === '')) {
    return 'Missing signal value.';
  }
  const y = rawY.map(Number);
  if (x.some((v) => !Number.isFinite(v) || v <= 0) || y.some((v) => !Number.isFinite(v))) {
    return 'Non-finite acquisition time or signal value.';
  }
  const distinct = new Set(x.map((v) => Math.round(v * 1e6) / 1e6));
  if (distinct.size < minDistinctTimes) {
    return `Need at least ${minDistinctTimes} distinct acquisition times (found ${distinct.size}).`;
  }
  const yMin = Math.min(...y);
  const yMax = Math.max(...y);
  if (yMax <= 0 || yMax - yMin <= 1e-12) {
    return 'Flat or non-positive signal cannot be fitted.';
  }
  return null;
}

export function fitT1InversionRecovery(tiValues, vialSeries, options = {}) {
  const seed = options.seed ?? 42;
  const x = tiValues.map(Number);
  const xMax = Math.max(...x);
  const results = [];

  for (const { vial, means, stds } of vialSeries) {
    const invalid = validateFitInputs(x, means, 3);
    if (invalid) {
      results.push({ vial, status: 'failed', reason: invalid });
      continue;
    }
    const y = means.map(Number);
    try {
      // Multi-start over plausible T1 initial guesses to avoid local minima around the null crossing.
      const s0Guess = Math.max(...y) || y[y.length - 1] || 1;
      const t1Guesses = [200, 500, 1000, 2000];
      let best = null;
      for (const t1g of t1Guesses) {
        const candidate = levenbergMarquardt2(invRecModel, x, y, [s0Guess, t1g], { minP1: 1 });
        if (!best || candidate.cost < best.cost) {
          best = candidate;
        }
      }
      const [s0Fit, t1Fit] = best.popt;
      const yPred = x.map((ti) => invRecModel(ti, s0Fit, t1Fit));
      const r2 = calcR2(y, yPred);
      if (!best.pcov || !Number.isFinite(t1Fit) || t1Fit <= 0 || !Number.isFinite(r2)) {
        results.push({ vial, status: 'failed', reason: 'Unidentifiable or rank-deficient T1 fit.' });
        continue;
      }
      const t1Se = Number.isFinite(best.pcov[1][1]) && best.pcov[1][1] >= 0
        ? Math.sqrt(best.pcov[1][1])
        : null;
      const curve = buildCurveAndCi(invRecModel, xMax, best.popt, best.pcov, seed);
      results.push({
        vial,
        status: 'ok',
        S0: s0Fit,
        T1_ms: t1Fit,
        T1_se_ms: t1Se,
        R2: r2,
        points: { x, y, std: stds || null },
        curve,
      });
    } catch (error) {
      results.push({ vial, status: 'failed', reason: error.message });
    }
  }
  return results;
}

export function fitT2SpinEcho(teValues, vialSeries, options = {}) {
  const seed = options.seed ?? 42;
  const x = teValues.map(Number);
  const xMax = Math.max(...x);
  const results = [];

  for (const { vial, means, stds } of vialSeries) {
    const invalid = validateFitInputs(x, means, 2);
    if (invalid) {
      results.push({ vial, status: 'failed', reason: invalid });
      continue;
    }
    const y = means.map(Number);
    try {
      const s0Guess = y[0] > 0 ? y[0] : Math.max(...y) || 1;
      const t2Guesses = [20, 100, 300];
      let best = null;
      for (const t2g of t2Guesses) {
        const candidate = levenbergMarquardt2(monoExpModel, x, y, [s0Guess, t2g], { minP1: 0.5 });
        if (!best || candidate.cost < best.cost) {
          best = candidate;
        }
      }
      const [s0Fit, t2Fit] = best.popt;
      const yPred = x.map((te) => monoExpModel(te, s0Fit, t2Fit));
      const r2 = calcR2(y, yPred);
      // When n == 2 (dof == 0), allow an exact point estimate with null SE/CI, matching Python.
      const needsCov = x.length > 2;
      if ((needsCov && !best.pcov) || !Number.isFinite(t2Fit) || t2Fit <= 0 || !Number.isFinite(r2)) {
        results.push({ vial, status: 'failed', reason: 'Unidentifiable or rank-deficient T2 fit.' });
        continue;
      }
      const t2Se = best.pcov && Number.isFinite(best.pcov[1][1]) && best.pcov[1][1] >= 0
        ? Math.sqrt(best.pcov[1][1])
        : null;
      const curve = buildCurveAndCi(monoExpModel, xMax, best.popt, best.pcov, seed);
      results.push({
        vial,
        status: 'ok',
        S0: s0Fit,
        T2_ms: t2Fit,
        T2_se_ms: t2Se,
        R2: r2,
        points: { x, y, std: stds || null },
        curve,
      });
    } catch (error) {
      results.push({ vial, status: 'failed', reason: error.message });
    }
  }
  return results;
}

// Least-squares polynomial fit via normal equations + Gaussian elimination with partial pivoting.
export function polyfit(x, y, degree) {
  const m = degree + 1;
  const A = Array.from({ length: m }, () => new Float64Array(m));
  const b = new Float64Array(m);
  for (let i = 0; i < x.length; i += 1) {
    const xi = x[i];
    const yi = y[i];
    const pows = new Float64Array(2 * m - 1);
    pows[0] = 1;
    for (let k = 1; k < pows.length; k += 1) pows[k] = pows[k - 1] * xi;
    for (let r = 0; r < m; r += 1) {
      b[r] += yi * pows[degree - r];
      for (let c = 0; c < m; c += 1) {
        A[r][c] += pows[2 * degree - r - c];
      }
    }
  }
  // Gaussian elimination with partial pivoting (highest degree first, matching np.polyfit).
  for (let col = 0; col < m; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < m; r += 1) {
      if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r;
    }
    if (pivot !== col) {
      [A[col], A[pivot]] = [A[pivot], A[col]];
      const tmp = b[col];
      b[col] = b[pivot];
      b[pivot] = tmp;
    }
    const diag = A[col][col];
    if (Math.abs(diag) < 1e-18) {
      throw new Error('Singular polynomial design matrix.');
    }
    for (let r = col + 1; r < m; r += 1) {
      const factor = A[r][col] / diag;
      for (let c = col; c < m; c += 1) A[r][c] -= factor * A[col][c];
      b[r] -= factor * b[col];
    }
  }
  const coeffs = new Array(m).fill(0);
  for (let r = m - 1; r >= 0; r -= 1) {
    let s = b[r];
    for (let c = r + 1; c < m; c += 1) s -= A[r][c] * coeffs[c];
    coeffs[r] = s / A[r][r];
  }
  return coeffs;
}

export function polyval(coeffs, x) {
  let acc = 0;
  for (let i = 0; i < coeffs.length; i += 1) {
    acc = acc * x + coeffs[i];
  }
  return acc;
}

function brentRoot(f, a, b, tol = 1e-9, maxIter = 100) {
  let fa = f(a);
  let fb = f(b);
  if (fa * fb > 0) return null;
  let c = a;
  let fc = fa;
  let d = b - a;
  let e = d;
  for (let iter = 0; iter < maxIter; iter += 1) {
    if ((fb > 0 && fc > 0) || (fb < 0 && fc < 0)) {
      c = a;
      fc = fa;
      d = b - a;
      e = d;
    }
    if (Math.abs(fc) < Math.abs(fb)) {
      a = b;
      b = c;
      c = a;
      fa = fb;
      fb = fc;
      fc = fa;
    }
    const tol1 = 2 * Number.EPSILON * Math.abs(b) + 0.5 * tol;
    const xm = 0.5 * (c - b);
    if (Math.abs(xm) <= tol1 || fb === 0) return b;
    if (Math.abs(e) >= tol1 && Math.abs(fa) > Math.abs(fb)) {
      let s = fb / fa;
      let p;
      let q;
      if (a === c) {
        p = 2 * xm * s;
        q = 1 - s;
      } else {
        const q1 = fa / fc;
        const r1 = fb / fc;
        p = s * (2 * xm * q1 * (q1 - r1) - (b - a) * (r1 - 1));
        q = (q1 - 1) * (r1 - 1) * (s - 1);
      }
      if (p > 0) q = -q;
      p = Math.abs(p);
      if (2 * p < Math.min(3 * xm * q - Math.abs(tol1 * q), Math.abs(e * q))) {
        e = d;
        d = p / q;
      } else {
        d = xm;
        e = d;
      }
    } else {
      d = xm;
      e = d;
    }
    a = b;
    fa = fb;
    b += Math.abs(d) > tol1 ? d : xm >= 0 ? tol1 : -tol1;
    fb = f(b);
  }
  return b;
}

function bestPolyDegree(n) {
  if (n <= 3) return 1;
  if (n <= 6) return 2;
  return 3;
}

/**
 * Estimate phantom temperature from measured ADC (mm^2/s or 10^-3 mm^2/s)
 * mirroring upstream phantomkit/plotting/calibration_plotter.py.
 */
export function estimateTemperature(formulationQuery, measuredAdc, options = {}) {
  const formulations = options.formulations || getDiffusionFormulations();
  const seed = options.seed ?? 42;
  const mcSamples = options.mcSamples ?? 2000;
  const dConv = autoconvertAdc(measuredAdc, options.scaleTo1e3 ?? null);
  const name = resolveFormulation(formulations, formulationQuery);
  const rows = formulations[name] || [];
  const pts = rows.filter(
    (r) =>
      Number.isFinite(r.temperature) &&
      Number.isFinite(r.D_val) &&
      Number.isFinite(r.D_unc),
  );
  if (pts.length < 2) {
    return {
      vial: options.vial || null,
      formulation: name,
      status: 'failed',
      reason: `Insufficient calibration points for ${name}.`,
    };
  }
  const temps = pts.map((p) => p.temperature);
  const vals = pts.map((p) => p.D_val);
  const uncs = pts.map((p) => p.D_unc);
  const degree = bestPolyDegree(temps.length);
  const coeffs = polyfit(temps, vals, degree);
  const preds = temps.map((t) => polyval(coeffs, t));
  let sumSq = 0;
  for (let i = 0; i < vals.length; i += 1) {
    const diff = preds[i] - vals[i];
    sumSq += diff * diff;
  }
  const residual = Math.sqrt(sumSq / vals.length);
  const tMin = Math.min(...temps);
  const tMax = Math.max(...temps);
  const calMin = Math.min(...preds);
  const calMax = Math.max(...preds);
  const margin = 0.1 * (calMax - calMin);
  if (!(calMin - margin <= dConv && dConv <= calMax + margin)) {
    return {
      vial: options.vial || null,
      formulation: name,
      measured: dConv,
      status: 'out-of-range',
      reason: `Measured ADC ${dConv.toFixed(4)} outside calibration range [${calMin.toFixed(4)}, ${calMax.toFixed(4)}].`,
    };
  }
  const solveT = (val, c) => brentRoot((t) => polyval(c, t) - val, tMin - 5, tMax + 5);
  const tEst = solveT(dConv, coeffs);
  if (tEst === null) {
    return {
      vial: options.vial || null,
      formulation: name,
      measured: dConv,
      status: 'failed',
      reason: `Could not bracket root for ADC = ${dConv.toFixed(4)}.`,
    };
  }

  const rng = createRng(seed);
  const tSamples = [];
  const resSigma = Math.max(residual, 1e-9);
  for (let s = 0; s < mcSamples; s += 1) {
    const vp = vals.map((v, i) => v + rng.normal() * uncs[i]);
    const mp = dConv + rng.normal() * resSigma;
    const cp = polyfit(temps, vp, degree);
    const t2 = solveT(mp, cp);
    if (t2 !== null && Number.isFinite(t2)) {
      tSamples.push(t2);
    }
  }
  if (tSamples.length < 10) {
    return {
      vial: options.vial || null,
      formulation: name,
      measured: dConv,
      status: 'failed',
      reason: 'Monte Carlo uncertainty estimation failed.',
    };
  }
  const meanT = tSamples.reduce((a, b) => a + b, 0) / tSamples.length;
  const varT = tSamples.reduce((acc, v) => acc + (v - meanT) ** 2, 0) / tSamples.length;
  return {
    vial: options.vial || null,
    formulation: name,
    status: 'ok',
    measured: dConv,
    temperature: tEst,
    temp_unc: Math.sqrt(varT),
    fit_residual: residual,
    poly_degree: degree,
    t_range: [tMin, tMax],
    coeffs,
  };
}

/**
 * Batch-estimate temperatures for all ADC-calibrated vials of a phantom from per-vial ADC stats.
 */
export function estimatePhantomTemperatures(phantomId, vialAdcRows, options = {}) {
  const vialMap = buildVialMap(phantomId, 'ADC');
  const matchedRows = vialAdcRows.filter((row) => {
    const key = String(row.vial).toUpperCase();
    return Boolean(vialMap[key]) && Number.isFinite(row.mean);
  });
  // Detect one unit scale factor for the entire ADC series (never per-vial).
  const unitInfo = options.unitInfo || detectAdcUnit(matchedRows.map((r) => r.mean));
  const estimates = [];
  for (const row of matchedRows) {
    const vialKey = String(row.vial).toUpperCase();
    const formulation = vialMap[vialKey];
    estimates.push(
      estimateTemperature(formulation, row.mean, {
        ...options,
        vial: vialKey,
        scaleTo1e3: unitInfo.scaleTo1e3,
      }),
    );
  }
  const valid = estimates.filter(
    (e) => e.status === 'ok' && Number.isFinite(e.temperature) && Number.isFinite(e.temp_unc) && e.temp_unc > 0,
  );
  let consensus = null;
  if (valid.length > 0) {
    let wSum = 0;
    let wtSum = 0;
    for (const e of valid) {
      const w = 1 / (e.temp_unc * e.temp_unc);
      wSum += w;
      wtSum += w * e.temperature;
    }
    consensus = {
      weightedMeanC: wtSum / wSum,
      uncertaintyC: Math.sqrt(1 / wSum),
      nVials: valid.length,
    };
  }
  return {
    estimates,
    consensus,
    detectedUnit: unitInfo.unit,
    scaleTo1e3: unitInfo.scaleTo1e3,
  };
}

/**
 * Run all table-level PhantomKit analytics (T1 IR fits, T2 MESE fits, ADC temperature calibration)
 * in pure JS with the exact same JSON contract as phantomkit_analytics.py in Pyodide.
 */
export function runJsAnalytics(payload) {
  const { phantom, ir, te, adc } = payload;
  const t1Fits = ir && ir.times?.length >= 3 ? fitT1InversionRecovery(ir.times, ir.vials) : [];
  const t1FitsMedian =
    ir && ir.times?.length >= 3
      ? fitT1InversionRecovery(
          ir.times,
          ir.vials.map((v) => ({ ...v, means: v.medians || v.means })),
        )
      : [];
  const t2Fits = te && te.times?.length >= 2 ? fitT2SpinEcho(te.times, te.vials) : [];
  const t2FitsMedian =
    te && te.times?.length >= 2
      ? fitT2SpinEcho(
          te.times,
          te.vials.map((v) => ({ ...v, means: v.medians || v.means })),
        )
      : [];
  const temperature = adc && adc.vials?.length ? estimatePhantomTemperatures(phantom, adc.vials) : { estimates: [], consensus: null };
  return {
    engine: 'js',
    t1Fits,
    t1FitsMedian,
    t2Fits,
    t2FitsMedian,
    temperature,
  };
}
