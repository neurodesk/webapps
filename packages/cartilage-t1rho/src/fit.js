/**
 * Multi-bracket variable-projection mono-exponential relaxometry solvers
 * for articular cartilage T1rho (spin-lock) and T2 (multi-echo) MRI.
 *
 * Models:
 *   - mono_nls:        S(t) = S0 * exp(-t / T),       S0 >= 0, T in [minTimeMs, maxTimeMs]
 *   - mono_offset_nls: S(t) = S0 * exp(-t / T) + C,   S0 >= 0, C >= 0, T in [minTimeMs, maxTimeMs]
 *   - mono_loglinear:  ln(S(t)) = ln(S0) - t / T,     ordinary least squares on positive samples
 */

const BRENT_GOLD = 0.3819660112501051; // (3 - sqrt(5)) / 2
const GRID_POINTS = 48;
const BOUNDARY_REL_MARGIN = 1e-5;
const ZERO_AMP_REL_TOL = 1e-12;
const MIN_EXP_ENERGY = 1e-300;
const MIN_SST_REL_TOL = 1e-24;
const MAX_FLOAT32 = 3.4028234663852886e38;
const LOG_MAX_FLOAT32 = Math.log(MAX_FLOAT32);
const DECIMAL_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export const FIT_STATUS = Object.freeze({
  OUTSIDE: 0,
  VALID: 1,
  LOW_R2: 2,
  BOUNDARY_CLAMPED: 3,
  FAILED: 4,
});

/**
 * Parse and validate spin-lock or echo times (ms).
 * Accepts an array of numbers or a comma/whitespace-separated string.
 */
export function parseRelaxationTimes(input) {
  let raw;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error("Spin-lock / echo times (ms) are required.");
    }
    const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
    raw = tokens.map((tok, idx) => {
      if (!DECIMAL_NUMBER_RE.test(tok)) {
        throw new Error(`Time point ${idx + 1} ('${tok}') is not a valid decimal number in ms.`);
      }
      return Number(tok);
    });
  } else if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    raw = Array.from(input, Number);
  } else {
    throw new Error("Relaxation times must be an array or comma-separated string of milliseconds.");
  }
  if (raw.length < 2) {
    throw new Error(`At least 2 time points are required; received ${raw.length}.`);
  }
  for (let i = 0; i < raw.length; i += 1) {
    if (!Number.isFinite(raw[i]) || raw[i] < 0) {
      throw new Error(`Time point ${i + 1} must be a finite non-negative number in ms.`);
    }
  }
  const order = raw.map((t, idx) => ({ t, idx })).sort((a, b) => a.t - b.t);
  for (let i = 1; i < order.length; i += 1) {
    if (order[i].t - order[i - 1].t <= 1e-12) {
      throw new Error(`Duplicate relaxation time detected (${order[i].t} ms). All times must be distinct.`);
    }
  }
  return {
    rawTimes: raw,
    sortedTimes: Float64Array.from(order, (o) => o.t),
    sortOrder: Int32Array.from(order, (o) => o.idx),
  };
}

/**
 * Compute signal-space R^2 = 1 - SSE / SST for a fitted curve.
 */
export function computeSignalR2(y, yhat) {
  const m = y.length;
  let mean = 0;
  for (let i = 0; i < m; i += 1) mean += y[i];
  mean /= m;
  let ssTot = 0;
  let ssRes = 0;
  let maxAbs = 0;
  for (let i = 0; i < m; i += 1) {
    const av = Math.abs(y[i]);
    if (av > maxAbs) maxAbs = av;
    const dt = y[i] - mean;
    const dr = y[i] - yhat[i];
    ssTot += dt * dt;
    ssRes += dr * dr;
  }
  const tol = MIN_SST_REL_TOL * maxAbs * maxAbs;
  if (!(maxAbs > 0) || ssTot <= tol || !Number.isFinite(ssRes)) {
    return { r2: 0, sse: ssRes, ssTot, degenerateVariance: true };
  }
  return { r2: 1 - ssRes / ssTot, sse: ssRes, ssTot, degenerateVariance: false };
}

/**
 * Exact closed-form 1D variable projection for S(t) = S0_shift * exp(-(t - t0) / T)
 * where dt[i] = t[i] - t0 >= 0.
 */
function projectMono2(dt, y, T, eBuf) {
  const m = dt.length;
  const invT = 1 / T;
  let sumEE = 0;
  let sumYE = 0;
  for (let i = 0; i < m; i += 1) {
    const e = Math.exp(-dt[i] * invT);
    eBuf[i] = e;
    sumEE += e * e;
    sumYE += y[i] * e;
  }
  const s0Shift = sumEE > MIN_EXP_ENERGY && sumYE > 0 ? sumYE / sumEE : 0;
  let sse = 0;
  for (let i = 0; i < m; i += 1) {
    const r = s0Shift * eBuf[i] - y[i];
    sse += r * r;
  }
  return { s0Shift, sse };
}

/**
 * Exact closed-form 2-variable NNLS variable projection for
 * S(t) = S0_shift * exp(-(t - t0) / T) + C, subject to S0_shift >= 0, C >= 0.
 * Uses centered normal equations to avoid catastrophic cancellation when e_i ~ const.
 */
function projectMono3(dt, y, T, eBuf) {
  const m = dt.length;
  const invT = 1 / T;
  let sumE = 0;
  let sumY = 0;
  let sumEE = 0;
  let sumYE = 0;
  for (let i = 0; i < m; i += 1) {
    const e = Math.exp(-dt[i] * invT);
    eBuf[i] = e;
    sumE += e;
    sumY += y[i];
    sumEE += e * e;
    sumYE += y[i] * e;
  }
  const meanE = sumE / m;
  const meanY = sumY / m;

  // Candidate 0: (0, 0)
  let bestS0 = 0;
  let bestC = 0;
  let bestSse = 0;
  for (let i = 0; i < m; i += 1) bestSse += y[i] * y[i];

  const evalCandidate = (s0, c) => {
    if (!(s0 >= 0 && c >= 0 && Number.isFinite(s0) && Number.isFinite(c))) return;
    let sse = 0;
    for (let i = 0; i < m; i += 1) {
      const r = s0 * eBuf[i] + c - y[i];
      sse += r * r;
    }
    if (sse < bestSse) {
      bestSse = sse;
      bestS0 = s0;
      bestC = c;
    }
  };

  // Candidate 1: S0 = 0, C = max(0, meanY)
  if (meanY > 0) evalCandidate(0, meanY);

  // Candidate 2: C = 0, S0 = max(0, sumYE / sumEE)
  if (sumEE > MIN_EXP_ENERGY && sumYE > 0) {
    evalCandidate(sumYE / sumEE, 0);
  }

  // Candidate 3: Unconstrained 2x2 centered solve (equivalent to QR/centered normal eqs)
  let varE = 0;
  let covEY = 0;
  for (let i = 0; i < m; i += 1) {
    const de = eBuf[i] - meanE;
    const dy = y[i] - meanY;
    varE += de * de;
    covEY += de * dy;
  }
  if (varE > MIN_EXP_ENERGY) {
    const s0 = covEY / varE;
    const c = meanY - s0 * meanE;
    if (s0 >= 0 && c >= 0) {
      evalCandidate(s0, c);
    }
  }

  return { s0Shift: bestS0, offset: bestC, sse: bestSse };
}

/**
 * Brent's 1D bounded minimization on [ax, cx] (no derivatives).
 */
function brentMinimize(fn, ax, cx, tol = 1e-11, maxIter = 80) {
  let a = ax < cx ? ax : cx;
  let b = ax < cx ? cx : ax;
  let x = a + BRENT_GOLD * (b - a);
  let w = x;
  let v = x;
  let fx = fn(x);
  let fw = fx;
  let fv = fx;
  let d = 0;
  let e = 0;

  for (let iter = 0; iter < maxIter; iter += 1) {
    const xm = 0.5 * (a + b);
    const tol1 = tol * Math.abs(x) + 1e-14;
    const tol2 = 2 * tol1;
    if (Math.abs(x - xm) <= tol2 - 0.5 * (b - a)) break;

    let useGolden = true;
    let u = x;
    if (Math.abs(e) > tol1) {
      const r = (x - w) * (fx - fv);
      let q = (x - v) * (fx - fw);
      let p = (x - v) * q - (x - w) * r;
      q = 2 * (q - r);
      if (q > 0) p = -p;
      q = Math.abs(q);
      const etemp = e;
      e = d;
      if (Math.abs(p) < Math.abs(0.5 * q * etemp) && p > q * (a - x) && p < q * (b - x)) {
        d = p / q;
        u = x + d;
        if (u - a < tol2 || b - u < tol2) {
          d = xm >= x ? tol1 : -tol1;
        }
        useGolden = false;
      }
    }
    if (useGolden) {
      e = x >= xm ? a - x : b - x;
      d = BRENT_GOLD * e;
    }
    u = Math.abs(d) >= tol1 ? x + d : x + (d >= 0 ? tol1 : -tol1);
    const fu = fn(u);
    if (fu <= fx) {
      if (u >= x) a = x;
      else b = x;
      v = w;
      fv = fw;
      w = x;
      fw = fx;
      x = u;
      fx = fu;
    } else {
      if (u < x) a = u;
      else b = u;
      if (fu <= fw || w === x) {
        v = w;
        fv = fw;
        w = u;
        fw = fu;
      } else if (fu <= fv || v === x || v === w) {
        v = u;
        fv = fu;
      }
    }
  }
  return { x, fx };
}

/**
 * Guarded 2-parameter damped Gauss-Newton / LM polish on (s0Shift, T) in shifted basis.
 * Accepts updates with sse <= bestSse so exact gradient-converged steps are kept.
 */
function polishMono2(dt, y, s0Init, tInit, minT, maxT, eBuf) {
  const m = dt.length;
  let s0 = Math.max(0, s0Init);
  let T = Math.min(maxT, Math.max(minT, tInit));
  let best = projectMono2(dt, y, T, eBuf);
  s0 = best.s0Shift;
  let bestSse = best.sse;
  let lambda = 1e-6;

  for (let iter = 0; iter < 20; iter += 1) {
    const invT = 1 / T;
    const invT2 = invT * invT;
    let j00 = 0;
    let j01 = 0;
    let j11 = 0;
    let g0 = 0;
    let g1 = 0;
    for (let i = 0; i < m; i += 1) {
      const e = Math.exp(-dt[i] * invT);
      const r = s0 * e - y[i];
      const dS0 = e;
      const dT = s0 * e * dt[i] * invT2;
      j00 += dS0 * dS0;
      j01 += dS0 * dT;
      j11 += dT * dT;
      g0 += dS0 * r;
      g1 += dT * r;
    }
    const a00 = j00 + lambda * Math.max(j00, 1e-12);
    const a11 = j11 + lambda * Math.max(j11, 1e-12);
    const det = a00 * a11 - j01 * j01;
    if (!Number.isFinite(det) || Math.abs(det) <= 1e-30) {
      lambda *= 10;
      if (lambda > 1e10) break;
      continue;
    }
    const ds0 = -(a11 * g0 - j01 * g1) / det;
    const dT = -(-j01 * g0 + a00 * g1) / det;
    const candT = Math.min(maxT, Math.max(minT, T + dT));
    const candS0 = Math.max(0, s0 + ds0);
    let candSse = 0;
    const cInvT = 1 / candT;
    for (let i = 0; i < m; i += 1) {
      const r = candS0 * Math.exp(-dt[i] * cInvT) - y[i];
      candSse += r * r;
    }
    // Also check exact projected s0 at candT
    const proj = projectMono2(dt, y, candT, eBuf);
    const useProj = proj.sse <= candSse;
    const stepSse = useProj ? proj.sse : candSse;
    const stepS0 = useProj ? proj.s0Shift : candS0;

    if (stepSse <= bestSse) {
      const relStep = Math.abs(candT - T) / Math.max(T, 1e-12);
      const relImpr = (bestSse - stepSse) / Math.max(bestSse, 1e-30);
      T = candT;
      s0 = stepS0;
      bestSse = stepSse;
      lambda = Math.max(lambda * 0.25, 1e-12);
      if (relStep < 1e-13 && relImpr < 1e-15) break;
    } else {
      lambda *= 10;
      if (lambda > 1e10) break;
    }
  }
  return { s0Shift: s0, T, sse: bestSse };
}

/**
 * Guarded 3-parameter damped Gauss-Newton / LM polish on (s0Shift, T, C) in shifted basis.
 */
function polishMono3(dt, y, s0Init, tInit, cInit, minT, maxT, eBuf) {
  const m = dt.length;
  let T = Math.min(maxT, Math.max(minT, tInit));
  const initProj = projectMono3(dt, y, T, eBuf);
  let s0 = initProj.s0Shift;
  let c = initProj.offset;
  let bestSse = initProj.sse;
  if (Number.isFinite(s0Init) && Number.isFinite(cInit) && s0Init >= 0 && cInit >= 0) {
    let rawSse = 0;
    const invT = 1 / T;
    for (let i = 0; i < m; i += 1) {
      const r = s0Init * Math.exp(-dt[i] * invT) + cInit - y[i];
      rawSse += r * r;
    }
    if (rawSse < bestSse) {
      s0 = s0Init;
      c = cInit;
      bestSse = rawSse;
    }
  }
  let lambda = 1e-6;

  for (let iter = 0; iter < 25; iter += 1) {
    const invT = 1 / T;
    const invT2 = invT * invT;
    let h00 = 0, h01 = 0, h02 = 0, h11 = 0, h12 = 0, h22 = 0;
    let g0 = 0, g1 = 0, g2 = 0;
    for (let i = 0; i < m; i += 1) {
      const e = Math.exp(-dt[i] * invT);
      const r = s0 * e + c - y[i];
      const j0 = e;
      const j1 = s0 * e * dt[i] * invT2;
      const j2 = 1;
      h00 += j0 * j0;
      h01 += j0 * j1;
      h02 += j0 * j2;
      h11 += j1 * j1;
      h12 += j1 * j2;
      h22 += j2 * j2;
      g0 += j0 * r;
      g1 += j1 * r;
      g2 += j2 * r;
    }
    const a00 = h00 + lambda * Math.max(h00, 1e-12);
    const a11 = h11 + lambda * Math.max(h11, 1e-12);
    const a22 = h22 + lambda * Math.max(h22, 1e-12);

    // 3x3 symmetric solve via cofactor expansion
    const c00 = a11 * a22 - h12 * h12;
    const c01 = -(h01 * a22 - h12 * h02);
    const c02 = h01 * h12 - a11 * h02;
    const c11 = a00 * a22 - h02 * h02;
    const c12 = -(a00 * h12 - h01 * h02);
    const c22 = a00 * a11 - h01 * h01;
    const det = a00 * c00 + h01 * c01 + h02 * c02;
    if (!Number.isFinite(det) || Math.abs(det) <= 1e-30) {
      lambda *= 10;
      if (lambda > 1e10) break;
      continue;
    }
    const ds0 = -(c00 * g0 + c01 * g1 + c02 * g2) / det;
    const dT = -(c01 * g0 + c11 * g1 + c12 * g2) / det;
    const dc = -(c02 * g0 + c12 * g1 + c22 * g2) / det;

    const candT = Math.min(maxT, Math.max(minT, T + dT));
    const candS0 = Math.max(0, s0 + ds0);
    const candC = Math.max(0, c + dc);
    let candSse = 0;
    const cInvT = 1 / candT;
    for (let i = 0; i < m; i += 1) {
      const r = candS0 * Math.exp(-dt[i] * cInvT) + candC - y[i];
      candSse += r * r;
    }
    const proj = projectMono3(dt, y, candT, eBuf);
    const useProj = proj.sse <= candSse;
    const stepSse = useProj ? proj.sse : candSse;
    const stepS0 = useProj ? proj.s0Shift : candS0;
    const stepC = useProj ? proj.offset : candC;

    if (stepSse <= bestSse) {
      const relStep = Math.abs(candT - T) / Math.max(T, 1e-12);
      const relImpr = (bestSse - stepSse) / Math.max(bestSse, 1e-30);
      T = candT;
      s0 = stepS0;
      c = stepC;
      bestSse = stepSse;
      lambda = Math.max(lambda * 0.25, 1e-12);
      if (relStep < 1e-13 && relImpr < 1e-15) break;
    } else {
      lambda *= 10;
      if (lambda > 1e10) break;
    }
  }
  return { s0Shift: s0, T, offset: c, sse: bestSse };
}

/**
 * Multi-bracket 1D search over log-spaced grid + optional extra seeds.
 * Refines EVERY detected local-minimum bracket and explicitly checks both endpoints.
 */
function searchMultiBracket(gridT, evalSse, extraSeeds) {
  const n = gridT.length;
  const gridSse = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    gridSse[i] = evalSse(gridT[i]);
  }

  let bestT = gridT[0];
  let bestSse = gridSse[0];
  for (let i = 1; i < n; i += 1) {
    if (gridSse[i] < bestSse) {
      bestSse = gridSse[i];
      bestT = gridT[i];
    }
  }

  // Refine every interior local minimum (and flat-valley edges)
  const minT = gridT[0];
  const maxT = gridT[n - 1];
  for (let i = 1; i < n - 1; i += 1) {
    if (gridSse[i] <= gridSse[i - 1] && gridSse[i] <= gridSse[i + 1]) {
      const res = brentMinimize(evalSse, gridT[i - 1], gridT[i + 1]);
      if (res.fx < bestSse) {
        bestSse = res.fx;
        bestT = res.x;
      }
    }
  }
  // Refine boundary intervals [gridT[0], gridT[1]] and [gridT[n-2], gridT[n-1]]
  for (const [lo, hi] of [
    [gridT[0], gridT[1]],
    [gridT[n - 2], gridT[n - 1]],
  ]) {
    const res = brentMinimize(evalSse, lo, hi);
    if (res.fx < bestSse) {
      bestSse = res.fx;
      bestT = res.x;
    }
  }

  // Also test any extra seeds (e.g. log-linear estimate) with a tight bracket
  if (extraSeeds && extraSeeds.length > 0) {
    for (const seed of extraSeeds) {
      if (!Number.isFinite(seed) || seed < minT || seed > maxT) continue;
      const lo = Math.max(minT, seed * 0.75);
      const hi = Math.min(maxT, seed * 1.33);
      const sVal = evalSse(seed);
      if (sVal < bestSse) {
        bestSse = sVal;
        bestT = seed;
      }
      if (hi > lo) {
        const res = brentMinimize(evalSse, lo, hi);
        if (res.fx < bestSse) {
          bestSse = res.fx;
          bestT = res.x;
        }
      }
    }
  }

  // Explicitly evaluate both endpoints
  for (const endT of [minT, maxT]) {
    const endSse = evalSse(endT);
    if (endSse < bestSse) {
      bestSse = endSse;
      bestT = endT;
    }
  }

  return { T: bestT, sse: bestSse };
}

/**
 * Compute log-linear OLS estimate on strictly positive samples.
 */
function logLinearEstimate(times, y) {
  const m = times.length;
  let count = 0;
  let sumT = 0;
  let sumL = 0;
  for (let i = 0; i < m; i += 1) {
    if (y[i] > 0 && Number.isFinite(y[i])) {
      count += 1;
      sumT += times[i];
      sumL += Math.log(y[i]);
    }
  }
  if (count < 2) {
    return { ok: false, fittedCount: count, skippedNonPositive: m - count };
  }
  const meanT = sumT / count;
  const meanL = sumL / count;
  let sTT = 0;
  let sTL = 0;
  for (let i = 0; i < m; i += 1) {
    if (y[i] > 0 && Number.isFinite(y[i])) {
      const dt = times[i] - meanT;
      const dl = Math.log(y[i]) - meanL;
      sTT += dt * dt;
      sTL += dt * dl;
    }
  }
  if (sTT <= 1e-24) {
    return { ok: false, fittedCount: count, skippedNonPositive: m - count };
  }
  const slope = sTL / sTT;
  const intercept = meanL - slope * meanT;
  if (!(slope < 0) || !Number.isFinite(slope) || !Number.isFinite(intercept)) {
    return { ok: false, fittedCount: count, skippedNonPositive: m - count };
  }
  const T = -1 / slope;
  const s0 = Math.exp(intercept);
  if (!Number.isFinite(T) || !Number.isFinite(s0) || !(T > 0) || !(s0 > 0)) {
    return { ok: false, fittedCount: count, skippedNonPositive: m - count };
  }
  return { ok: true, T, s0, fittedCount: count, skippedNonPositive: m - count };
}

/**
 * Create a reusable workspace for fitting thousands of voxels with zero per-voxel allocations.
 */
export function createFitterWorkspace(timesMs, options = {}) {
  const model = options.model ?? "mono_nls";
  const minTimeMs = options.minTimeMs ?? 1;
  const maxTimeMs = options.maxTimeMs ?? 250;
  const r2Threshold = options.r2Threshold ?? 0.7;

  if (!["mono_nls", "mono_offset_nls", "mono_loglinear"].includes(model)) {
    throw new Error(`Unsupported relaxation model: ${model}`);
  }
  if (!Number.isFinite(minTimeMs) || !(minTimeMs > 0)) {
    throw new Error("minTimeMs must be a finite positive number.");
  }
  if (!Number.isFinite(maxTimeMs) || !(maxTimeMs > minTimeMs)) {
    throw new Error("maxTimeMs must be greater than minTimeMs.");
  }
  if (!Number.isFinite(r2Threshold) || r2Threshold < 0 || r2Threshold > 1) {
    throw new Error("r2Threshold must be in [0, 1].");
  }

  const m = timesMs.length;
  const minPoints = model === "mono_offset_nls" ? 4 : 3;
  if (m < minPoints) {
    throw new Error(
      `Model '${model}' requires at least ${minPoints} fitted time points (received ${m}).`
    );
  }

  const t0 = timesMs[0];
  const dt = new Float64Array(m);
  for (let i = 0; i < m; i += 1) dt[i] = timesMs[i] - t0;

  const gridT = new Float64Array(GRID_POINTS);
  const logMin = Math.log(minTimeMs);
  const logMax = Math.log(maxTimeMs);
  for (let i = 0; i < GRID_POINTS; i += 1) {
    gridT[i] = Math.exp(logMin + ((logMax - logMin) * i) / (GRID_POINTS - 1));
  }
  gridT[0] = minTimeMs;
  gridT[GRID_POINTS - 1] = maxTimeMs;

  return {
    model,
    timesMs: Float64Array.from(timesMs),
    t0,
    dt,
    minTimeMs,
    maxTimeMs,
    r2Threshold,
    gridT,
    eBuf: new Float64Array(m),
    yhatBuf: new Float64Array(m),
  };
}

/**
 * Fit a single voxel decay curve (already sorted to match ws.timesMs).
 */
export function fitVoxelCurve(y, ws) {
  const { model, timesMs, t0, dt, minTimeMs, maxTimeMs, r2Threshold, gridT, eBuf, yhatBuf } = ws;
  const m = timesMs.length;

  // Validate finite inputs and signal scale
  let maxAbs = 0;
  let maxVal = -Infinity;
  let minVal = Infinity;
  let meanVal = 0;
  for (let i = 0; i < m; i += 1) {
    const v = y[i];
    if (!Number.isFinite(v)) {
      return {
        status: FIT_STATUS.FAILED,
        timeMs: NaN,
        ratePerSec: NaN,
        s0: NaN,
        offset: model === "mono_offset_nls" ? NaN : 0,
        r2: 0,
        sse: NaN,
        boundaryClamped: false,
        skippedNonPositive: 0,
      };
    }
    const av = Math.abs(v);
    if (av > maxAbs) maxAbs = av;
    if (v > maxVal) maxVal = v;
    if (v < minVal) minVal = v;
    meanVal += v;
  }
  meanVal /= m;

  // Unidentifiable flat / zero-variance or non-positive signal (purely scale-relative)
  let ssTot = 0;
  for (let i = 0; i < m; i += 1) {
    const d = y[i] - meanVal;
    ssTot += d * d;
  }
  if (!(maxVal > 0) || !(maxAbs > 0) || ssTot <= MIN_SST_REL_TOL * maxAbs * maxAbs) {
    return {
      status: FIT_STATUS.FAILED,
      timeMs: NaN,
      ratePerSec: NaN,
      s0: NaN,
      offset: model === "mono_offset_nls" ? NaN : 0,
      r2: 0,
      sse: ssTot,
      boundaryClamped: false,
      skippedNonPositive: 0,
    };
  }

  let T = NaN;
  let s0 = NaN;
  let offset = 0;
  let skippedNonPositive = 0;

  if (model === "mono_loglinear") {
    const ll = logLinearEstimate(timesMs, y);
    skippedNonPositive = ll.skippedNonPositive;
    if (!ll.ok || ll.fittedCount < 3 || !(ll.s0 <= MAX_FLOAT32)) {
      return {
        status: FIT_STATUS.FAILED,
        timeMs: NaN,
        ratePerSec: NaN,
        s0: NaN,
        offset: 0,
        r2: 0,
        sse: NaN,
        boundaryClamped: false,
        skippedNonPositive,
      };
    }
    T = ll.T;
    s0 = ll.s0;
    const clamped =
      T <= minTimeMs * (1 + BOUNDARY_REL_MARGIN) || T >= maxTimeMs * (1 - BOUNDARY_REL_MARGIN);
    const invT = 1 / T;
    for (let i = 0; i < m; i += 1) yhatBuf[i] = s0 * Math.exp(-timesMs[i] * invT);
    const { r2, sse } = computeSignalR2(y, yhatBuf);
    if (clamped) {
      return {
        status: FIT_STATUS.BOUNDARY_CLAMPED,
        timeMs: T,
        ratePerSec: 1000 / T,
        s0,
        offset: 0,
        r2,
        sse,
        boundaryClamped: true,
        skippedNonPositive,
      };
    }
    const status = r2 >= r2Threshold ? FIT_STATUS.VALID : FIT_STATUS.LOW_R2;
    return {
      status,
      timeMs: T,
      ratePerSec: 1000 / T,
      s0,
      offset: 0,
      r2,
      sse,
      boundaryClamped: false,
      skippedNonPositive,
    };
  }

  if (model === "mono_nls") {
    const ll = logLinearEstimate(timesMs, y);
    const seeds = ll.ok ? [Math.min(maxTimeMs, Math.max(minTimeMs, ll.T))] : [];
    const evalSse = (candT) => projectMono2(dt, y, candT, eBuf).sse;
    const searched = searchMultiBracket(gridT, evalSse, seeds);
    const initProj = projectMono2(dt, y, searched.T, eBuf);
    const polished = polishMono2(dt, y, initProj.s0Shift, searched.T, minTimeMs, maxTimeMs, eBuf);

    // Retain whichever has lower SSE (polish vs pure projection at searched.T)
    const usePolished = polished.sse <= searched.sse;
    T = usePolished ? polished.T : searched.T;
    const s0Shift = usePolished ? polished.s0Shift : initProj.s0Shift;
    const invT = 1 / T;

    // Recover S0 in log space and enforce Float32 representability so extreme extrapolations never abort export
    const logS0 = s0Shift > 0 ? Math.log(s0Shift) + t0 * invT : -Infinity;
    s0 = logS0 <= LOG_MAX_FLOAT32 ? Math.exp(logS0) : Infinity;
    for (let i = 0; i < m; i += 1) yhatBuf[i] = s0Shift * Math.exp(-dt[i] * invT);
    const { r2, sse } = computeSignalR2(y, yhatBuf);

    if (
      !Number.isFinite(T) ||
      !Number.isFinite(s0) ||
      !(s0 <= MAX_FLOAT32) ||
      !(s0Shift > ZERO_AMP_REL_TOL * maxAbs)
    ) {
      return {
        status: FIT_STATUS.FAILED,
        timeMs: NaN,
        ratePerSec: NaN,
        s0: NaN,
        offset: 0,
        r2,
        sse,
        boundaryClamped: false,
        skippedNonPositive: 0,
      };
    }

    const clamped =
      T <= minTimeMs * (1 + BOUNDARY_REL_MARGIN) || T >= maxTimeMs * (1 - BOUNDARY_REL_MARGIN);
    const status = clamped
      ? FIT_STATUS.BOUNDARY_CLAMPED
      : r2 >= r2Threshold
        ? FIT_STATUS.VALID
        : FIT_STATUS.LOW_R2;
    return {
      status,
      timeMs: T,
      ratePerSec: 1000 / T,
      s0,
      offset: 0,
      r2,
      sse,
      boundaryClamped: clamped,
      skippedNonPositive: 0,
    };
  }

  // model === "mono_offset_nls"
  const ll = logLinearEstimate(timesMs, y);
  const seeds = ll.ok ? [Math.min(maxTimeMs, Math.max(minTimeMs, ll.T))] : [];
  const evalSse = (candT) => projectMono3(dt, y, candT, eBuf).sse;
  const searched = searchMultiBracket(gridT, evalSse, seeds);
  const initProj = projectMono3(dt, y, searched.T, eBuf);
  const polished = polishMono3(
    dt,
    y,
    initProj.s0Shift,
    searched.T,
    initProj.offset,
    minTimeMs,
    maxTimeMs,
    eBuf
  );

  const usePolished = polished.sse <= searched.sse;
  T = usePolished ? polished.T : searched.T;
  const s0Shift = usePolished ? polished.s0Shift : initProj.s0Shift;
  offset = usePolished ? polished.offset : initProj.offset;
  const invT = 1 / T;

  const logS0 = s0Shift > 0 ? Math.log(s0Shift) + t0 * invT : -Infinity;
  s0 = logS0 <= LOG_MAX_FLOAT32 ? Math.exp(logS0) : Infinity;
  for (let i = 0; i < m; i += 1) yhatBuf[i] = s0Shift * Math.exp(-dt[i] * invT) + offset;
  const { r2, sse } = computeSignalR2(y, yhatBuf);

  // If the constant model S0=0, C=mean(y) explains the data just as well, or S0 overflows Float32, reject cleanly
  if (
    !Number.isFinite(T) ||
    !Number.isFinite(s0) ||
    !(s0 <= MAX_FLOAT32) ||
    !Number.isFinite(offset) ||
    !(offset <= MAX_FLOAT32) ||
    !(s0Shift > ZERO_AMP_REL_TOL * maxAbs)
  ) {
    return {
      status: FIT_STATUS.FAILED,
      timeMs: NaN,
      ratePerSec: NaN,
      s0: NaN,
      offset,
      r2,
      sse,
      boundaryClamped: false,
      skippedNonPositive: 0,
    };
  }

  const clamped =
    T <= minTimeMs * (1 + BOUNDARY_REL_MARGIN) || T >= maxTimeMs * (1 - BOUNDARY_REL_MARGIN);
  const status = clamped
    ? FIT_STATUS.BOUNDARY_CLAMPED
    : r2 >= r2Threshold
      ? FIT_STATUS.VALID
      : FIT_STATUS.LOW_R2;
  return {
    status,
    timeMs: T,
    ratePerSec: 1000 / T,
    s0,
    offset,
    r2,
    sse,
    boundaryClamped: clamped,
    skippedNonPositive: 0,
  };
}
