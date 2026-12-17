// Variable Flip Angle (VFA / SPGR / DESPOT1) T1 mapping engine:
//   S(alpha_i) = M0 * (1 - E1) * sin(alpha_eff) / (1 - E1 * cos(alpha_eff)),  E1 = exp(-TR / T1)
// Supports DESPOT1 linear regression (Fram et al. 1987; Deoni et al. 2003) and raw-signal
// variable-projection nonlinear least squares (Golub & Pereyra 1973; Chang et al. 2008).

export const VFA_ESTIMATORS = Object.freeze(['nlls', 'linear']);
export const B1_UNITS = Object.freeze(['relative', 'percent']);

const DEG_TO_RAD = Math.PI / 180;
const MIN_EFF_DEG = 0.05;
const MAX_EFF_DEG = 179.95;
const BOUND_REL_TOL = 1e-4;
const PHI = (Math.sqrt(5) - 1) / 2;

/**
 * Parse comma- or whitespace-separated flip angles in degrees.
 */
export function parseFlipAngles(input, expectedCount = null) {
  let values;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error('Enter comma-separated flip angles in degrees (e.g. 6, 20).');
    }
    const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
    values = Float64Array.from(tokens, (t) => Number(t));
  } else if (ArrayBuffer.isView(input) || Array.isArray(input)) {
    values = Float64Array.from(input, Number);
  } else {
    throw new Error('Flip angles must be a comma-separated string or numeric list.');
  }

  if (values.length < 2) {
    throw new Error(`VFA requires at least 2 flip angles (found ${values.length}).`);
  }
  for (let i = 0; i < values.length; i++) {
    const a = values[i];
    if (!Number.isFinite(a) || a <= 0 || a >= 180) {
      throw new Error(`Invalid flip angle "${a}" at index ${i} (must be strictly between 0° and 180°).`);
    }
  }
  if (expectedCount !== null && values.length !== expectedCount) {
    throw new Error(`Flip-angle count (${values.length}) does not match 4D image frame count (${expectedCount}).`);
  }
  const unique = new Set(Array.from(values, (v) => v.toFixed(6)));
  if (unique.size < 2) {
    throw new Error('VFA requires at least 2 distinct flip angles.');
  }
  return values;
}

/**
 * Validate optional B1+ flip-angle map and return dimensionless relative scale factors (1 = nominal).
 */
export function normalizeB1Map(b1Data, mask, b1Units = 'relative') {
  if (!B1_UNITS.includes(b1Units)) {
    throw new Error(`Unsupported b1Units "${b1Units}". Choose: ${B1_UNITS.join(', ')}.`);
  }
  const scale = b1Units === 'percent' ? 0.01 : 1.0;
  const n = b1Data.length;
  const out = new Float64Array(n);
  const fgPos = [];
  for (let i = 0; i < n; i++) {
    const v = b1Data[i] * scale;
    out[i] = v;
    if ((!mask || mask[i]) && Number.isFinite(v) && v > 0) fgPos.push(v);
  }
  if (fgPos.length === 0) {
    throw new Error('B1+ map has no finite positive values inside the foreground mask.');
  }
  fgPos.sort((a, b) => a - b);
  const med = fgPos[Math.floor(fgPos.length / 2)];
  if (med < 0.3 || med > 3.0) {
    const hint =
      b1Units === 'relative' && med > 30 && med < 300
        ? ' Switch "B1+ map units" to Percentage (100 = nominal).'
        : b1Units === 'percent' && med < 0.05
          ? ' Switch "B1+ map units" to Relative scale (1 = nominal).'
          : ' Supply a relative scale map (centered near 1.0) or percentage map (centered near 100).';
    throw new Error(`B1+ map foreground median after unit conversion is ${med.toFixed(3)} (expected 0.3–3.0).${hint}`);
  }
  return { factors: out, foregroundMedian: med };
}

function spgrBasis(sinA, cosA, trMs, t1Ms) {
  const m = sinA.length;
  const e1 = Math.exp(-trMs / t1Ms);
  const oneMinusE1 = 1 - e1;
  const g = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const denom = 1 - e1 * cosA[i];
    g[i] = denom > 1e-15 ? (oneMinusE1 * sinA[i]) / denom : 0;
  }
  return g;
}

function evalVfaVarPro(signals, sinA, cosA, trMs, t1Ms) {
  const g = spgrBasis(sinA, cosA, trMs, t1Ms);
  let num = 0;
  let den = 0;
  for (let i = 0; i < signals.length; i++) {
    num += signals[i] * g[i];
    den += g[i] * g[i];
  }
  const m0 = den > 1e-30 ? Math.max(0, num / den) : 0;
  let sse = 0;
  for (let i = 0; i < signals.length; i++) {
    const r = m0 * g[i] - signals[i];
    sse += r * r;
  }
  return { m0, sse };
}

function computeCentredSst(signals) {
  const m = signals.length;
  let mean = 0;
  for (let i = 0; i < m; i++) mean += signals[i];
  mean /= m;
  let sst = 0;
  for (let i = 0; i < m; i++) {
    const d = signals[i] - mean;
    sst += d * d;
  }
  return sst;
}

/**
 * Fit one voxel's VFA SPGR model.
 * Uses S * cos(alpha) / sin(alpha) instead of S / tan(alpha) so alpha = 90° and obtuse angles
 * up to 179.95° are handled cleanly without division-by-zero.
 */
export function fitVfaVoxel(
  signals,
  flipAnglesDeg,
  trMs,
  { estimator = 'nlls', b1Factor = 1, t1MinMs = 50, t1MaxMs = 6000 } = {},
) {
  const m = flipAnglesDeg.length;
  if (!Number.isFinite(b1Factor) || b1Factor < 0.1 || b1Factor > 3.0) {
    return { ok: false, reason: 'invalid_b1' };
  }

  const sinA = new Float64Array(m);
  const cosA = new Float64Array(m);
  let maxSig = 0;
  for (let i = 0; i < m; i++) {
    const s = signals[i];
    if (!Number.isFinite(s) || !(s > 0)) {
      return { ok: false, reason: 'non_positive_signal' };
    }
    if (s > maxSig) maxSig = s;
    const effDeg = flipAnglesDeg[i] * b1Factor;
    if (!(effDeg > MIN_EFF_DEG && effDeg < MAX_EFF_DEG)) {
      return { ok: false, reason: 'invalid_effective_angle' };
    }
    const rad = effDeg * DEG_TO_RAD;
    sinA[i] = Math.sin(rad);
    cosA[i] = Math.cos(rad);
  }

  // Normalize signals by maxSig so linear regression, VarPro, and R^2 are invariant to arbitrary signal scaling.
  const invScale = 1 / maxSig;
  const sNorm = new Float64Array(m);
  for (let i = 0; i < m; i++) sNorm[i] = signals[i] * invScale;

  const sst = computeCentredSst(sNorm);

  // DESPOT1 linear regression: y = S/sin(a) = E1 * (S*cos(a)/sin(a)) + M0*(1 - E1)
  let xMean = 0;
  let yMean = 0;
  const xs = new Float64Array(m);
  const ys = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const invSin = 1 / sinA[i];
    xs[i] = sNorm[i] * cosA[i] * invSin;
    ys[i] = sNorm[i] * invSin;
    xMean += xs[i];
    yMean += ys[i];
  }
  xMean /= m;
  yMean /= m;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < m; i++) {
    const dx = xs[i] - xMean;
    sxx += dx * dx;
    sxy += dx * (ys[i] - yMean);
  }

  let linFit = null;
  if (sxx > 1e-24) {
    const e1 = sxy / sxx;
    if (Number.isFinite(e1) && e1 > 0 && e1 < 1) {
      const intercept = yMean - e1 * xMean;
      const m0 = intercept / (1 - e1);
      const t1Ms = -trMs / Math.log(e1);
      if (Number.isFinite(m0) && m0 > 0 && Number.isFinite(t1Ms)) {
        linFit = { t1Ms, m0, e1 };
      }
    }
  }

  const loAccept = t1MinMs * (1 + BOUND_REL_TOL);
  const hiAccept = t1MaxMs * (1 - BOUND_REL_TOL);

  if (estimator === 'linear') {
    if (!linFit) {
      return { ok: false, reason: sxx <= 1e-24 ? 'singular_linear' : 'non_physical_slope' };
    }
    if (linFit.t1Ms <= loAccept || linFit.t1Ms >= hiAccept) {
      return { ok: false, reason: 't1_at_bound' };
    }
    const g = spgrBasis(sinA, cosA, trMs, linFit.t1Ms);
    let sseNorm = 0;
    for (let i = 0; i < m; i++) {
      const r = linFit.m0 * g[i] - sNorm[i];
      sseNorm += r * r;
    }
    const r2 = sst > 1e-24 ? 1 - sseNorm / sst : 0;
    return {
      ok: true,
      t1Ms: linFit.t1Ms,
      r1S1: 1000 / linFit.t1Ms,
      m0: linFit.m0 * maxSig,
      sse: sseNorm * maxSig * maxSig,
      r2,
    };
  }

  // Raw-signal variable-projection NLLS:
  // For 2 flip angles, an interior linear solution is exact (zero residual) and unique.
  if (m === 2 && linFit && linFit.t1Ms > loAccept && linFit.t1Ms < hiAccept) {
    const g = spgrBasis(sinA, cosA, trMs, linFit.t1Ms);
    let sseNorm = 0;
    for (let i = 0; i < m; i++) {
      const r = linFit.m0 * g[i] - sNorm[i];
      sseNorm += r * r;
    }
    const r2 = sst > 1e-24 ? 1 - sseNorm / sst : 0;
    return {
      ok: true,
      t1Ms: linFit.t1Ms,
      r1S1: 1000 / linFit.t1Ms,
      m0: linFit.m0 * maxSig,
      sse: sseNorm * maxSig * maxSig,
      r2,
    };
  }

  // 48-point log-spaced global scan + 35-step golden-section polish in ln(T1)
  const logMin = Math.log(t1MinMs);
  const logMax = Math.log(t1MaxMs);
  const gridN = 48;
  const gridLogs = new Float64Array(gridN);
  const gridSse = new Float64Array(gridN);
  let bestIdx = 0;
  let bestSse = Infinity;
  for (let i = 0; i < gridN; i++) {
    const lg = logMin + ((logMax - logMin) * i) / (gridN - 1);
    gridLogs[i] = lg;
    const ev = evalVfaVarPro(sNorm, sinA, cosA, trMs, Math.exp(lg));
    gridSse[i] = ev.sse;
    if (ev.sse < bestSse) {
      bestSse = ev.sse;
      bestIdx = i;
    }
  }

  const refineBracket = (aLog, bLog) => {
    let lo = aLog;
    let hi = bLog;
    let c = hi - PHI * (hi - lo);
    let d = lo + PHI * (hi - lo);
    let fc = evalVfaVarPro(sNorm, sinA, cosA, trMs, Math.exp(c));
    let fd = evalVfaVarPro(sNorm, sinA, cosA, trMs, Math.exp(d));
    for (let it = 0; it < 35; it++) {
      if (fc.sse < fd.sse) {
        hi = d;
        d = c;
        fd = fc;
        c = hi - PHI * (hi - lo);
        fc = evalVfaVarPro(sNorm, sinA, cosA, trMs, Math.exp(c));
      } else {
        lo = c;
        c = d;
        fc = fd;
        d = lo + PHI * (hi - lo);
        fd = evalVfaVarPro(sNorm, sinA, cosA, trMs, Math.exp(d));
      }
      if (hi - lo < 1e-10) break;
    }
    const mid = 0.5 * (lo + hi);
    const fm = evalVfaVarPro(sNorm, sinA, cosA, trMs, Math.exp(mid));
    return { t1Ms: Math.exp(mid), m0: fm.m0, sse: fm.sse };
  };

  let best = refineBracket(
    gridLogs[Math.max(0, bestIdx - 1)],
    gridLogs[Math.min(gridN - 1, bestIdx + 1)],
  );

  // Also check explicit endpoints and interior linear seed
  for (const candT1 of [t1MinMs, t1MaxMs, ...(linFit && linFit.t1Ms > t1MinMs && linFit.t1Ms < t1MaxMs ? [linFit.t1Ms] : [])]) {
    const ev = evalVfaVarPro(sNorm, sinA, cosA, trMs, candT1);
    if (ev.sse < best.sse) {
      best = { t1Ms: candT1, m0: ev.m0, sse: ev.sse };
    }
  }
  if (linFit && linFit.t1Ms > t1MinMs && linFit.t1Ms < t1MaxMs) {
    const lg = Math.log(linFit.t1Ms);
    const span = (logMax - logMin) / (gridN - 1);
    const refLin = refineBracket(Math.max(logMin, lg - span), Math.min(logMax, lg + span));
    if (refLin.sse < best.sse) best = refLin;
  }

  if (!Number.isFinite(best.m0) || !(best.m0 > 0)) {
    return { ok: false, reason: 'non_positive_m0' };
  }
  if (best.t1Ms <= loAccept || best.t1Ms >= hiAccept) {
    return { ok: false, reason: 't1_at_bound' };
  }

  const r2 = sst > 1e-24 ? 1 - best.sse / sst : 0;
  return {
    ok: true,
    t1Ms: best.t1Ms,
    r1S1: 1000 / best.t1Ms,
    m0: best.m0 * maxSig,
    sse: best.sse * maxSig * maxSig,
    r2,
  };
}
