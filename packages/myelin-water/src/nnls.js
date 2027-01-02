// Non-negative least squares (NNLS) and Tikhonov regularization routines ported from
// DECAES.jl v0.7.1 (Lawson & Hanson 1974; Whittall & MacKay 1989; Hansen 1992;
// Cultrera & Callegaro 2020; Doucette et al. 2020).
//
// Core NNLS, Gram workspace, and 1D Brent/bracketing optimizers live in @neurodesk/math-fit.
import {
  computeDataResidualSq,
  nnlsSolve,
  activeSetSignature,
  NNLSGramWorkspace,
} from '@neurodesk/math-fit/nnls';
import {
  bracketRootMonotonic,
  brentRoot,
  brentMinimize,
} from '@neurodesk/math-fit/optimize';

export {
  computeDataResidualSq,
  nnlsSolve,
  activeSetSignature,
  NNLSGramWorkspace,
  bracketRootMonotonic,
  brentRoot,
  brentMinimize,
};

const EPS = Number.EPSILON;
const SQRT_EPS = Math.sqrt(EPS);
const PHI = 0.5 * (1 + Math.sqrt(5));
const INV_PHI = 1 / PHI;
const INV_PHI2 = INV_PHI * INV_PHI;
const INV_PHI3 = INV_PHI2 * INV_PHI;
const LOG_MIN_NORMAL_HALF = 0.5 * Math.log(2.2250738585072014e-308);
const LOG_MAX_FINITE_HALF = 0.5 * Math.log(Number.MAX_VALUE);

export const LCURVE_SLOPE_MAX_DEFAULT = 10.0;

// ============================================================================
// Helper: Solve with Gram fast path + Householder QR fallback
// ============================================================================

function solveGramOrQr(gram, A, m, n, b, mu) {
  const resSq = gram.solve(A, b, mu);
  if (Number.isFinite(resSq)) {
    return {
      resSq,
      seminormSq: gram.seminormSq(),
      invQuadForm: gram.invQuadForm(),
      sig: gram.activeSignature(),
      usedFallback: false,
    };
  }
  const qr = nnlsSolve(A, m, n, b, mu, {
    seedActive: gram.P,
    seedCount: gram.np,
  });
  gram.setActive(A, qr.activeIndices, qr.nPassive);
  return {
    resSq: qr.resNormSq,
    seminormSq: qr.seminormSq,
    invQuadForm: qr.invQuadForm,
    sig: activeSetSignature(qr.activeIndices, qr.nPassive),
    usedFallback: true,
  };
}

function chi2Ratio(resSq, resSqMin) {
  if (resSqMin === 0) {
    return resSq === 0 ? 1 : Number.POSITIVE_INFINITY;
  }
  return resSq / resSqMin;
}

// ============================================================================
// Chi-squared Regularized NNLS ported from DECAES.jl lsqnonneg_chi2!
// ============================================================================

/**
 * Compute Tikhonov-regularized NNLS matching target chi2 = ||Ax(mu)-b||^2 / ||Ax(0)-b||^2.
 * Uses the Gram fast path (with normal-equation dual when Gfull is supplied, plus QR fallback)
 * and final Householder QR polish. Documented deviations vs DECAES v0.7.1: treats
 * `resSqMin <= EPS * bNormSq` as exact fit (`mu = 0`), and returns unregularized (`mu = 0`,
 * `unbracketed = true`) when `resSqTarget >= ||b||^2`.
 */
export function lsqnonnegChi2(A, m, n, b, chi2Target, { gram = null, Gfull = null, seedUnreg = null } = {}) {
  if (!Number.isFinite(chi2Target) || chi2Target <= 1) {
    throw new RangeError(`chi2Target must be finite and > 1, got ${chi2Target}`);
  }

  const unreg = seedUnreg || nnlsSolve(A, m, n, b, 0);
  const resSqMin = unreg.resNormSq;
  let bNormSq = 0;
  for (let i = 0; i < m; i += 1) {
    bNormSq += b[i] * b[i];
  }

  // Exact-fit or zero-solution guard (prevents numerical noise-free roundoff mu > 0)
  if (resSqMin <= EPS * bNormSq || unreg.nPassive === 0) {
    return {
      x: unreg.x,
      mu: 0,
      chi2: 1,
      resNormSq: resSqMin,
      unbracketed: false,
      converged: unreg.converged !== false,
    };
  }

  const resSqTarget = chi2Target * resSqMin;
  // If target >= ||b||^2, no finite positive mu can reach target (x -> 0 gives ||b||^2)
  if (resSqTarget >= bNormSq) {
    return {
      x: unreg.x,
      mu: 0,
      chi2: 1,
      resNormSq: resSqMin,
      unbracketed: true,
      converged: unreg.converged !== false,
    };
  }

  const gp = gram || new NNLSGramWorkspace(m, n);
  gp.load(A, b, Gfull);
  gp.setActive(A, unreg.activeIndices, unreg.nPassive);

  const f = (logMu) => {
    const mu = Math.exp(logMu);
    if (!Number.isFinite(mu)) {
      return Number.NaN;
    }
    const { resSq } = solveGramOrQr(gp, A, m, n, b, mu);
    return (resSq - resSqTarget) / resSqTarget;
  };

  const { a, b: bEnd, fa, fb } = bracketRootMonotonic(f, -4.0, 1.0, {
    dilate: 1.5,
    mono: 1,
    maxiters: 6,
  });

  let logMuFinal;
  let relErrFinal;
  let unbracketed = false;

  if (fa * fb < 0) {
    const rooted = brentRoot(f, a, bEnd, fa, fb, {
      xatol: 0,
      xrtol: 0,
      ftol: 1e-3 * (chi2Target - 1),
      maxiters: 100,
    });
    logMuFinal = rooted.x;
    relErrFinal = rooted.fx;
  } else {
    unbracketed = true;
    if (!Number.isFinite(fa)) {
      logMuFinal = bEnd;
      relErrFinal = fb;
    } else if (!Number.isFinite(fb)) {
      logMuFinal = a;
      relErrFinal = fa;
    } else if (Math.abs(fa) < Math.abs(fb)) {
      logMuFinal = a;
      relErrFinal = fa;
    } else {
      logMuFinal = bEnd;
      relErrFinal = fb;
    }
  }

  if (Number.isFinite(relErrFinal)) {
    const muFinal = Math.exp(logMuFinal);
    const polished = nnlsSolve(A, m, n, b, muFinal, {
      seedActive: gp.P,
      seedCount: gp.np,
    });
    return {
      x: polished.x,
      mu: muFinal,
      chi2: chi2Ratio(polished.resNormSq, resSqMin),
      resNormSq: polished.resNormSq,
      unbracketed,
      converged: polished.converged,
    };
  }

  return {
    x: unreg.x,
    mu: 0,
    chi2: 1,
    resNormSq: resSqMin,
    unbracketed: true,
    converged: unreg.converged !== false,
  };
}

// ============================================================================
// L-Curve Regularized NNLS ported faithfully from DECAES.jl lsqnonneg_lcurve!
// ============================================================================

/**
 * Analytic signed curvature kappa and tangent angular velocity omega of the log-log L-curve
 * P(t) = (log ||Ax-b||^2, log ||x||^2) at t = log(mu). Exact port of DECAES.lcurve_geometry.
 */
export function lcurveGeometry(xiSq, etaSq, q, mu) {
  const rho = mu * mu;
  const rhoEtaSq = rho * etaSq;
  const H = Math.hypot(xiSq, rhoEtaSq);
  const c = xiSq / H;
  const d = rhoEtaSq / H;
  const z = 2 * ((rho * q) / etaSq);
  const u = c - z * (c + d);
  return {
    kappa: (c * d * u) / z,
    omega: 2 * d * u,
  };
}

function menger(Pj, Pk, Pl) {
  const dxjk = Pj[0] - Pk[0];
  const dyjk = Pj[1] - Pk[1];
  const dxkl = Pk[0] - Pl[0];
  const dykl = Pk[1] - Pl[1];
  const dxlj = Pl[0] - Pj[0];
  const dylj = Pl[1] - Pj[1];
  const djk2 = dxjk * dxjk + dyjk * dyjk;
  const dkl2 = dxkl * dxkl + dykl * dykl;
  const dlj2 = dxlj * dxlj + dylj * dylj;
  const cross = dxjk * dykl - dyjk * dxkl;
  return (2 * cross) / Math.sqrt(djk2 * dkl2 * dlj2);
}

function stateCurvature(pj, pk, pl) {
  const Pj = pj.P;
  const Pk = pk.P;
  const Pl = pl.P;
  if (
    !Number.isFinite(pj.kappa) ||
    !Number.isFinite(pk.kappa) ||
    !Number.isFinite(pl.kappa) ||
    !Number.isFinite(Pj[0]) ||
    !Number.isFinite(Pj[1]) ||
    !Number.isFinite(Pk[0]) ||
    !Number.isFinite(Pk[1]) ||
    !Number.isFinite(Pl[0]) ||
    !Number.isFinite(Pl[1])
  ) {
    return Number.NEGATIVE_INFINITY;
  }
  const dxjk = Pj[0] - Pk[0];
  const dyjk = Pj[1] - Pk[1];
  const dxkl = Pk[0] - Pl[0];
  const dykl = Pk[1] - Pl[1];
  const dxlj = Pl[0] - Pj[0];
  const dylj = Pl[1] - Pj[1];
  const njk = Math.hypot(dxjk, dyjk);
  const nkl = Math.hypot(dxkl, dykl);
  const nlj = Math.hypot(dxlj, dylj);
  const scale =
    1 + Math.max(Math.hypot(Pj[0], Pj[1]), Math.hypot(Pk[0], Pk[1]), Math.hypot(Pl[0], Pl[1]));
  const cross = Math.abs(dxjk * dykl - dyjk * dxkl);
  if (Math.min(njk, nkl, nlj) <= SQRT_EPS * scale || cross <= SQRT_EPS * njk * nkl) {
    return pj.sig === pk.sig && pk.sig === pl.sig ? pk.kappa : Number.NEGATIVE_INFINITY;
  }
  return menger(Pj, Pk, Pl);
}

function goldenState(ts, ps, kappaOut) {
  return {
    t: ts,
    p: ps,
    C: [stateCurvature(ps[0], ps[1], ps[2]), stateCurvature(ps[1], ps[2], ps[3])],
    kappaOut,
  };
}

function contractLeft(state) {
  return state.C[1] < 0 || state.C[0] > state.C[1];
}

function isEqualSignature(state) {
  const { p } = state;
  return p[0].sig === p[1].sig && p[1].sig === p[2].sig && p[2].sig === p[3].sig;
}

function isAdmissible(pt, t, maxLogSlope) {
  return pt.kappa > 0 && pt.P[0] - pt.P[1] - 2 * t <= maxLogSlope;
}

function isConverged(state, xtol, Ptol) {
  const dt = Math.abs(state.t[3] - state.t[0]);
  const dP = Math.hypot(state.p[0].P[0] - state.p[3].P[0], state.p[0].P[1] - state.p[3].P[1]);
  return dt < xtol || dP < Ptol;
}

function isSaturated(pt, P0, sig0) {
  if (!Number.isFinite(pt.P[1])) {
    return true;
  }
  return (
    pt.sig === sig0 &&
    Math.max(Math.abs(pt.P[0] - P0[0]), Math.abs(pt.P[1] - P0[1])) <= SQRT_EPS
  );
}

function finiteElse(a, b) {
  return Number.isFinite(a) ? a : b;
}

function stateRank(state) {
  const r0 = Math.max(0, finiteElse(state.p[1].omega, 0), finiteElse(state.p[2].omega, 0));
  const r1 = Math.max(
    finiteElse(state.C[0], -Number.MAX_VALUE),
    finiteElse(state.C[1], -Number.MAX_VALUE),
  );
  const r2 = state.t[0] - state.t[3];
  return [r0, r1, r2];
}

function rankGreater(a, b) {
  if (a[0] !== b[0]) return a[0] > b[0];
  if (a[1] !== b[1]) return a[1] > b[1];
  return a[2] > b[2];
}

function bestCorner(state, maxLogSlope) {
  const { t, p, kappaOut } = state;
  const ks = [kappaOut[0], p[0].kappa, p[1].kappa, p[2].kappa, p[3].kappa, kappaOut[1]];
  let bestT = Number.NaN;
  let bestK = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < 4; i += 1) {
    const ki = ks[i + 1];
    if (ki > bestK && ki > ks[i] && ki > ks[i + 2] && isAdmissible(p[i], t[i], maxLogSlope)) {
      bestT = t[i];
      bestK = ki;
    }
  }
  return bestT;
}

function tangentAngle(pt, t) {
  return -Math.atan(Math.exp(pt.P[0] - pt.P[1] - 2 * t));
}

function moveLeft(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = (PHI * t[0] + t[2]) / (PHI + 1);
  return goldenState([t[0], tNew, t[1], t[2]], [p[0], evalPoint(tNew), p[1], p[2]], [
    kappaOut[0],
    p[3].kappa,
  ]);
}

function moveRight(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = (PHI * t[3] + t[1]) / (PHI + 1);
  return goldenState([t[1], t[2], tNew, t[3]], [p[1], p[2], evalPoint(tNew), p[3]], [
    p[0].kappa,
    kappaOut[1],
  ]);
}

function expandLeft(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = t[0] - (t[3] - t[0]) * INV_PHI;
  return goldenState([tNew, t[0], t[1], t[3]], [evalPoint(tNew), p[0], p[1], p[3]], [
    Number.POSITIVE_INFINITY,
    kappaOut[1],
  ]);
}

function expandRight(evalPoint, state) {
  const { t, p, kappaOut } = state;
  const tNew = t[3] + (t[3] - t[0]) * INV_PHI;
  return goldenState([t[0], t[2], t[3], tNew], [p[0], p[2], p[3], evalPoint(tNew)], [
    kappaOut[0],
    Number.POSITIVE_INFINITY,
  ]);
}

function expandToReversal(evalPoint, initState, left, P0, sig0, budget, L, U) {
  let state = initState;
  let best = state;
  let bestR = stateRank(best);
  let prev = contractLeft(state);

  for (let k = 1; k <= budget; k += 1) {
    const tNext = left
      ? state.t[0] - (state.t[3] - state.t[0]) * INV_PHI
      : state.t[3] + (state.t[3] - state.t[0]) * INV_PHI;
    if (!(L < tNext && tNext < U)) {
      return { found: false, candidate: state, nextState: state, chainBest: best, spent: k - 1 };
    }
    const expanded = left ? expandLeft(evalPoint, state) : expandRight(evalPoint, state);
    if (isSaturated(left ? expanded.p[0] : expanded.p[3], P0, sig0)) {
      return { found: false, candidate: state, nextState: state, chainBest: best, spent: k };
    }
    if (contractLeft(expanded) !== prev) {
      const kappaOut = left
        ? [expanded.p[0].kappa, state.kappaOut[1]]
        : [state.kappaOut[0], expanded.p[3].kappa];
      const candidate = { t: state.t, p: state.p, C: state.C, kappaOut };
      return { found: true, candidate, nextState: expanded, chainBest: best, spent: k };
    }
    const rExp = stateRank(expanded);
    if (rankGreater(rExp, bestR)) {
      best = expanded;
      bestR = rExp;
    }
    prev = contractLeft(expanded);
    state = expanded;
  }

  return { found: false, candidate: state, nextState: state, chainBest: best, spent: budget };
}

function lcurveLocalize(evalPoint, stateStack, initState, { xtol, Ptol, maxLogSlope }) {
  let state = initState;
  while (true) {
    const { t, p } = state;
    const ki = Math.max(p[1].kappa, p[2].kappa);
    if (isEqualSignature(state) && ki > Math.max(p[0].kappa, p[3].kappa)) {
      const res = brentMinimize((s) => -evalPoint(s).kappa, t[0], t[3], {
        xatol: xtol / 4,
        xrtol: 0,
        maxiters: 40,
      });
      if (
        res.hi - res.lo <= xtol &&
        res.lo < res.x &&
        res.x < res.hi &&
        evalPoint(res.x).kappa > Math.max(evalPoint(res.lo).kappa, evalPoint(res.hi).kappa) &&
        evalPoint(res.x).kappa >= ki &&
        isAdmissible(evalPoint(res.x), res.x, maxLogSlope)
      ) {
        return res.x;
      }
    }
    if (isConverged(state, xtol, Ptol)) {
      return bestCorner(state, maxLogSlope);
    }
    stateStack.push(state);
    state = contractLeft(state) ? moveLeft(evalPoint, state) : moveRight(evalPoint, state);
  }
}

function lcurveCertify(evalPoint, initState, { xtol, Ptol, maxLogSlope, maxBacktrack }) {
  const stack = [];
  let state = initState;
  for (let b = 0; b <= maxBacktrack; b += 1) {
    const t = lcurveLocalize(evalPoint, stack, state, { xtol, Ptol, maxLogSlope });
    if (!Number.isNaN(t)) {
      return t;
    }
    if (stack.length === 0) {
      break;
    }
    // Pop oldest (largest discarded sibling bracket), matching DECAES popfirst!
    const parent = stack.shift();
    state = contractLeft(parent) ? moveRight(evalPoint, parent) : moveLeft(evalPoint, parent);
  }
  return Number.NaN;
}

function certifySpan(evalPoint, a, c, delta, L, U, opts) {
  if (!(c - a > 0)) {
    return Number.NaN;
  }
  const ts = [a, a + (c - a) * INV_PHI2, a + (c - a) * INV_PHI, c];
  const kappaOut = [
    a - delta >= L ? evalPoint(a - delta).kappa : Number.POSITIVE_INFINITY,
    c + delta <= U ? evalPoint(c + delta).kappa : Number.POSITIVE_INFINITY,
  ];
  const state = goldenState(
    ts,
    [evalPoint(ts[0]), evalPoint(ts[1]), evalPoint(ts[2]), evalPoint(ts[3])],
    kappaOut,
  );
  return lcurveCertify(evalPoint, state, opts);
}

function pairLess(a, b) {
  if (a[0] !== b[0]) return a[0] < b[0];
  return a[1] < b[1];
}

function pairGreater(a, b) {
  if (a[0] !== b[0]) return a[0] > b[0];
  return a[1] > b[1];
}

function lcurveSweep(evalPoint, L, U, opts) {
  const { nsweep, maxCandidates, maxLogSlope } = opts;
  if (nsweep < 3) {
    return Number.NaN;
  }
  const delta = (U - L) / (nsweep - 1);

  // Pass 1: intervals of largest positive net tangent rotation
  let prev = [Number.POSITIVE_INFINITY, 0];
  for (let c = 0; c < maxCandidates; c += 1) {
    let best = [0, 0];
    for (let i = 1; i <= nsweep - 1; i += 1) {
      const xi = L + (i - 1) * delta;
      const rot = tangentAngle(evalPoint(xi + delta), xi + delta) - tangentAngle(evalPoint(xi), xi);
      const cand = [rot, -i];
      if (pairLess(cand, prev) && pairGreater(cand, best)) {
        best = cand;
      }
    }
    if (best[1] === 0) {
      break;
    }
    prev = best;
    const a = L + (-best[1] - 1) * delta;
    let y = certifySpan(evalPoint, a, a + delta, delta, L, U, opts);
    if (!Number.isNaN(y)) return y;
    y = certifySpan(evalPoint, Math.max(a - delta, L), Math.min(a + 2 * delta, U), delta, L, U, opts);
    if (!Number.isNaN(y)) return y;
  }

  // Pass 2: sampled discrete maxima of analytic curvature kappa
  prev = [Number.POSITIVE_INFINITY, 0];
  for (let c = 0; c < maxCandidates; c += 1) {
    let best = [Number.NEGATIVE_INFINITY, 0];
    for (let i = 2; i <= nsweep - 1; i += 1) {
      const xi = L + (i - 1) * delta;
      const p = evalPoint(xi);
      if (
        !(
          p.kappa >= evalPoint(xi - delta).kappa &&
          p.kappa > evalPoint(xi + delta).kappa &&
          isAdmissible(p, xi, maxLogSlope)
        )
      ) {
        continue;
      }
      const cand = [p.kappa, -i];
      if (pairLess(cand, prev) && pairGreater(cand, best)) {
        best = cand;
      }
    }
    if (best[1] === 0) {
      break;
    }
    prev = best;
    const tj = L + (-best[1] - 1) * delta;
    const y = certifySpan(evalPoint, tj - delta, tj + delta, delta, L, U, opts);
    if (!Number.isNaN(y)) return y;
  }

  return Number.NaN;
}

/**
 * Compute Tikhonov-regularized NNLS using DECAES v0.7.1 L-curve corner certification
 * (Cultrera & Callegaro 2020 + analytic curvature, slope guard tau = 10, backtracking,
 * and sweep fallback). Returns mu = 0 (unregularized) when no admissible corner exists.
 */
export function lsqnonnegLcurve(
  A,
  m,
  n,
  b,
  {
    maxSlope = LCURVE_SLOPE_MAX_DEFAULT,
    initWidth = 1.0,
    xtol = 1e-4,
    Ptol = 1e-4,
    maxExpand = 64,
    maxBacktrack = 4,
    nsweep = 32,
    maxCandidates = 8,
    gram = null,
    Gfull = null,
    seedUnreg = null,
  } = {},
) {
  const unreg = seedUnreg || nnlsSolve(A, m, n, b, 0);
  const xiSq0 = unreg.resNormSq;
  const etaSq0 = unreg.seminormSq;
  let bNormSq = 0;
  for (let i = 0; i < m; i += 1) {
    bNormSq += b[i] * b[i];
  }

  if (xiSq0 <= EPS * bNormSq || etaSq0 <= 0) {
    return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0, converged: unreg.converged !== false };
  }

  const gp = gram || new NNLSGramWorkspace(m, n);
  gp.load(A, b, Gfull);
  gp.setActive(A, unreg.activeIndices, unreg.nPassive);
  const sig0 = gp.activeSignature();

  const P0 = [Math.log(xiSq0), Math.log(etaSq0)];
  const t0 = 0.5 * (P0[0] - P0[1]);

  let lowerBound = Number.NEGATIVE_INFINITY;
  let upperBound = Number.POSITIVE_INFINITY;
  if (Number.isFinite(maxSlope)) {
    if ((maxSlope + 4) * xiSq0 > maxSlope * bNormSq) {
      return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0 };
    }
    let cPosSq = 0;
    for (let j = 0; j < n; j += 1) {
      const cj = gp.c[j] > 0 ? gp.c[j] : 0;
      cPosSq += cj * cj;
    }
    let logC;
    if (Number.isFinite(cPosSq) && cPosSq > 0) {
      logC = Math.log(cPosSq);
    } else if (gp.cScale > 0) {
      const invCmax = 1 / gp.cScale;
      let scaledSq = 0;
      for (let j = 0; j < n; j += 1) {
        const cj = gp.c[j] > 0 ? gp.c[j] * invCmax : 0;
        scaledSq += cj * cj;
      }
      logC = 2 * Math.log(gp.cScale) + Math.log(scaledSq);
    } else {
      return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0 };
    }
    lowerBound = t0 - 0.5 * Math.log(maxSlope);
    upperBound = 0.5 * (logC + Math.log(Math.min(maxSlope / xiSq0, (maxSlope + 2) / bNormSq)));
  }

  const L = Math.max(LOG_MIN_NORMAL_HALF, lowerBound);
  const U = Math.min(LOG_MAX_FINITE_HALF, upperBound);
  if (!(L < U)) {
    return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0 };
  }

  // Point cache matching DECAES GrowableCache with 10*eps approximate key lookup
  const cacheT = [];
  const cacheP = [];
  const evalPoint = (t) => {
    for (let i = 0; i < cacheT.length; i += 1) {
      const ti = cacheT[i];
      if (Math.abs(t - ti) <= 10 * EPS * Math.max(1, Math.abs(t), Math.abs(ti))) {
        return cacheP[i];
      }
    }
    const mu = Math.exp(t);
    const solved = solveGramOrQr(gp, A, m, n, b, mu);
    const { kappa, omega } = lcurveGeometry(solved.resSq, solved.seminormSq, solved.invQuadForm, mu);
    const pt = {
      P: [Math.log(solved.resSq), Math.log(solved.seminormSq)],
      kappa,
      omega,
      sig: solved.sig,
    };
    cacheT.push(t);
    cacheP.push(pt);
    return pt;
  };

  const maxLogSlope = Math.log(maxSlope);
  const searchOpts = { xtol, Ptol, maxLogSlope, maxBacktrack, nsweep, maxCandidates };

  // Initial golden bracket around seed t0
  const span = U - L;
  const delta = Math.min(initWidth, span * (1 - 2 * EPS));
  const ts = Math.min(Math.max(t0, L + delta * INV_PHI2), U - delta * INV_PHI);
  const tVec = [ts - delta * INV_PHI2, ts, ts + delta * INV_PHI3, ts + delta * INV_PHI];
  const init = goldenState(
    tVec,
    [evalPoint(tVec[0]), evalPoint(tVec[1]), evalPoint(tVec[2]), evalPoint(tVec[3])],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  );

  let best = init;
  let bestR = stateRank(best);
  const firstDir = contractLeft(init);
  let logMuFinal = Number.NaN;

  for (const left of [firstDir, !firstDir]) {
    let state = init;
    let budget = maxExpand;
    while (budget > 0) {
      const exp = expandToReversal(evalPoint, state, left, P0, sig0, budget, L, U);
      budget -= exp.spent;
      const rChain = stateRank(exp.chainBest);
      if (rankGreater(rChain, bestR)) {
        best = exp.chainBest;
        bestR = rChain;
      }
      if (!exp.found) {
        break;
      }
      const certified = lcurveCertify(evalPoint, exp.candidate, searchOpts);
      if (!Number.isNaN(certified)) {
        logMuFinal = certified;
        break;
      }
      state = exp.nextState;
    }
    if (!Number.isNaN(logMuFinal)) {
      break;
    }
  }

  if (Number.isNaN(logMuFinal)) {
    logMuFinal = lcurveCertify(evalPoint, best, searchOpts);
  }
  if (Number.isNaN(logMuFinal)) {
    logMuFinal = lcurveSweep(evalPoint, L, U, searchOpts);
  }

  if (Number.isNaN(logMuFinal)) {
    return { x: unreg.x, mu: 0, chi2: 1, resNormSq: xiSq0, converged: unreg.converged !== false };
  }

  const muFinal = Math.exp(logMuFinal);
  const polished = nnlsSolve(A, m, n, b, muFinal, {
    seedActive: gp.P,
    seedCount: gp.np,
  });
  return {
    x: polished.x,
    mu: muFinal,
    chi2: chi2Ratio(polished.resNormSq, xiSq0),
    resNormSq: polished.resNormSq,
    converged: polished.converged,
  };
}
