/**
 * Multi-echo GRE R2* fitting kernels:
 *  - mono_exp:    S(t)   = S0 * exp(-R2* * t)                               (2-param VarPro)
 *  - sqexp:       S(t)^2 = S0^2 * exp(-2 * R2* * t) + eta                   (3-param VarPro + centered 2-NNLS; Feng et al. 2013)
 *  - offset:      S(t)   = S0 * exp(-R2* * t) + C                           (3-param VarPro + centered 2-NNLS; Wood et al. 2005)
 *  - truncation:  R^2-guided tail truncation + mono_exp with slow-decay guard (inspired by He et al. 2013)
 *  - wls_loglin:  y^2-weighted centered log-linear regression with exact bound refit
 */

export const R2STAR_MODELS = Object.freeze([
  "mono_exp",
  "sqexp",
  "offset",
  "truncation",
  "wls_loglin",
]);

const INV_PHI = 0.5 * (3 - Math.sqrt(5)); // ~0.3819660112501051
const GRID_NODES = 64;
const GRID_R_MIN = 0.25;

/**
 * Parse echo times (ms) from an array or comma/whitespace-separated string.
 * Never sorts input values because permuting echo times without permuting frames corrupts fits.
 */
const DECIMAL_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseEchoTimesMs(input) {
  let raw;
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    raw = Array.from(input, Number);
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error("Echo times (ms) are required.");
    }
    if (/[,;]\s*[,;]/.test(trimmed) || /^[,;]|[,;]$/.test(trimmed)) {
      throw new Error("Echo times list contains an empty entry.");
    }
    const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
    raw = tokens.map((tok) => {
      if (!DECIMAL_NUM_RE.test(tok)) {
        throw new Error(`Invalid echo time token "${tok}".`);
      }
      const v = Number(tok);
      if (!Number.isFinite(v)) {
        throw new Error(`Invalid echo time token "${tok}".`);
      }
      return v;
    });
  } else {
    throw new Error("Echo times (ms) must be an array or comma-separated string.");
  }
  const out = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (!Number.isFinite(v) || v <= 0) {
      throw new Error(`Echo time #${i + 1} (${v}) must be finite and strictly positive (ms).`);
    }
    if (i > 0 && v <= out[i - 1]) {
      throw new Error(
        `Echo times must be strictly increasing (TE[${i + 1}]=${v} ms <= TE[${i}]=${out[i - 1]} ms).`
      );
    }
    out[i] = v;
  }
  return out;
}

export function validateEchoTimes(echoTimesMs, model, expectedFrames = null) {
  if (!R2STAR_MODELS.includes(model)) {
    throw new Error(`Unknown R2* fitting model "${model}".`);
  }
  const tes = parseEchoTimesMs(echoTimesMs);
  if (expectedFrames !== null && tes.length !== expectedFrames) {
    throw new Error(
      `Echo times count (${tes.length}) does not match 4D image frame count (${expectedFrames}).`
    );
  }
  const minRequired = model === "sqexp" || model === "offset" ? 4 : 3;
  if (tes.length < minRequired) {
    throw new Error(
      `Model "${model}" requires at least ${minRequired} echoes (got ${tes.length}).`
    );
  }
  const maxTeMs = tes[tes.length - 1];
  if (maxTeMs < 0.5) {
    throw new Error(
      `Largest echo time is ${maxTeMs} ms (< 0.5 ms), which looks like seconds rather than milliseconds. Enter echo times in milliseconds (e.g. ${(tes[0] * 1000).toPrecision(3)}–${(maxTeMs * 1000).toPrecision(3)} ms).`
    );
  }
  return tes;
}

/**
 * Centered 2-variable NNLS: minimize ||a * e + b * 1 - y||^2 subject to a >= 0, b >= 0.
 * When e is constant (R = 0), uses deterministic convention a = max(0, mean(y)), b = 0.
 */
export function solveCentered2Nnls(e, y, n) {
  let eSum = 0;
  let ySum = 0;
  let yy = 0;
  for (let k = 0; k < n; k += 1) {
    eSum += e[k];
    ySum += y[k];
    yy += y[k] * y[k];
  }
  const eMean = eSum / n;
  const yMean = ySum / n;

  let de2 = 0;
  let dey = 0;
  let ee = 0;
  let ey = 0;
  for (let k = 0; k < n; k += 1) {
    const de = e[k] - eMean;
    de2 += de * de;
    dey += de * (y[k] - yMean);
    ee += e[k] * e[k];
    ey += e[k] * y[k];
  }

  // Degenerate constant basis (R = 0): e_k === 1, assign all constant energy to a and set b = 0
  if (de2 <= 1e-30 * n) {
    const a0 = yMean > 0 ? yMean : 0;
    let sse0 = 0;
    for (let k = 0; k < n; k += 1) {
      const r = a0 - y[k];
      sse0 += r * r;
    }
    return { sse: sse0, a: a0, b: 0 };
  }

  let bestSse = yy;
  let bestA = 0;
  let bestB = 0;

  // Branch 1: Both free (a >= 0, b >= 0) via centered normal equations
  const aFree = dey / de2;
  const bFree = yMean - aFree * eMean;
  if (aFree >= 0 && bFree >= 0) {
    let sse = 0;
    for (let k = 0; k < n; k += 1) {
      const r = aFree * e[k] + bFree - y[k];
      sse += r * r;
    }
    if (sse < bestSse) {
      bestSse = sse;
      bestA = aFree;
      bestB = bFree;
    }
  }

  // Branch 2: b = 0, a >= 0
  if (ee > 0) {
    const aOnly = ey > 0 ? ey / ee : 0;
    let sse = 0;
    for (let k = 0; k < n; k += 1) {
      const r = aOnly * e[k] - y[k];
      sse += r * r;
    }
    if (sse < bestSse) {
      bestSse = sse;
      bestA = aOnly;
      bestB = 0;
    }
  }

  // Branch 3: a = 0, b >= 0
  const bOnly = yMean > 0 ? yMean : 0;
  {
    let sse = 0;
    for (let k = 0; k < n; k += 1) {
      const r = bOnly - y[k];
      sse += r * r;
    }
    if (sse < bestSse) {
      bestSse = sse;
      bestA = 0;
      bestB = bOnly;
    }
  }

  return { sse: bestSse, a: bestA, b: bestB };
}

/**
 * Brent's bounded 1D minimization on [ax, bx].
 */
function brentMinimize(fn, ax, bx, xatol = 1e-11, maxIter = 100) {
  let a = ax;
  let b = bx;
  let x = a + INV_PHI * (b - a);
  let w = x;
  let v = x;
  let fx = fn(x);
  let fw = fx;
  let fv = fx;
  let d = 0;
  let e = 0;

  for (let iter = 0; iter < maxIter; iter += 1) {
    const xm = 0.5 * (a + b);
    const tol1 = 1e-12 * Math.abs(x) + xatol * 0.5;
    const tol2 = 2 * tol1;
    if (Math.abs(x - xm) <= tol2 - 0.5 * (b - a)) {
      break;
    }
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
          d = xm - x >= 0 ? tol1 : -tol1;
        }
        useGolden = false;
      }
    }
    if (useGolden) {
      e = x >= xm ? a - x : b - x;
      d = INV_PHI * e;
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
 * Build reusable 64-node hybrid grid [0, logspace(0.25, r2MaxS1, 63)].
 */
export function buildVarProGrid(r2MaxS1) {
  const grid = new Float64Array(GRID_NODES);
  grid[0] = 0;
  const rLo = Math.min(GRID_R_MIN, r2MaxS1 * 0.01);
  const ratio = Math.pow(r2MaxS1 / rLo, 1 / (GRID_NODES - 2));
  let cur = rLo;
  for (let i = 1; i < GRID_NODES - 1; i += 1) {
    grid[i] = cur;
    cur *= ratio;
  }
  grid[GRID_NODES - 1] = r2MaxS1;
  return grid;
}

/**
 * Scale-invariant 1D Variable Projection fit for mono_exp, offset, or sqexp.
 * Reusable scratch buffers (`eBuf`, `zBuf`, `gVals`) avoid per-voxel GC churn.
 */
export function fitVarProCurve(tSec, y, n, mode, r2MaxS1, grid, scratch = null) {
  let yMax = 0;
  for (let k = 0; k < n; k += 1) {
    if (y[k] > yMax) yMax = y[k];
  }
  if (!(yMax > 0)) {
    return { r2star: 0, s0: 0, noiseFloor: 0, sseNorm: 0 };
  }

  const isSq = mode === "sqexp";
  const isMono = mode === "mono_exp";
  const eBuf = scratch?.eBuf && scratch.eBuf.length >= n ? scratch.eBuf : new Float64Array(n);
  const zBuf = scratch?.zBuf && scratch.zBuf.length >= n ? scratch.zBuf : new Float64Array(n);
  const gVals = scratch?.gVals && scratch.gVals.length >= grid.length ? scratch.gVals : new Float64Array(grid.length);

  const invScale = 1 / yMax;
  let zz = 0;
  for (let k = 0; k < n; k += 1) {
    const yn = y[k] * invScale;
    const z = isSq ? yn * yn : yn;
    zBuf[k] = z;
    zz += z * z;
  }

  const rateFactor = isSq ? 2 : 1;

  function evalR(r) {
    if (isMono) {
      let ee = 0;
      let ez = 0;
      for (let k = 0; k < n; k += 1) {
        const ek = Math.exp(-r * tSec[k]);
        eBuf[k] = ek;
        ee += ek * ek;
        ez += ek * zBuf[k];
      }
      const a = ee > 0 && ez > 0 ? ez / ee : 0;
      let sse = 0;
      for (let k = 0; k < n; k += 1) {
        const d = a * eBuf[k] - zBuf[k];
        sse += d * d;
      }
      return { sse, a, b: 0 };
    }
    for (let k = 0; k < n; k += 1) {
      eBuf[k] = Math.exp(-rateFactor * r * tSec[k]);
    }
    return solveCentered2Nnls(eBuf, zBuf, n);
  }

  function obj(r) {
    return evalR(r).sse;
  }

  // Baseline at R = 0 (deterministic flat decomposition: a = mean(z), b = 0)
  const res0 = evalR(0);
  let bestSse = res0.sse;
  let bestR = 0;
  let bestA = res0.a;
  let bestB = res0.b;
  const tieTol = 1e-14 * Math.max(zz, 1e-30);

  // Evaluate 64-node coarse grid
  gVals[0] = res0.sse;
  let minIdx = 0;
  let minVal = res0.sse;
  for (let i = 1; i < grid.length; i += 1) {
    const v = obj(grid[i]);
    gVals[i] = v;
    if (v < minVal) {
      minVal = v;
      minIdx = i;
    }
  }

  // Refine around global min, every local grid minimum, and endpoints
  const seen = new Uint8Array(grid.length);
  const candIndices = [minIdx, 0, grid.length - 1];
  for (let i = 1; i < grid.length - 1; i += 1) {
    if (gVals[i] <= gVals[i - 1] && gVals[i] <= gVals[i + 1]) {
      candIndices.push(i);
    }
  }

  for (let c = 0; c < candIndices.length; c += 1) {
    const idx = candIndices[c];
    if (seen[idx]) continue;
    seen[idx] = 1;
    const lo = grid[idx > 0 ? idx - 1 : 0];
    const hi = grid[idx < grid.length - 1 ? idx + 1 : grid.length - 1];
    if (!(hi > lo)) continue;
    const br = brentMinimize(obj, lo, hi, 1e-11, 100);
    if (br.fx < bestSse - tieTol) {
      const ev = evalR(br.x);
      if (ev.a > 1e-12) {
        bestSse = ev.sse;
        bestR = br.x;
        bestA = ev.a;
        bestB = ev.b;
      }
    }
  }

  // Micro-polish around best interior solution for tight derivative-free accuracy
  if (bestR > 0 && bestR < r2MaxS1) {
    const span = Math.max(1e-3, bestR * 1e-4);
    const lo = Math.max(0, bestR - span);
    const hi = Math.min(r2MaxS1, bestR + span);
    const br = brentMinimize(obj, lo, hi, 1e-12, 80);
    if (br.fx < bestSse) {
      const ev = evalR(br.x);
      if (ev.a > 1e-12) {
        bestSse = ev.sse;
        bestR = br.x;
        bestA = ev.a;
        bestB = ev.b;
      }
    }
  }

  // Explicitly evaluate upper bound so exact-bound optima win ties cleanly
  const resEnd = evalR(r2MaxS1);
  if (resEnd.a > 1e-12 && resEnd.sse <= bestSse + tieTol && resEnd.sse < res0.sse - tieTol) {
    bestSse = resEnd.sse;
    bestR = r2MaxS1;
    bestA = resEnd.a;
    bestB = resEnd.b;
  }

  if (isSq) {
    return {
      r2star: bestR,
      s0: Math.sqrt(Math.max(0, bestA)) * yMax,
      noiseFloor: Math.sqrt(Math.max(0, bestB)) * yMax,
      sseNorm: bestSse,
    };
  }
  return {
    r2star: bestR,
    s0: bestA * yMax,
    noiseFloor: bestB * yMax,
    sseNorm: bestSse,
  };
}

/**
 * Signal-space R^2 computed consistently across all five models.
 */
export function computeSignalSpaceR2(tSec, y, n, fit, mode) {
  let yMean = 0;
  for (let k = 0; k < n; k += 1) yMean += y[k];
  yMean /= n;
  let sst = 0;
  let sse = 0;
  const r = fit.r2star;
  const s0 = fit.s0;
  const nf = fit.noiseFloor ?? 0;

  if (mode === "sqexp") {
    const a = s0 * s0;
    const eta = nf * nf;
    for (let k = 0; k < n; k += 1) {
      const pred = Math.sqrt(Math.max(0, a * Math.exp(-2 * r * tSec[k]) + eta));
      const dr = y[k] - pred;
      const dt = y[k] - yMean;
      sse += dr * dr;
      sst += dt * dt;
    }
  } else if (mode === "offset") {
    for (let k = 0; k < n; k += 1) {
      const pred = s0 * Math.exp(-r * tSec[k]) + nf;
      const dr = y[k] - pred;
      const dt = y[k] - yMean;
      sse += dr * dr;
      sst += dt * dt;
    }
  } else {
    for (let k = 0; k < n; k += 1) {
      const pred = s0 * Math.exp(-r * tSec[k]);
      const dr = y[k] - pred;
      const dt = y[k] - yMean;
      sse += dr * dr;
      sst += dt * dt;
    }
  }

  if (sst <= 0) {
    return sse <= 1e-24 ? 1 : 0;
  }
  return 1 - sse / sst;
}

/**
 * R^2-guided tail truncation with slow-decay safeguard and full-echo fallback
 * (inspired by He et al., JMRI 2013, 10.1002/jmri.23780).
 *
 * 1. Fit full-echo mono_exp (k = E).
 * 2. If R^2_full >= target OR slow decay (y[E-1] >= 0.5 * y[0]), retain all E echoes.
 * 3. Otherwise step k = E-1 .. minEchoes and select the LARGEST k with R^2(k) >= target.
 * 4. If no k >= minEchoes reaches target, fall back to the full-echo fit (k = E) so
 *    noisy ordinary tissue never collapses to 3 echoes.
 */
export function fitTruncationCurve(tSec, y, n, r2MaxS1, grid, truncationR2Target, minEchoes, scratch = null) {
  const fullFit = fitVarProCurve(tSec, y, n, "mono_exp", r2MaxS1, grid, scratch);
  const fullR2 = computeSignalSpaceR2(tSec, y, n, fullFit, "mono_exp");

  // Guard 1: already meets R^2 target
  if (fullR2 >= truncationR2Target) {
    return {
      ...fullFit,
      r2: fullR2,
      echoesUsed: n,
      truncated: false,
      targetMet: true,
    };
  }

  // Guard 2: slow-decay safeguard — do not truncate when last echo remains >= 50% of first echo
  if (y[n - 1] >= 0.5 * y[0]) {
    return {
      ...fullFit,
      r2: fullR2,
      echoesUsed: n,
      truncated: false,
      targetMet: false,
    };
  }

  const kMin = Math.max(3, Math.min(n, Math.trunc(minEchoes)));
  for (let k = n - 1; k >= kMin; k -= 1) {
    const fitK = fitVarProCurve(tSec, y, k, "mono_exp", r2MaxS1, grid, scratch);
    const r2K = computeSignalSpaceR2(tSec, y, k, fitK, "mono_exp");
    if (r2K >= truncationR2Target) {
      return {
        ...fitK,
        r2: r2K,
        echoesUsed: k,
        truncated: true,
        targetMet: true,
      };
    }
  }

  // Guard 3: fallback to full-echo fit when no truncation length achieves the R^2 target
  return {
    ...fullFit,
    r2: fullR2,
    echoesUsed: n,
    truncated: false,
    targetMet: false,
  };
}

/**
 * Centered y^2-weighted log-linear regression with exact bound refit at both 0 and r2MaxS1.
 * Uses only strictly positive echoes (y[k] > 0) and requires at least 2 with non-degenerate time span.
 */
export function fitWlsLogLinCurve(tSec, y, n, r2MaxS1) {
  let posCount = 0;
  let sw = 0;
  let tMin = Infinity;
  let tMax = -Infinity;
  for (let k = 0; k < n; k += 1) {
    if (y[k] > 0) {
      posCount += 1;
      const w = y[k] * y[k];
      sw += w;
      if (tSec[k] < tMin) tMin = tSec[k];
      if (tSec[k] > tMax) tMax = tSec[k];
    }
  }
  if (posCount < 2 || !(sw > 0) || !(tMax > tMin)) {
    return null;
  }

  let tMean = 0;
  let lyMean = 0;
  for (let k = 0; k < n; k += 1) {
    if (y[k] > 0) {
      const w = y[k] * y[k];
      tMean += w * tSec[k];
      lyMean += w * Math.log(y[k]);
    }
  }
  tMean /= sw;
  lyMean /= sw;

  let st2 = 0;
  let sty = 0;
  for (let k = 0; k < n; k += 1) {
    if (y[k] > 0) {
      const w = y[k] * y[k];
      const dt = tSec[k] - tMean;
      st2 += w * dt * dt;
      sty += w * dt * (Math.log(y[k]) - lyMean);
    }
  }

  const tSpan = tMax - tMin;
  if (!(st2 > 1e-18 * sw * tSpan * tSpan)) {
    return null;
  }

  const rawR2 = -(sty / st2);
  let r2star = rawR2;
  let clamped = false;
  if (r2star < 0) {
    r2star = 0;
    clamped = true;
  } else if (r2star > r2MaxS1) {
    r2star = r2MaxS1;
    clamped = true;
  }

  // Exact y^2-weighted intercept: identical to lyMean + r2star * tMean for both interior and clamped bounds
  let intercept;
  if (clamped) {
    let num = 0;
    for (let k = 0; k < n; k += 1) {
      if (y[k] > 0) {
        const w = y[k] * y[k];
        num += w * (Math.log(y[k]) + r2star * tSec[k]);
      }
    }
    intercept = num / sw;
  } else {
    intercept = lyMean + r2star * tMean;
  }

  const s0 = Math.exp(intercept);
  if (!Number.isFinite(s0)) {
    return null;
  }
  return { r2star, s0, noiseFloor: 0 };
}
