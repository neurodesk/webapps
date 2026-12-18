/**
 * Boxerman-Schmainda-Weisskoff (2006, AJNR 27:859-867) BBB leakage correction
 * and trapezoidal numerical integration helpers.
 *
 * Model:
 *   DeltaR2*(t) ~= K1 * ref(t) - K2 * int_0^t ref(tau) dtau
 *
 * Leakage-corrected curve / integral:
 *   DeltaR2*_corr(t) = DeltaR2*(t) + K2 * int_0^t ref(tau) dtau
 *   int_0^T DeltaR2*_corr(t) dt = int_0^T DeltaR2*(t) dt + K2 * int_0^T I_ref(t) dt
 *
 * Uses column-scaled 2-column QR orthogonalization (never forming X^T X) so
 * ill-conditioned references are detected cleanly without squaring condition number.
 */

/**
 * Trapezoidal integral of uniformly sampled curve y with step dt.
 */
export function trapz(y, dt) {
  const n = y.length;
  if (n < 2) return 0.0;
  let sum = 0.5 * (y[0] + y[n - 1]);
  for (let i = 1; i < n - 1; i++) {
    sum += y[i];
  }
  return sum * dt;
}

/**
 * Cumulative trapezoidal integral of uniformly sampled curve y with step dt.
 * Returns Float64Array of length n with out[0] = 0.
 */
export function cumtrapz(y, dt) {
  const n = y.length;
  const out = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    out[i] = out[i - 1] + 0.5 * (y[i - 1] + y[i]) * dt;
  }
  return out;
}

/**
 * Prepare a column-scaled 2-column QR solver for BSW regression:
 *   X = [ref, -cumtrapz(ref, trSec)]
 * Solving X * [K1, K2]^T ~= y.
 *
 * Returns { ok, reason, refCurve, refIntegral, refIntegralArea, condNumber, solve(curve) }.
 * When `ok === false`, callers should leave curves uncorrected and flag BSW as skipped
 * (distinct from a valid fit that yields K2 = 0).
 */
export function prepareBswSolver(refCurve, trSec) {
  const n = refCurve.length;
  const ref = Float64Array.from(refCurve);
  const refIntegral = cumtrapz(ref, trSec);
  const refIntegralArea = trapz(refIntegral, trSec);

  // Column 0: a0 = ref, Column 1: a1 = -refIntegral
  let norm0Sq = 0.0;
  let norm1Sq = 0.0;
  for (let i = 0; i < n; i++) {
    const v0 = ref[i];
    const v1 = -refIntegral[i];
    if (!Number.isFinite(v0) || !Number.isFinite(v1)) {
      return {
        ok: false,
        reason: "Non-finite values in reference tissue curve.",
        refCurve: ref,
        refIntegral,
        refIntegralArea: 0.0,
        condNumber: Number.POSITIVE_INFINITY,
        solve: () => ({ k1: 0.0, k2: 0.0 }),
      };
    }
    norm0Sq += v0 * v0;
    norm1Sq += v1 * v1;
  }

  const s0 = Math.sqrt(norm0Sq);
  const s1 = Math.sqrt(norm1Sq);
  if (!(s0 > 0.0) || !(s1 > 0.0) || !Number.isFinite(s0) || !Number.isFinite(s1)) {
    return {
      ok: false,
      reason: "Reference tissue curve has zero energy; BSW regression skipped.",
      refCurve: ref,
      refIntegral,
      refIntegralArea,
      condNumber: Number.POSITIVE_INFINITY,
      solve: () => ({ k1: 0.0, k2: 0.0 }),
    };
  }

  // Scaled columns u0 = a0 / s0 (unit norm), u1 = a1 / s1 (unit norm).
  const q0 = new Float64Array(n);
  let r01 = 0.0;
  for (let i = 0; i < n; i++) {
    const u0 = ref[i] / s0;
    q0[i] = u0;
    r01 += u0 * (-refIntegral[i] / s1);
  }

  // Modified Gram-Schmidt with one re-orthogonalization pass for machine precision.
  const q1 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    q1[i] = -refIntegral[i] / s1 - r01 * q0[i];
  }
  let corr = 0.0;
  for (let i = 0; i < n; i++) {
    corr += q0[i] * q1[i];
  }
  r01 += corr;
  let r11Sq = 0.0;
  for (let i = 0; i < n; i++) {
    q1[i] -= corr * q0[i];
    r11Sq += q1[i] * q1[i];
  }
  const r11 = Math.sqrt(r11Sq);

  // Condition number of scaled 2x2 upper-triangular R = [[1, r01], [0, r11]].
  // For unit-column scaled X, sin(theta) = r11, so cond(R) = (1 + |r01|) / r11 approximately.
  const condNumber = r11 > 0.0 ? (1.0 + Math.abs(r01)) / r11 : Number.POSITIVE_INFINITY;
  if (!(r11 > 1e-8) || !Number.isFinite(condNumber) || condNumber > 1e8) {
    return {
      ok: false,
      reason: "Reference curve and its integral are collinear; BSW regression skipped.",
      refCurve: ref,
      refIntegral,
      refIntegralArea,
      condNumber,
      solve: () => ({ k1: 0.0, k2: 0.0 }),
    };
  }

  for (let i = 0; i < n; i++) {
    q1[i] /= r11;
  }

  // Precompute pseudoinverse rows p1, p2 (2 x n) such that K1 = p1 . y, K2 = p2 . y:
  //   R * [s0*K1, s1*K2]^T = [q0 . y, q1 . y]^T
  //   s1 * K2 = (q1 . y) / r11  =>  K2 = (1 / (s1 * r11)) * (q1 . y)
  //   s0 * K1 = (q0 . y) - r01 * (s1 * K2) = (q0 - (r01 / r11) * q1) . y
  const p1 = new Float64Array(n);
  const p2 = new Float64Array(n);
  const invS0 = 1.0 / s0;
  const invS1R11 = 1.0 / (s1 * r11);
  const r01OverR11 = r01 / r11;
  for (let i = 0; i < n; i++) {
    p2[i] = q1[i] * invS1R11;
    p1[i] = (q0[i] - r01OverR11 * q1[i]) * invS0;
  }

  function solve(curve) {
    let k1 = 0.0;
    let k2 = 0.0;
    for (let i = 0; i < n; i++) {
      const y = curve[i];
      k1 += p1[i] * y;
      k2 += p2[i] * y;
    }
    return { k1, k2 };
  }

  return {
    ok: true,
    reason: null,
    refCurve: ref,
    refIntegral,
    refIntegralArea,
    condNumber,
    solve,
  };
}
