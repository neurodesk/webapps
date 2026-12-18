// Extended Phase Graph (EPG) multi-spin-echo decay model ported from DECAES.jl v0.7.1
// (Prasloski et al., MRM 2012; Doucette et al., Z. Med. Phys. 2020).
//
// Pulse sequence: excitation alpha/2 followed by refocusing pulses alpha, alpha*(beta/180),
// alpha*(beta/180), ... where alpha is the nominal 180-degree refocusing flip angle scaled by
// relative B1+ (alpha = 180 * B1), and beta is the refocusing control angle (default 180 deg).
// Uses the real odd-state shifted MPSV recursion M_n = S^2 A_n M_{n-1}.

const DEG_TO_RAD = Math.PI / 180;

/**
 * Generate logarithmically spaced T2 grid (inclusive endpoints), matching DECAES logrange().
 * @param {number} t2MinMs
 * @param {number} t2MaxMs
 * @param {number} nT2
 * @returns {Float64Array}
 */
export function logspaceT2Grid(t2MinMs, t2MaxMs, nT2) {
  if (!Number.isFinite(t2MinMs) || !Number.isFinite(t2MaxMs) || t2MinMs <= 0 || t2MaxMs <= t2MinMs) {
    throw new RangeError(`Invalid T2 range [${t2MinMs}, ${t2MaxMs}]: require 0 < t2MinMs < t2MaxMs`);
  }
  if (!Number.isInteger(nT2) || nT2 < 2) {
    throw new RangeError(`Invalid nT2=${nT2}: require integer >= 2`);
  }
  const grid = new Float64Array(nT2);
  const logMin = Math.log(t2MinMs);
  const logMax = Math.log(t2MaxMs);
  const denom = nT2 - 1;
  grid[0] = t2MinMs;
  for (let i = 1; i < nT2 - 1; i += 1) {
    // Symmetric convex combination in log space avoids logMax - logMin cancellation drift at exact midpoints
    grid[i] = Math.exp(((denom - i) * logMin + i * logMax) / denom);
  }
  grid[nT2 - 1] = t2MaxMs;
  return grid;
}

/**
 * Reusable scratch buffers for EPG decay curve evaluation (zero per-call allocation).
 * @param {number} etl
 */
export function createEpgWorkspace(etl) {
  const cap = Math.max(etl + 3, 4);
  return {
    etl,
    fp: new Float64Array(cap),
    fm: new Float64Array(cap),
    fz: new Float64Array(cap),
    col: new Float64Array(etl),
  };
}

/**
 * Compute normalized CPMG EPG echo decay curve into `out` (length >= etl).
 * Matches DECAES.EPGdecaycurve(ETL, alphaDeg, TE, T2, T1, betaDeg) to < 1e-13.
 *
 * Units of echoSpacingMs, t2Ms, and t1Ms must match (all ms here).
 * Works for arbitrary alphaDeg in (0, 360) without clamping at 180 deg.
 *
 * @param {Float64Array} out - Output buffer of length >= etl
 * @param {number} etl - Echo train length (>= 1)
 * @param {number} alphaDeg - Refocusing flip angle in degrees (alpha = 180 * B1)
 * @param {number} echoSpacingMs - Inter-echo spacing Delta TE in ms
 * @param {number} t2Ms - Transverse relaxation time T2 in ms
 * @param {number} t1Ms - Longitudinal relaxation time T1 in ms
 * @param {number} [refConAngleDeg=180] - Refocusing control angle beta in degrees
 * @param {{ fp: Float64Array, fm: Float64Array, fz: Float64Array }} [work]
 * @returns {Float64Array}
 */
export function epgDecayCurveInto(
  out,
  etl,
  alphaDeg,
  echoSpacingMs,
  t2Ms,
  t1Ms,
  refConAngleDeg = 180,
  work = null,
) {
  const alpha1 = alphaDeg * DEG_TO_RAD;
  const alpha = refConAngleDeg === 180 ? alpha1 : alpha1 * (refConAngleDeg / 180);

  const halfTe = 0.5 * echoSpacingMs;
  const e1 = Math.exp(-halfTe / t1Ms);
  const e2 = Math.exp(-halfTe / t2Ms);
  const e1Sq = e1 * e1;
  const e2Sq = e2 * e2;
  const e1e2 = e1 * e2;

  const sinHalfA1 = Math.sin(0.5 * alpha1);
  const cosHalfA1 = Math.cos(0.5 * alpha1);
  const sinSqHalfA1 = sinHalfA1 * sinHalfA1;
  const cosSqHalfA1 = cosHalfA1 * cosHalfA1;
  const sinA1 = 2 * sinHalfA1 * cosHalfA1;

  const aPlus1 = e2Sq * cosSqHalfA1;
  const aMinus1 = e2Sq * sinSqHalfA1;
  const c1 = e1e2 * sinA1;

  // Echo 1: F+(1) after excitation alpha1/2 -> TE/2 -> refocusing alpha1 -> TE/2
  const m0 = sinHalfA1;
  const o1p = aMinus1 * m0;
  out[0] = Math.abs(o1p);
  if (etl === 1) {
    return out;
  }

  const sinA = Math.sin(alpha);
  const cosA = Math.cos(alpha);
  const cosSqHalfA = 0.5 * (1 + cosA);
  const sinSqHalfA = 1 - cosSqHalfA;

  const aPlus = e2Sq * cosSqHalfA;
  const aMinus = e2Sq * sinSqHalfA;
  const c = e1e2 * sinA;
  const cHalf = 0.5 * c;
  const d = e1Sq * cosA;

  const o1z = -0.5 * c1 * m0;
  if (etl === 2) {
    // Echo 2: A- . Omega_1
    out[1] = Math.abs(aMinus * o1p - c * o1z);
    return out;
  }

  const ws = work && work.fp.length >= etl + 2 ? work : createEpgWorkspace(etl);
  const { fp, fm, fz } = ws;

  // 0-based state arrays corresponding to DECAES 1-based MPSV[1..ETL]
  fp[0] = o1p;
  fm[0] = 0;
  fz[0] = o1z;
  fp[1] = aPlus1 * m0;
  fm[1] = 0;
  fz[1] = 0;
  fp[2] = 0;
  fm[2] = 0;
  fz[2] = 0;

  for (let n = 2; n <= etl - 1; n += 1) {
    // State j = 0 (DECAES j = 1)
    let prevP = fp[0];
    let prevM = fm[0];
    let prevZ = fz[0];
    let curP = fp[1];
    let curM = fm[1];
    let curZ = fz[1];

    const new0P = aMinus * prevP + aPlus * prevM - c * prevZ;
    const new0M = aMinus * curP + aPlus * curM - c * curZ;
    const new0Z = -cHalf * prevP + cHalf * prevM + d * prevZ;
    out[n - 1] = Math.abs(new0P);
    fp[0] = new0P;
    fm[0] = new0M;
    fz[0] = new0Z;

    // Inner loop over active odd phase states j = 1 .. jup - 1 (DECAES j = 2 .. jup)
    const jup = Math.min(n, etl - n);
    for (let j = 1; j < jup; j += 1) {
      const nextP = fp[j + 1];
      const nextM = fm[j + 1];
      const nextZ = fz[j + 1];

      fp[j] = aPlus * prevP + aMinus * prevM + c * prevZ;
      fm[j] = aMinus * nextP + aPlus * nextM - c * nextZ;
      fz[j] = -cHalf * curP + cHalf * curM + d * curZ;

      prevP = curP;
      prevM = curM;
      prevZ = curZ;
      curP = nextP;
      curM = nextM;
      curZ = nextZ;
    }

    if (n === jup) {
      fp[n] = aPlus * prevP + aMinus * prevM + c * prevZ;
      fm[n] = 0;
      fz[n] = 0;
      fp[n + 1] = 0;
      fm[n + 1] = 0;
      fz[n + 1] = 0;
    }
  }

  // Final echo n = etl
  out[etl - 1] = Math.abs(aMinus * fp[0] + aPlus * fm[0] - c * fz[0]);
  return out;
}

/**
 * Convenience wrapper allocating a fresh Float64Array of length `etl`.
 */
export function epgDecayCurve(
  etl,
  alphaDeg,
  echoSpacingMs,
  t2Ms,
  t1Ms,
  refConAngleDeg = 180,
) {
  const out = new Float64Array(etl);
  return epgDecayCurveInto(out, etl, alphaDeg, echoSpacingMs, t2Ms, t1Ms, refConAngleDeg);
}

/**
 * Build column-major EPG decay basis matrix A (etl x nT2), where column j is stored at
 * `basis[j * etl .. (j + 1) * etl - 1]`.
 *
 * Column-major storage makes every dot product A[:, j1] . A[:, j2] and A[:, j] . r contiguous.
 */
export function buildEpgBasisInto(
  basis,
  etl,
  alphaDeg,
  echoSpacingMs,
  t2GridMs,
  t1Ms,
  refConAngleDeg = 180,
  work = null,
) {
  const nT2 = t2GridMs.length;
  const ws = work && work.fp.length >= etl + 2 ? work : createEpgWorkspace(etl);
  const col = ws.col && ws.col.length >= etl ? ws.col : new Float64Array(etl);
  for (let j = 0; j < nT2; j += 1) {
    epgDecayCurveInto(col, etl, alphaDeg, echoSpacingMs, t2GridMs[j], t1Ms, refConAngleDeg, ws);
    basis.set(col, j * etl);
  }
  return basis;
}

export function buildEpgBasis(
  etl,
  alphaDeg,
  echoSpacingMs,
  t2GridMs,
  t1Ms,
  refConAngleDeg = 180,
) {
  const basis = new Float64Array(etl * t2GridMs.length);
  return buildEpgBasisInto(basis, etl, alphaDeg, echoSpacingMs, t2GridMs, t1Ms, refConAngleDeg);
}

/**
 * Build column-major pure multi-exponential decay basis matrix A (nTE x nT2):
 * A[i, j] = exp(-echoTimesMs[i] / t2GridMs[j]).
 */
export function buildExponentialBasis(echoTimesMs, t2GridMs) {
  const nTE = echoTimesMs.length;
  const nT2 = t2GridMs.length;
  const basis = new Float64Array(nTE * nT2);
  for (let j = 0; j < nT2; j += 1) {
    const invT2 = 1 / t2GridMs[j];
    const offset = j * nTE;
    for (let i = 0; i < nTE; i += 1) {
      basis[offset + i] = Math.exp(-echoTimesMs[i] * invT2);
    }
  }
  return basis;
}

/**
 * Compute full symmetric Gram matrix G = A^T A (n x n, column-major) from column-major A (m x n).
 */
export function computeGramMatrix(A, m, n, out = null) {
  const G = out || new Float64Array(n * n);
  for (let j = 0; j < n; j += 1) {
    const colJ = j * m;
    for (let i = 0; i <= j; i += 1) {
      const colI = i * m;
      let sum = 0;
      for (let r = 0; r < m; r += 1) {
        sum += A[colI + r] * A[colJ + r];
      }
      G[j * n + i] = sum;
      G[i * n + j] = sum;
    }
  }
  return G;
}

/**
 * Precompute EPG decay basis matrices and Gram matrices across a uniform flip-angle grid
 * spanning [minRefAngleDeg, maxRefAngleDeg]. Mirrors DECAES.epg_grid_model().
 */
export function buildEpgAngleTable({
  etl,
  echoSpacingMs,
  t2GridMs,
  t1Ms,
  refConAngleDeg = 180,
  minRefAngleDeg = 90,
  maxRefAngleDeg = 180,
  nRefAngles = 181,
}) {
  const nT2 = t2GridMs.length;
  const count = Math.max(2, Math.floor(nRefAngles));
  const anglesDeg = new Float64Array(count);
  const bases = new Array(count);
  const grams = new Array(count);
  const work = createEpgWorkspace(etl);

  const step = (maxRefAngleDeg - minRefAngleDeg) / (count - 1);
  for (let k = 0; k < count; k += 1) {
    const angle = k === count - 1 ? maxRefAngleDeg : minRefAngleDeg + k * step;
    anglesDeg[k] = angle;
    const A = new Float64Array(etl * nT2);
    buildEpgBasisInto(A, etl, angle, echoSpacingMs, t2GridMs, t1Ms, refConAngleDeg, work);
    bases[k] = A;
    grams[k] = computeGramMatrix(A, etl, nT2);
  }

  return {
    etl,
    nT2,
    count,
    minRefAngleDeg,
    maxRefAngleDeg,
    anglesDeg,
    bases,
    grams,
  };
}
