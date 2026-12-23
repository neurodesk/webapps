// Pure-JS multi-echo complex, multi-echo magnitude, and Dixon water/fat pair solvers.
import { computeFatDephasing } from './spectrum.js';

export const MODES = Object.freeze(['multi-echo-complex', 'multi-echo-mag', 'dixon-pair']);
export const COMPLEX_ESTIMATORS = Object.freeze(['signed-unbiased', 'non-negative']);
export const FAT_DOMINANCE_MODES = Object.freeze(['water-dominant', 'full-range', 'fat-dominant']);

export const MAX_MASK_VOXELS = 4_000_000;
const MAX_COARSE_BYTES = 256 * 1024 * 1024;
const TOP_K_CANDIDATES = 6;
const MAX_DESIGN_COND = 1e6;
const SIGNED_CLAMP_MIN = -10.0;
const SIGNED_CLAMP_MAX = 110.0;
const FLOAT32_MAX = 3.4028234e38;

function isFloat32Finite(v) {
  return Number.isFinite(v) && Math.abs(v) <= FLOAT32_MAX;
}

function isStrictlyUniformTiming(timingMeta) {
  if (!timingMeta?.isUniform) return false;
  const deltaMs = timingMeta.meanDeltaMs ?? timingMeta.minDeltaMs;
  if (!(deltaMs > 0)) return false;
  if (Number.isFinite(timingMeta.minDeltaMs) && Number.isFinite(timingMeta.maxDeltaMs)) {
    const relDiff = (timingMeta.maxDeltaMs - timingMeta.minDeltaMs) / deltaMs;
    if (relDiff > 1e-4) return false;
    const nSteps =
      timingMeta.count > 1
        ? timingMeta.count - 1
        : timingMeta.teMs?.length > 1
          ? timingMeta.teMs.length - 1
          : 1;
    const maxStepErr = Math.max(
      Math.abs(timingMeta.maxDeltaMs - deltaMs),
      Math.abs(deltaMs - timingMeta.minDeltaMs),
    );
    const cumPhaseRad = (2 * Math.PI * maxStepErr * nSteps) / deltaMs;
    if (cumPhaseRad > 0.01) return false;
  }
  return true;
}

/**
 * Resolve the effective off-resonance search half-width (Hz). For uniform echo
 * spacing ΔTE, the complex multi-echo objective is strictly periodic with alias
 * period `1 / ΔTE`; clamping `maxOffResonanceHz` to the Nyquist half-period
 * `1 / (2 * ΔTE)` searches one unique alias-free period instead of evaluating
 * duplicate periodic replicas.
 */
export function resolveOffResonanceBound(maxOffResonanceHz = 300, timingMeta = null) {
  const requestedHz = Number(maxOffResonanceHz);
  if (!Number.isFinite(requestedHz) || requestedHz <= 0 || requestedHz > 2000) {
    throw new Error(`maxOffResonanceHz must lie in (0, 2000] Hz (got ${maxOffResonanceHz}).`);
  }
  if (isStrictlyUniformTiming(timingMeta)) {
    const deltaMs = timingMeta.meanDeltaMs ?? timingMeta.minDeltaMs;
    const aliasPeriodHz = 1000.0 / deltaMs;
    const nyquistHz = 0.5 * aliasPeriodHz;
    if (requestedHz > nyquistHz + 1e-6) {
      return {
        requestedHz,
        effectiveHz: nyquistHz,
        aliasPeriodHz,
        nyquistHz,
        clamped: true,
        periodic: true,
      };
    }
    const periodic = requestedHz >= nyquistHz - 1e-6;
    return {
      requestedHz,
      effectiveHz: periodic ? nyquistHz : requestedHz,
      aliasPeriodHz,
      nyquistHz,
      clamped: false,
      periodic,
    };
  }
  return {
    requestedHz,
    effectiveHz: requestedHz,
    aliasPeriodHz: null,
    nyquistHz: null,
    clamped: false,
    periodic: false,
  };
}

/**
 * Wrap an off-resonance frequency modulo `wrapPeriodHz` into the canonical
 * half-open Nyquist interval `(-wrapPeriodHz / 2, +wrapPeriodHz / 2]`.
 */
export function canonicalizePeriodicPsi(psi, wrapPeriodHz) {
  if (!(wrapPeriodHz > 0)) return psi;
  const half = 0.5 * wrapPeriodHz;
  let wrapped = ((((psi + half) % wrapPeriodHz) + wrapPeriodHz) % wrapPeriodHz) - half;
  if (wrapped <= -half + 1e-12) wrapped = half;
  return wrapped === 0 ? 0 : wrapped;
}

/**
 * Build a uniform odd-length off-resonance grid spanning [-maxHz, +maxHz] with step <= 10 Hz
 * so 0 Hz is always an exact grid point.
 */
export function buildOffResonanceGrid(maxOffResonanceHz = 300, maxStepHz = 10) {
  const maxHz = Number(maxOffResonanceHz);
  if (!Number.isFinite(maxHz) || maxHz <= 0 || maxHz > 2000) {
    throw new Error(`maxOffResonanceHz must lie in (0, 2000] Hz (got ${maxOffResonanceHz}).`);
  }
  const halfSteps = Math.max(4, Math.ceil(maxHz / maxStepHz));
  const count = 2 * halfSteps + 1;
  const grid = new Float64Array(count);
  const step = maxHz / halfSteps;
  for (let i = 0; i < count; i++) {
    grid[i] = (i - halfSteps) * step;
  }
  grid[halfSteps] = 0.0;
  return { grid, step, halfSteps };
}

/**
 * Build an R2* coarse grid spanning [0, maxR2Star] (s^-1).
 */
export function buildR2StarGrid(maxR2Star = 300, count = 13) {
  const maxVal = Number(maxR2Star);
  if (!Number.isFinite(maxVal) || maxVal <= 0 || maxVal > 2000) {
    throw new Error(`maxR2Star must lie in (0, 2000] s^-1 (got ${maxR2Star}).`);
  }
  const grid = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    grid[i] = (maxVal * i) / (count - 1);
  }
  return grid;
}

/**
 * Precompute the 2x2 real normal matrix M = Re(B^H B), its inverse, and condition number
 * for B(r2) = [exp(-r2*t), c(t)*exp(-r2*t)].
 */
function buildDesignAtR2(teSec, cRe, cIm, r2) {
  const E = teSec.length;
  const a0 = new Float64Array(E);
  const a1Re = new Float64Array(E);
  const a1Im = new Float64Array(E);
  let m00 = 0;
  let m01 = 0;
  let m11 = 0;
  for (let e = 0; e < E; e++) {
    const dec = Math.exp(-r2 * teSec[e]);
    const b1r = cRe[e] * dec;
    const b1i = cIm[e] * dec;
    a0[e] = dec;
    a1Re[e] = b1r;
    a1Im[e] = b1i;
    m00 += dec * dec;
    m01 += dec * b1r;
    m11 += b1r * b1r + b1i * b1i;
  }
  const trace = m00 + m11;
  const diff = m00 - m11;
  const disc = Math.sqrt(diff * diff + 4 * m01 * m01);
  const lamMax = 0.5 * (trace + disc);
  const lamMin = 0.5 * (trace - disc);
  const det = m00 * m11 - m01 * m01;
  const cond = lamMin > 1e-30 ? lamMax / lamMin : Infinity;
  const i00 = det > 1e-30 ? m11 / det : 0;
  const i01 = det > 1e-30 ? -m01 / det : 0;
  const i11 = det > 1e-30 ? m00 / det : 0;
  return { r2, a0, a1Re, a1Im, m00, m01, m11, i00, i01, i11, det, cond };
}

/**
 * Exact closed-form active-set non-negative shared-phase fit for demodulated signal z = (zRe, zIm)
 * at precomputed design `D` with signal energy `ez = sum(zRe^2 + zIm^2)`.
 *
 * Solves min_{W>=0, F>=0, phi0} || z - exp(i*phi0) * (W*a0 + F*a1) ||_2^2 in exact closed form
 * across the 3 active-set faces (interior W>0,F>0 via 2x2 symmetric eigenproblem; F=0; W=0),
 * then also computes the signed phase-constrained projection (wSigned, fSigned) at the physical phi0.
 */
export function evalSharedPhaseFromDesign(zRe, zIm, ez, D, out) {
  const E = zRe.length;
  const { a0, a1Re, a1Im, m00, m11, i00, i01, i11, det } = D;
  let vr0 = 0;
  let vi0 = 0;
  let vr1 = 0;
  let vi1 = 0;
  for (let e = 0; e < E; e++) {
    const zr = zRe[e];
    const zi = zIm[e];
    const d0 = a0[e];
    const b1r = a1Re[e];
    const b1i = a1Im[e];
    vr0 += d0 * zr;
    vi0 += d0 * zi;
    // B^H z = conj(b1) * z = (b1r - i*b1i)*(zr + i*zi)
    vr1 += b1r * zr + b1i * zi;
    vi1 += b1r * zi - b1i * zr;
  }

  // Boundary faces: F = 0 (pure water) and W = 0 (pure fat)
  const gW = m00 > 1e-30 ? (vr0 * vr0 + vi0 * vi0) / m00 : 0;
  const gF = m11 > 1e-30 ? (vr1 * vr1 + vi1 * vi1) / m11 : 0;

  let bestGain = -1;
  let wNN = 0;
  let fNN = 0;
  let phi0 = 0;

  // Interior face: W > 0, F > 0 via 2x2 symmetric eigenproblem H = V^T M^-1 V
  if (det > 1e-30) {
    const h00 = i00 * vr0 * vr0 + 2 * i01 * vr0 * vr1 + i11 * vr1 * vr1;
    const h11 = i00 * vi0 * vi0 + 2 * i01 * vi0 * vi1 + i11 * vi1 * vi1;
    const h01 = i00 * vr0 * vi0 + i01 * (vr0 * vi1 + vi0 * vr1) + i11 * vr1 * vi1;
    const diff = h00 - h11;
    const lamMax = 0.5 * (h00 + h11 + Math.sqrt(diff * diff + 4 * h01 * h01));
    if (lamMax > 0) {
      // Exact unnormalized top eigenvector [ux, uy] of H without trig calls; scale-relative degeneracy check
      let ux;
      let uy;
      if (diff >= 0) {
        ux = lamMax - h11;
        uy = h01;
      } else {
        ux = h01;
        uy = lamMax - h00;
      }
      const uNormSq = ux * ux + uy * uy;
      const scaleTol = 1e-24 * lamMax * lamMax;
      if (uNormSq > scaleTol) {
        const b0 = ux * vr0 + uy * vi0;
        const b1 = ux * vr1 + uy * vi1;
        let w = i00 * b0 + i01 * b1;
        let f = i01 * b0 + i11 * b1;
        if (w + f < 0) {
          w = -w;
          f = -f;
          ux = -ux;
          uy = -uy;
        }
        if (w >= 0 && f >= 0) {
          bestGain = lamMax;
          if (out) {
            const invNorm = 1 / Math.sqrt(uNormSq);
            wNN = w * invNorm;
            fNN = f * invNorm;
            phi0 = Math.atan2(uy, ux);
          }
        }
      } else {
        // Truly isotropic H (h00 == h11, h01 == 0): choose phi = 0
        let w = i00 * vr0 + i01 * vr1;
        let f = i01 * vr0 + i11 * vr1;
        let phi = 0;
        if (w + f < 0) {
          w = -w;
          f = -f;
          phi = Math.PI;
        }
        if (w >= 0 && f >= 0) {
          bestGain = lamMax;
          if (out) {
            wNN = w;
            fNN = f;
            phi0 = phi;
          }
        }
      }
    }
  }

  if (bestGain < 0) {
    if (gW >= gF) {
      bestGain = gW;
      if (out) {
        wNN = m00 > 1e-30 ? Math.hypot(vr0, vi0) / m00 : 0;
        fNN = 0;
        phi0 = Math.atan2(vi0, vr0);
      }
    } else {
      bestGain = gF;
      if (out) {
        wNN = 0;
        fNN = m11 > 1e-30 ? Math.hypot(vr1, vi1) / m11 : 0;
        phi0 = Math.atan2(vi1, vr1);
      }
    }
  }

  const sse = ez > bestGain ? ez - bestGain : 0;
  if (out) {
    out.sse = sse;
    out.wNN = wNN;
    out.fNN = fNN;
    out.phi0 = phi0;
    // Signed phase-constrained projection at the physically optimal phi0 (zero-mean unbiased at 0% & 100%)
    if (det > 1e-30) {
      const cp = Math.cos(phi0);
      const sp = Math.sin(phi0);
      const bs0 = cp * vr0 + sp * vi0;
      const bs1 = cp * vr1 + sp * vi1;
      out.wSigned = i00 * bs0 + i01 * bs1;
      out.fSigned = i01 * bs0 + i11 * bs1;
    } else {
      out.wSigned = wNN;
      out.fSigned = fNN;
    }
  }
  return sse;
}

/**
 * Evaluate exact shared-phase non-negative residual vector r = [rRe..., rIm...] (length 2*E)
 * at continuous (psi, r2) for Gauss-Newton / LM refinement on a unit-scaled voxel signal (yRe, yIm).
 */
function evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, psi, r2, out, residualVec) {
  const E = teSec.length;
  const twoPi = 2 * Math.PI;
  const zRe = out._zRe;
  const zIm = out._zIm;
  const a0 = out._a0;
  const a1Re = out._a1Re;
  const a1Im = out._a1Im;

  let m00 = 0;
  let m01 = 0;
  let m11 = 0;
  for (let e = 0; e < E; e++) {
    const t = teSec[e];
    const ang = -twoPi * psi * t;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    zRe[e] = yRe[e] * ca - yIm[e] * sa;
    zIm[e] = yRe[e] * sa + yIm[e] * ca;

    const dec = Math.exp(-r2 * t);
    const b1r = cRe[e] * dec;
    const b1i = cIm[e] * dec;
    a0[e] = dec;
    a1Re[e] = b1r;
    a1Im[e] = b1i;
    m00 += dec * dec;
    m01 += dec * b1r;
    m11 += b1r * b1r + b1i * b1i;
  }

  const det = m00 * m11 - m01 * m01;
  out._D.m00 = m00;
  out._D.m01 = m01;
  out._D.m11 = m11;
  out._D.det = det;
  out._D.i00 = det > 1e-30 ? m11 / det : 0;
  out._D.i01 = det > 1e-30 ? -m01 / det : 0;
  out._D.i11 = det > 1e-30 ? m00 / det : 0;

  const sse = evalSharedPhaseFromDesign(zRe, zIm, ey, out._D, out);
  if (residualVec) {
    const cp = Math.cos(out.phi0);
    const sp = Math.sin(out.phi0);
    const w = out.wNN;
    const f = out.fNN;
    for (let e = 0; e < E; e++) {
      const modRe = w * a0[e] + f * a1Re[e];
      const modIm = f * a1Im[e];
      const predZRe = cp * modRe - sp * modIm;
      const predZIm = sp * modRe + cp * modIm;
      const ang = twoPi * psi * teSec[e];
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const predRe = predZRe * ca - predZIm * sa;
      const predIm = predZRe * sa + predZIm * ca;
      residualVec[e] = yRe[e] - predRe;
      residualVec[E + e] = yIm[e] - predIm;
    }
  }
  return sse;
}

function makeScratch(E) {
  const _a0 = new Float64Array(E);
  const _a1Re = new Float64Array(E);
  const _a1Im = new Float64Array(E);
  return {
    sse: 0,
    wNN: 0,
    fNN: 0,
    phi0: 0,
    wSigned: 0,
    fSigned: 0,
    _zRe: new Float64Array(E),
    _zIm: new Float64Array(E),
    _a0,
    _a1Re,
    _a1Im,
    _D: { a0: _a0, a1Re: _a1Re, a1Im: _a1Im, m00: 0, m01: 0, m11: 0, i00: 0, i01: 0, i11: 0, det: 0 },
  };
}

/**
 * Compute an active-set projected 2D LM step for minimizing ||r0 + J*[dx, dy]||^2
 * subject to box bounds [xLo, xHi] x [yLo, yHi].
 * When one coordinate sits on a bound with outward-pointing gradient, solves the exact 1D
 * LM step along the free coordinate so bound faces never freeze optimization.
 */
function computeProjectedLmStep(x, y, xLo, xHi, yLo, yHi, j00, j01, j11, g0, g1, lambda) {
  const xFixed = (x <= xLo + 1e-12 && g0 > 0) || (x >= xHi - 1e-12 && g0 < 0);
  const yFixed = (y <= yLo + 1e-12 && g1 > 0) || (y >= yHi - 1e-12 && g1 < 0);
  if (xFixed && yFixed) return { dx: 0, dy: 0, stationary: true };
  if (xFixed) {
    const a11 = j11 + lambda * (j11 > 1e-12 ? j11 : 1e-6);
    return { dx: 0, dy: a11 > 1e-30 ? -g1 / a11 : 0, stationary: false };
  }
  if (yFixed) {
    const a00 = j00 + lambda * (j00 > 1e-12 ? j00 : 1e-6);
    return { dx: a00 > 1e-30 ? -g0 / a00 : 0, dy: 0, stationary: false };
  }
  const a00 = j00 + lambda * (j00 > 1e-12 ? j00 : 1e-6);
  const a11 = j11 + lambda * (j11 > 1e-12 ? j11 : 1e-6);
  const det = a00 * a11 - j01 * j01;
  if (det <= 1e-30) return null;
  return {
    dx: -(a11 * g0 - j01 * g1) / det,
    dy: -(a00 * g1 - j01 * g0) / det,
    stationary: false,
  };
}

/**
 * Bounded damped Gauss-Newton / Levenberg-Marquardt refinement of (psi, r2) on the exact
 * non-negative shared-phase VARPRO residual vector (2*E components), with active-bound projection.
 */
function refineComplexVoxel(yRe, yIm, ey, teSec, cRe, cIm, psiInit, r2Init, psiLo, psiHi, r2Max, scratch, lmBuf) {
  const E = teSec.length;
  const M = 2 * E;
  const r0 = lmBuf.r0;
  const rPsiP = lmBuf.rPsiP;
  const rPsiM = lmBuf.rPsiM;
  const rR2P = lmBuf.rR2P;
  const rR2M = lmBuf.rR2M;
  const rTry = lmBuf.rTry;

  let psi = Math.min(psiHi, Math.max(psiLo, psiInit));
  let r2 = Math.min(r2Max, Math.max(0, r2Init));
  let sse = evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, psi, r2, scratch, r0);
  let lambda = 1e-3;
  let converged = false;

  const hPsi = 1e-2;
  const hR2 = 1e-2;

  for (let iter = 0; iter < 20; iter++) {
    const pPlus = Math.min(psiHi, psi + hPsi);
    const pMinus = Math.max(psiLo, psi - hPsi);
    const dp = pPlus - pMinus;

    const rPlus = Math.min(r2Max, r2 + hR2);
    const rMinus = Math.max(0, r2 - hR2);
    const dr = rPlus - rMinus;

    if (dp > 0) {
      evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, pPlus, r2, scratch, rPsiP);
      evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, pMinus, r2, scratch, rPsiM);
    }
    if (dr > 0) {
      evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, psi, rPlus, scratch, rR2P);
      evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, psi, rMinus, scratch, rR2M);
    }

    let j00 = 0;
    let j01 = 0;
    let j11 = 0;
    let g0 = 0;
    let g1 = 0;
    for (let k = 0; k < M; k++) {
      const jp = dp > 0 ? (rPsiP[k] - rPsiM[k]) / dp : 0;
      const jr = dr > 0 ? (rR2P[k] - rR2M[k]) / dr : 0;
      const rk = r0[k];
      j00 += jp * jp;
      j01 += jp * jr;
      j11 += jr * jr;
      g0 += jp * rk;
      g1 += jr * rk;
    }

    let accepted = false;
    for (let trial = 0; trial < 10; trial++) {
      const step = computeProjectedLmStep(psi, r2, psiLo, psiHi, 0, r2Max, j00, j01, j11, g0, g1, lambda);
      if (!step) {
        lambda *= 10;
        continue;
      }
      if (step.stationary) {
        converged = true;
        accepted = true;
        break;
      }
      const nextPsi = Math.min(psiHi, Math.max(psiLo, psi + step.dx));
      const nextR2 = Math.min(r2Max, Math.max(0, r2 + step.dy));
      const actualDPsi = nextPsi - psi;
      const actualDR2 = nextR2 - r2;

      if (Math.abs(actualDPsi) < 1e-4 && Math.abs(actualDR2) < 1e-4) {
        // Only declare convergence if the projected gradient itself is negligible along free axes
        const projStepFree =
          (Math.abs(step.dx) < 1e-4 || (psi <= psiLo + 1e-12 && step.dx < 0) || (psi >= psiHi - 1e-12 && step.dx > 0)) &&
          (Math.abs(step.dy) < 1e-4 || (r2 <= 1e-12 && step.dy < 0) || (r2 >= r2Max - 1e-12 && step.dy > 0));
        if (projStepFree) {
          converged = true;
          accepted = true;
          break;
        }
        lambda = Math.min(1e10, lambda * 5.0);
        continue;
      }
      const nextSse = evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, nextPsi, nextR2, scratch, rTry);
      if (nextSse < sse) {
        psi = nextPsi;
        r2 = nextR2;
        sse = nextSse;
        for (let k = 0; k < M; k++) r0[k] = rTry[k];
        lambda = Math.max(1e-7, lambda * 0.3);
        accepted = true;
        if (Math.abs(actualDPsi) < 1e-3 && Math.abs(actualDR2) < 1e-3) {
          converged = true;
        }
        break;
      }
      lambda = Math.min(1e10, lambda * 5.0);
    }
    if (converged || !accepted) break;
  }

  sse = evalContinuousSharedPhase(yRe, yIm, ey, teSec, cRe, cIm, psi, r2, scratch, null);
  return { psi, r2, sse, converged };
}

function makeLmBuf(M) {
  return {
    r0: new Float64Array(M),
    rPsiP: new Float64Array(M),
    rPsiM: new Float64Array(M),
    rR2P: new Float64Array(M),
    rR2M: new Float64Array(M),
    rTry: new Float64Array(M),
  };
}

/**
 * Auto-detect phase sign (+1 vs -1) by fitting and continuously refining up to 128 high-SNR
 * in-mask voxels using the ISMRM 6-peak multipeak spectrum under both phase signs (+1 and -1).
 * Throws if the two signs are indistinguishable (e.g. pure-water or single-peak-only data).
 */
export function detectPhaseSign({
  magData,
  phaseData,
  phaseScale,
  phaseOffset,
  tissueMask,
  rssValues,
  teSec,
  timingMeta = null,
  imagingFrequencyMHz,
  maxOffResonanceHz = 300,
  maxR2Star = 300,
}) {
  const N = tissueMask.length;
  const E = teSec.length;

  const maskedIdx = [];
  for (let i = 0; i < N; i++) {
    if (tissueMask[i]) maskedIdx.push(i);
  }
  if (!maskedIdx.length) {
    throw new Error('Tissue mask is empty; cannot detect phase sign.');
  }
  const rssCopy = Float64Array.from(maskedIdx, (i) => rssValues[i]);
  rssCopy.sort();
  const rssCut = rssCopy[Math.floor(rssCopy.length * 0.7)];
  const highIdx = [];
  for (let k = 0; k < maskedIdx.length; k++) {
    const idx = maskedIdx[k];
    if (rssValues[idx] >= rssCut) highIdx.push(idx);
  }
  const target = Math.min(128, highIdx.length);
  const chosen = [];
  for (let k = 0; k < target; k++) {
    chosen.push(highIdx[Math.floor((k * highIdx.length) / target)]);
  }

  // Always use the multipeak ISMRM 6-peak spectrum to break conjugation symmetry
  const { cRe, cIm } = computeFatDephasing(teSec, imagingFrequencyMHz, 'ismrm-6peak', 1);
  const bound = resolveOffResonanceBound(maxOffResonanceHz, timingMeta);
  const effectiveMaxHz = bound.effectiveHz;
  const wrapPeriodHz = bound.periodic ? bound.aliasPeriodHz : 0;
  const { grid: psiGrid, step: psiStep } = buildOffResonanceGrid(effectiveMaxHz, 10);
  const r2Grid = buildR2StarGrid(maxR2Star, 9);
  const designs = Array.from(r2Grid, (r2) => buildDesignAtR2(teSec, cRe, cIm, r2));

  const twoPi = 2 * Math.PI;
  const cosPsi = new Float64Array(psiGrid.length * E);
  const sinPsi = new Float64Array(psiGrid.length * E);
  for (let p = 0; p < psiGrid.length; p++) {
    const psi = psiGrid[p];
    for (let e = 0; e < E; e++) {
      const ang = -twoPi * psi * teSec[e];
      cosPsi[p * E + e] = Math.cos(ang);
      sinPsi[p * E + e] = Math.sin(ang);
    }
  }

  const yRe = new Float64Array(E);
  const yIm = new Float64Array(E);
  const zRe = new Float64Array(E);
  const zIm = new Float64Array(E);
  const scratch = makeScratch(E);
  const lmBuf = makeLmBuf(2 * E);
  const psiRefineHalf = Math.min(25.0, 2.5 * psiStep);

  function evalSign(sign) {
    const residuals = new Float64Array(chosen.length);
    for (let s = 0; s < chosen.length; s++) {
      const vox = chosen[s];
      let sMax = 0;
      for (let e = 0; e < E; e++) {
        const m = magData[e * N + vox];
        if (m > sMax) sMax = m;
      }
      if (sMax <= 0) {
        residuals[s] = 1;
        continue;
      }
      const invS = 1 / sMax;
      let ey = 0;
      for (let e = 0; e < E; e++) {
        const m = magData[e * N + vox] * invS;
        const ph = sign * (phaseData[e * N + vox] - phaseOffset) * phaseScale;
        const yr = m * Math.cos(ph);
        const yi = m * Math.sin(ph);
        yRe[e] = yr;
        yIm[e] = yi;
        ey += yr * yr + yi * yi;
      }
      let bestSse = Infinity;
      let bestP = psiGrid.length >> 1;
      let bestR = 0;
      for (let p = 0; p < psiGrid.length; p++) {
        const off = p * E;
        for (let e = 0; e < E; e++) {
          const ca = cosPsi[off + e];
          const sa = sinPsi[off + e];
          zRe[e] = yRe[e] * ca - yIm[e] * sa;
          zIm[e] = yRe[e] * sa + yIm[e] * ca;
        }
        for (let r = 0; r < designs.length; r++) {
          const sse = evalSharedPhaseFromDesign(zRe, zIm, ey, designs[r], null);
          if (sse < bestSse) {
            bestSse = sse;
            bestP = p;
            bestR = r;
          }
        }
      }
      const psi0 = psiGrid[bestP];
      const psiLo = wrapPeriodHz > 0 ? psi0 - psiRefineHalf : Math.max(-effectiveMaxHz, psi0 - psiRefineHalf);
      const psiHi = wrapPeriodHz > 0 ? psi0 + psiRefineHalf : Math.min(effectiveMaxHz, psi0 + psiRefineHalf);
      const ref = refineComplexVoxel(
        yRe,
        yIm,
        ey,
        teSec,
        cRe,
        cIm,
        psi0,
        r2Grid[bestR],
        psiLo,
        psiHi,
        maxR2Star,
        scratch,
        lmBuf,
      );
      residuals[s] = ey > 0 ? ref.sse / ey : 1;
    }
    residuals.sort();
    return residuals[residuals.length >> 1];
  }

  const medPlus = evalSign(1);
  const medMinus = evalSign(-1);
  const maxMed = Math.max(medPlus, medMinus);
  const relDiff = maxMed > 0 ? Math.abs(medPlus - medMinus) / maxMed : 0;

  if (maxMed < 1e-8 || relDiff < 0.05) {
    throw new Error(
      `Phase sign auto-detection is ambiguous on this volume (median normalized residual +1: ${medPlus.toExponential(2)}, -1: ${medMinus.toExponential(2)}). Select an explicit phase sign (+1 or -1).`,
    );
  }

  return {
    detectedSign: medPlus < medMinus ? 1 : -1,
    medianResidualPlus: medPlus,
    medianResidualMinus: medMinus,
    sampleCount: chosen.length,
  };
}

/**
 * Extract up to `maxK` candidate local minima from a 1D cost curve `costs[0..P-1]`,
 * always keeping the global argmin and optional `guidedIdx`.
 */
function extractTopKCandidates(costs, bestR2Idx, psiGrid, maxK, guidedIdx, outPsi, outR2, outCost, base, periodic = false) {
  const P = costs.length;
  const searchLen = periodic && P > 2 ? P - 1 : P;
  let globalIdx = 0;
  let globalCost = costs[0];
  for (let p = 1; p < searchLen; p++) {
    const c = costs[p];
    if (c < globalCost - 1e-12 || (Math.abs(c - globalCost) <= 1e-12 && Math.abs(psiGrid[p]) < Math.abs(psiGrid[globalIdx]))) {
      globalCost = c;
      globalIdx = p;
    }
  }

  const candIdx = [];
  for (let p = 0; p < searchLen; p++) {
    const c = costs[p];
    const leftOk = periodic
      ? c <= costs[p === 0 ? searchLen - 1 : p - 1]
      : p === 0 || c <= costs[p - 1];
    const rightOk = periodic
      ? c <= costs[p === searchLen - 1 ? 0 : p + 1]
      : p === P - 1 || c <= costs[p + 1];
    if (leftOk && rightOk) {
      candIdx.push(p);
    }
  }
  if (!candIdx.includes(globalIdx)) candIdx.push(globalIdx);
  if (guidedIdx >= 0 && !candIdx.includes(guidedIdx)) candIdx.push(guidedIdx);

  candIdx.sort((a, b) => {
    const dc = costs[a] - costs[b];
    if (Math.abs(dc) > 1e-12) return dc;
    return Math.abs(psiGrid[a]) - Math.abs(psiGrid[b]);
  });

  const kept = candIdx.slice(0, maxK);
  if (guidedIdx >= 0 && !kept.includes(guidedIdx)) {
    kept[kept.length - 1] = guidedIdx;
  }

  const count = kept.length;
  for (let k = 0; k < count; k++) {
    const p = kept[k];
    outPsi[base + k] = p;
    outR2[base + k] = bestR2Idx[p];
    outCost[base + k] = costs[p];
  }
  return count;
}

/**
 * Deterministic 6-neighbor red-black ICM over 3D grid of candidate lists.
 */
function runRedBlackIcm({
  nx,
  ny,
  nz,
  getNeighborSlot,
  slotToCoord,
  candCount,
  candPsiIdx,
  candCost,
  psiGrid,
  activeCand,
  lambda,
  wrapPeriodHz = 0,
  maxSweeps = 25,
}) {
  if (lambda <= 0) return { sweeps: 0, converged: true };
  const invNormSq = 1 / (100 * 100);
  let sweeps = 0;
  let converged = false;
  const nSlots = candCount.length;
  const nbrs = new Float64Array(6);

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    sweeps = sweep + 1;
    let changed = 0;
    for (let parity = 0; parity < 2; parity++) {
      for (let slot = 0; slot < nSlots; slot++) {
        const x = slotToCoord[slot * 3];
        const y = slotToCoord[slot * 3 + 1];
        const z = slotToCoord[slot * 3 + 2];
        if (((x + y + z) & 1) !== parity) continue;

        const K = candCount[slot];
        if (K <= 1) continue;

        let nCount = 0;
        let s;
        if (x > 0 && (s = getNeighborSlot(x - 1, y, z)) >= 0) {
          nbrs[nCount++] = psiGrid[candPsiIdx[s * TOP_K_CANDIDATES + activeCand[s]]];
        }
        if (x + 1 < nx && (s = getNeighborSlot(x + 1, y, z)) >= 0) {
          nbrs[nCount++] = psiGrid[candPsiIdx[s * TOP_K_CANDIDATES + activeCand[s]]];
        }
        if (y > 0 && (s = getNeighborSlot(x, y - 1, z)) >= 0) {
          nbrs[nCount++] = psiGrid[candPsiIdx[s * TOP_K_CANDIDATES + activeCand[s]]];
        }
        if (y + 1 < ny && (s = getNeighborSlot(x, y + 1, z)) >= 0) {
          nbrs[nCount++] = psiGrid[candPsiIdx[s * TOP_K_CANDIDATES + activeCand[s]]];
        }
        if (z > 0 && (s = getNeighborSlot(x, y, z - 1)) >= 0) {
          nbrs[nCount++] = psiGrid[candPsiIdx[s * TOP_K_CANDIDATES + activeCand[s]]];
        }
        if (z + 1 < nz && (s = getNeighborSlot(x, y, z + 1)) >= 0) {
          nbrs[nCount++] = psiGrid[candPsiIdx[s * TOP_K_CANDIDATES + activeCand[s]]];
        }
        if (nCount === 0) continue;

        const base = slot * TOP_K_CANDIDATES;
        const cur = activeCand[slot];
        let bestK = cur;
        let curEnergy = 0;
        let bestEnergy = Infinity;

        for (let k = 0; k < K; k++) {
          const psi = psiGrid[candPsiIdx[base + k]];
          let pen = 0;
          for (let j = 0; j < nCount; j++) {
            let d = psi - nbrs[j];
            if (wrapPeriodHz > 0) d -= wrapPeriodHz * Math.round(d / wrapPeriodHz);
            pen += d * d;
          }
          const energy = candCost[base + k] + lambda * pen * invNormSq;
          if (k === cur) curEnergy = energy;
          if (energy < bestEnergy) {
            bestEnergy = energy;
            bestK = k;
          }
        }

        if (bestK !== cur && bestEnergy < curEnergy - 1e-12) {
          activeCand[slot] = bestK;
          changed++;
        }
      }
    }
    if (changed === 0) {
      converged = true;
      break;
    }
  }

  return { sweeps, converged };
}

/**
 * Solve 4D complex multi-echo GRE fat fraction, water, fat, R2*, and off-resonance (Hz).
 * When `phaseSign === -1`, input phase is negated before fitting so both fat dephasing and
 * exported off-resonance follow S(t) ∝ exp(+i 2π ψ t).
 */
export function solveComplexMultiEcho({
  magData,
  phaseData,
  phaseScale,
  phaseOffset,
  dims,
  tissueMask,
  rssValues,
  teSec,
  timingMeta = null,
  imagingFrequencyMHz,
  spectrumId = 'ismrm-6peak',
  phaseSign = 1,
  estimator = 'signed-unbiased',
  maxOffResonanceHz = 300,
  maxR2Star = 300,
  spatialSmoothness = 0.005,
  minExplainedEnergy = 0.9,
  minSnr = 5.0,
}) {
  if (!COMPLEX_ESTIMATORS.includes(estimator)) {
    throw new Error(`Unsupported complex estimator "${estimator}". Choose: ${COMPLEX_ESTIMATORS.join(', ')}.`);
  }
  if (!Number.isFinite(spatialSmoothness) || spatialSmoothness < 0 || spatialSmoothness > 10) {
    throw new Error(`spatialSmoothness must lie in [0, 10] (got ${spatialSmoothness}).`);
  }
  if (!Number.isFinite(minExplainedEnergy) || minExplainedEnergy < 0 || minExplainedEnergy > 1) {
    throw new Error(`minExplainedEnergy must lie in [0, 1] (got ${minExplainedEnergy}).`);
  }
  if (!Number.isFinite(minSnr) || minSnr < 0) {
    throw new Error(`minSnr must be non-negative (got ${minSnr}).`);
  }

  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const E = teSec.length;
  const dof = 2 * E - 5;
  const sign = phaseSign === -1 || phaseSign === '-1' ? -1 : 1;

  // Fit in canonical +1 frame after applying phase conjugation `sign` to input phase
  const dephasing = computeFatDephasing(teSec, imagingFrequencyMHz, spectrumId, 1);
  const { cRe, cIm } = dephasing;

  const bound = resolveOffResonanceBound(maxOffResonanceHz, timingMeta);
  const effectiveMaxHz = bound.effectiveHz;
  const aliasPeriodHz = bound.aliasPeriodHz;
  const wrapPeriodHz = bound.periodic ? aliasPeriodHz : 0;

  const { grid: psiGrid, step: psiStep } = buildOffResonanceGrid(effectiveMaxHz, 10);
  const r2Grid = buildR2StarGrid(maxR2Star, 13);
  const P = psiGrid.length;
  const R = r2Grid.length;

  const designs = Array.from(r2Grid, (r2) => buildDesignAtR2(teSec, cRe, cIm, r2));
  let minCond = Infinity;
  let maxCond = 0;
  for (let r = 0; r < R; r++) {
    if (designs[r].cond < minCond) minCond = designs[r].cond;
    if (designs[r].cond > maxCond) maxCond = designs[r].cond;
  }
  if (!Number.isFinite(minCond) || minCond > MAX_DESIGN_COND) {
    throw new Error(
      `Echo schedule is ill-conditioned for water/fat separation (design condition number = ${minCond.toExponential(2)}). Check echo times and imaging frequency.`,
    );
  }

  const warnings = [];
  const notes = [];
  if (bound.clamped) {
    const deltaMs = timingMeta.meanDeltaMs ?? timingMeta.minDeltaMs;
    notes.push(
      `Off-resonance search bounded to ±${effectiveMaxHz.toFixed(1)} Hz (uniform-TE Nyquist limit, ΔTE = ${deltaMs.toFixed(2)} ms; requested ±${bound.requestedHz} Hz); true off-resonance values beyond ±${effectiveMaxHz.toFixed(1)} Hz appear wrapped modulo ${aliasPeriodHz.toFixed(1)} Hz in the off-resonance map.`,
    );
  }

  const maskToSlot = new Int32Array(N);
  maskToSlot.fill(-1);
  let maskCount = 0;
  for (let i = 0; i < N; i++) {
    if (tissueMask[i]) maskCount++;
  }
  if (maskCount === 0) {
    throw new Error('Tissue mask contains no foreground voxels.');
  }
  if (maskCount > MAX_MASK_VOXELS) {
    throw new Error(
      `Tissue mask has ${maskCount.toLocaleString()} voxels, exceeding the ${MAX_MASK_VOXELS.toLocaleString()} memory safety limit. Raise the mask threshold or crop the volume.`,
    );
  }

  const slotToVoxel = new Int32Array(maskCount);
  const slotToCoord = new Int32Array(maskCount * 3);
  const rssMasked = new Float64Array(maskCount);
  const strideZ = nx * ny;
  let slotIdx = 0;
  for (let z = 0; z < nz; z++) {
    const zOff = z * strideZ;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const i = yOff + x;
        if (tissueMask[i]) {
          maskToSlot[i] = slotIdx;
          slotToVoxel[slotIdx] = i;
          slotToCoord[slotIdx * 3] = x;
          slotToCoord[slotIdx * 3 + 1] = y;
          slotToCoord[slotIdx * 3 + 2] = z;
          rssMasked[slotIdx] = rssValues[i];
          slotIdx++;
        }
      }
    }
  }

  const rssSorted = Float64Array.from(rssMasked);
  rssSorted.sort();
  const sRef = Math.max(rssSorted[rssSorted.length >> 1], 1e-30);
  const invSRef = 1 / sRef;

  const twoPi = 2 * Math.PI;
  const cosPsi = new Float64Array(P * E);
  const sinPsi = new Float64Array(P * E);
  for (let p = 0; p < P; p++) {
    const psi = psiGrid[p];
    for (let e = 0; e < E; e++) {
      const ang = -twoPi * psi * teSec[e];
      cosPsi[p * E + e] = Math.cos(ang);
      sinPsi[p * E + e] = Math.sin(ang);
    }
  }

  const candCount = new Uint8Array(maskCount);
  const candPsiIdx = new Int16Array(maskCount * TOP_K_CANDIDATES);
  const candR2Idx = new Int16Array(maskCount * TOP_K_CANDIDATES);
  const candCost = new Float32Array(maskCount * TOP_K_CANDIDATES);

  // Sparse occupied-cell indexing for coarse 2x2x2 pooling (never allocates empty grid cells!)
  const cnx = Math.ceil(nx / 2);
  const cny = Math.ceil(ny / 2);
  const cnz = Math.ceil(nz / 2);
  let useCoarse = spatialSmoothness > 0 && nx >= 4 && ny >= 4;
  let coarseCellToSlot = null;
  let slotToCoarseIdx = null;
  let coarseCoords = null;
  let coarseSum = null;
  let coarseCounts = null;
  let cOccCount = 0;

  if (useCoarse) {
    coarseCellToSlot = new Map();
    slotToCoarseIdx = new Int32Array(maskCount);
    const cStrideZ = cnx * cny;
    for (let s = 0; s < maskCount; s++) {
      const cx = slotToCoord[s * 3] >> 1;
      const cy = slotToCoord[s * 3 + 1] >> 1;
      const cz = slotToCoord[s * 3 + 2] >> 1;
      const key = cz * cStrideZ + cy * cnx + cx;
      let cs = coarseCellToSlot.get(key);
      if (cs === undefined) {
        cs = cOccCount++;
        coarseCellToSlot.set(key, cs);
      }
      slotToCoarseIdx[s] = cs;
    }
    const neededBytes = cOccCount * P * 8;
    if (neededBytes > MAX_COARSE_BYTES) {
      useCoarse = false;
      coarseCellToSlot = null;
      slotToCoarseIdx = null;
      warnings.push(
        `Coarse pooling skipped to stay within memory budget (${(neededBytes / 1048576).toFixed(0)} MiB > ${MAX_COARSE_BYTES / 1048576} MiB); fine-grid ICM still active.`,
      );
    } else {
      coarseSum = new Float64Array(cOccCount * P);
      coarseCounts = new Int32Array(cOccCount);
      coarseCoords = new Int32Array(cOccCount * 3);
      for (const [key, cs] of coarseCellToSlot.entries()) {
        const cz = Math.floor(key / cStrideZ);
        const rem = key - cz * cStrideZ;
        const cy = Math.floor(rem / cnx);
        const cx = rem - cy * cnx;
        coarseCoords[cs * 3] = cx;
        coarseCoords[cs * 3 + 1] = cy;
        coarseCoords[cs * 3 + 2] = cz;
      }
    }
  }

  const yRe = new Float64Array(E);
  const yIm = new Float64Array(E);
  const zRe = new Float64Array(E);
  const zIm = new Float64Array(E);
  const profileCost = new Float64Array(P);
  const profileR2 = new Int16Array(P);

  // Pass 1: Evaluate per-voxel coarse VARPRO profile and accumulate sparse coarse 2x2x2 cost pool
  for (let slot = 0; slot < maskCount; slot++) {
    const vox = slotToVoxel[slot];
    let sMax = 0;
    for (let e = 0; e < E; e++) {
      const m = magData[e * N + vox];
      if (m > sMax) sMax = m;
    }
    if (sMax <= 0) {
      candCount[slot] = 1;
      candPsiIdx[slot * TOP_K_CANDIDATES] = P >> 1;
      candR2Idx[slot * TOP_K_CANDIDATES] = 0;
      candCost[slot * TOP_K_CANDIDATES] = 0;
      continue;
    }

    const invS = 1 / sMax;
    let ey = 0;
    for (let e = 0; e < E; e++) {
      const m = magData[e * N + vox] * invS;
      const ph = sign * (phaseData[e * N + vox] - phaseOffset) * phaseScale;
      const yr = m * Math.cos(ph);
      const yi = m * Math.sin(ph);
      yRe[e] = yr;
      yIm[e] = yi;
      ey += yr * yr + yi * yi;
    }

    const relScale = Math.min(sMax * invSRef, 1e3);
    const globalWeight = relScale * relScale;

    for (let p = 0; p < P; p++) {
      const off = p * E;
      for (let e = 0; e < E; e++) {
        const ca = cosPsi[off + e];
        const sa = sinPsi[off + e];
        zRe[e] = yRe[e] * ca - yIm[e] * sa;
        zIm[e] = yRe[e] * sa + yIm[e] * ca;
      }
      let bestSse = Infinity;
      let bestR = 0;
      for (let r = 0; r < R; r++) {
        const sse = evalSharedPhaseFromDesign(zRe, zIm, ey, designs[r], null);
        if (sse < bestSse) {
          bestSse = sse;
          bestR = r;
        }
      }
      profileCost[p] = bestSse * globalWeight;
      profileR2[p] = bestR;
    }

    if (useCoarse) {
      const cs = slotToCoarseIdx[slot];
      coarseCounts[cs]++;
      const cOff = cs * P;
      for (let p = 0; p < P; p++) {
        coarseSum[cOff + p] += profileCost[p];
      }
    }

    candCount[slot] = extractTopKCandidates(
      profileCost,
      profileR2,
      psiGrid,
      TOP_K_CANDIDATES,
      -1,
      candPsiIdx,
      candR2Idx,
      candCost,
      slot * TOP_K_CANDIDATES,
      wrapPeriodHz > 0,
    );
  }

  // Stage 1b: Sparse coarse 2x2x2 red-black ICM
  let coarsePsiBySlot = null;
  let coarseIcmInfo = { sweeps: 0, converged: true };
  if (useCoarse) {
    const cCandCount = new Uint8Array(cOccCount);
    const cCandPsi = new Int16Array(cOccCount * TOP_K_CANDIDATES);
    const cCandR2 = new Int16Array(cOccCount * TOP_K_CANDIDATES);
    const cCandCost = new Float32Array(cOccCount * TOP_K_CANDIDATES);
    const cActive = new Uint8Array(cOccCount);
    const dummyR2 = new Int16Array(P);

    for (let cs = 0; cs < cOccCount; cs++) {
      const invCnt = 1 / Math.max(1, coarseCounts[cs]);
      const off = cs * P;
      for (let p = 0; p < P; p++) {
        profileCost[p] = coarseSum[off + p] * invCnt;
      }
      cCandCount[cs] = extractTopKCandidates(
        profileCost,
        dummyR2,
        psiGrid,
        TOP_K_CANDIDATES,
        -1,
        cCandPsi,
        cCandR2,
        cCandCost,
        cs * TOP_K_CANDIDATES,
        wrapPeriodHz > 0,
      );
      cActive[cs] = 0;
    }

    const cStrideZ = cnx * cny;
    coarseIcmInfo = runRedBlackIcm({
      nx: cnx,
      ny: cny,
      nz: cnz,
      getNeighborSlot: (cx, cy, cz) => {
        const s = coarseCellToSlot.get(cz * cStrideZ + cy * cnx + cx);
        return s === undefined ? -1 : s;
      },
      slotToCoord: coarseCoords,
      candCount: cCandCount,
      candPsiIdx: cCandPsi,
      candCost: cCandCost,
      psiGrid,
      activeCand: cActive,
      lambda: spatialSmoothness * 2.0,
      wrapPeriodHz,
      maxSweeps: 30,
    });

    coarsePsiBySlot = new Float64Array(cOccCount);
    for (let cs = 0; cs < cOccCount; cs++) {
      coarsePsiBySlot[cs] = psiGrid[cCandPsi[cs * TOP_K_CANDIDATES + cActive[cs]]];
    }
  }

  // Stage 2: Initialize fine active candidates from coarse map and run fine red-black ICM
  const activeCand = new Uint8Array(maskCount);
  if (coarsePsiBySlot) {
    for (let slot = 0; slot < maskCount; slot++) {
      const targetPsi = coarsePsiBySlot[slotToCoarseIdx[slot]];
      const K = candCount[slot];
      const base = slot * TOP_K_CANDIDATES;
      let bestK = 0;
      let bestDist = Infinity;
      for (let k = 0; k < K; k++) {
        let diff = psiGrid[candPsiIdx[base + k]] - targetPsi;
        if (wrapPeriodHz > 0) diff -= wrapPeriodHz * Math.round(diff / wrapPeriodHz);
        const d = Math.abs(diff);
        if (d < bestDist) {
          bestDist = d;
          bestK = k;
        }
      }
      activeCand[slot] = bestK;
    }
  }

  const fineIcmInfo = runRedBlackIcm({
    nx,
    ny,
    nz,
    getNeighborSlot: (x, y, z) => maskToSlot[z * strideZ + y * nx + x],
    slotToCoord,
    candCount,
    candPsiIdx,
    candCost,
    psiGrid,
    activeCand,
    lambda: spatialSmoothness,
    wrapPeriodHz,
    maxSweeps: 25,
  });

  // Stage 3: Bounded continuous Gauss-Newton refinement & Float32-safe output map assembly
  const fatFractionMap = new Float32Array(N);
  const waterMap = new Float32Array(N);
  const fatMap = new Float32Array(N);
  const r2StarMap = new Float32Array(N);
  const offResonanceMap = new Float32Array(N);
  const explainedEnergyMap = new Float32Array(N);
  const validMask = new Uint8Array(N);

  const scratch = makeScratch(E);
  const lmBuf = makeLmBuf(2 * E);
  const psiRefineHalf = Math.min(25.0, 2.5 * psiStep);

  let validVoxels = 0;
  let clampedVoxels = 0;
  let r2BoundHits = 0;
  let psiBoundHits = 0;
  let unconvergedVoxels = 0;
  let lowEnergyRejected = 0;
  let lowSnrRejected = 0;
  let float32OverflowRejected = 0;
  let cancellationFallbackVoxels = 0;

  for (let slot = 0; slot < maskCount; slot++) {
    const vox = slotToVoxel[slot];
    let sMax = 0;
    for (let e = 0; e < E; e++) {
      const m = magData[e * N + vox];
      if (m > sMax) sMax = m;
    }
    if (sMax <= 0) continue;

    const invS = 1 / sMax;
    let ey = 0;
    for (let e = 0; e < E; e++) {
      const m = magData[e * N + vox] * invS;
      const ph = sign * (phaseData[e * N + vox] - phaseOffset) * phaseScale;
      const yr = m * Math.cos(ph);
      const yi = m * Math.sin(ph);
      yRe[e] = yr;
      yIm[e] = yi;
      ey += yr * yr + yi * yi;
    }
    if (ey <= 0) continue;

    const base = slot * TOP_K_CANDIDATES;
    const chosenK = activeCand[slot];
    const psiInit = psiGrid[candPsiIdx[base + chosenK]];
    const r2Init = r2Grid[candR2Idx[base + chosenK]];
    const psiLo = wrapPeriodHz > 0 ? psiInit - psiRefineHalf : Math.max(-effectiveMaxHz, psiInit - psiRefineHalf);
    const psiHi = wrapPeriodHz > 0 ? psiInit + psiRefineHalf : Math.min(effectiveMaxHz, psiInit + psiRefineHalf);

    const ref = refineComplexVoxel(yRe, yIm, ey, teSec, cRe, cIm, psiInit, r2Init, psiLo, psiHi, maxR2Star, scratch, lmBuf);
    if (!ref.converged) unconvergedVoxels++;
    const finalPsi = wrapPeriodHz > 0 ? canonicalizePeriodicPsi(ref.psi, wrapPeriodHz) : ref.psi;

    const wNN = scratch.wNN * sMax;
    const fNN = scratch.fNN * sMax;
    const denomNN = wNN + fNN;
    if (!(denomNN > 0) || !Number.isFinite(denomNN)) continue;

    const explainedEnergy = 1.0 - ref.sse / ey;
    const sigmaHat = Math.sqrt(Math.max(0, ref.sse) / dof);
    const snr = (scratch.wNN + scratch.fNN) / Math.max(sigmaHat, 1e-30);

    let ff;
    if (estimator === 'non-negative') {
      ff = (100.0 * fNN) / denomNN;
    } else {
      const wS = scratch.wSigned * sMax;
      const fS = scratch.fSigned * sMax;
      const sumS = wS + fS;
      const absSumS = Math.abs(wS) + Math.abs(fS);
      if (Math.abs(sumS) >= 0.5 * absSumS && absSumS > 0 && Number.isFinite(sumS)) {
        let rawFf = (100.0 * fS) / sumS;
        if (rawFf < SIGNED_CLAMP_MIN) {
          rawFf = SIGNED_CLAMP_MIN;
          clampedVoxels++;
        } else if (rawFf > SIGNED_CLAMP_MAX) {
          rawFf = SIGNED_CLAMP_MAX;
          clampedVoxels++;
        }
        ff = rawFf;
      } else {
        cancellationFallbackVoxels++;
        ff = (100.0 * fNN) / denomNN;
      }
    }

    const energyOk = Number.isFinite(explainedEnergy) && explainedEnergy >= minExplainedEnergy;
    const snrOk = Number.isFinite(snr) && snr >= minSnr;
    if (!energyOk) lowEnergyRejected++;
    if (!snrOk) lowSnrRejected++;

    const allFloat32Safe =
      isFloat32Finite(ff) &&
      isFloat32Finite(wNN) &&
      isFloat32Finite(fNN) &&
      isFloat32Finite(ref.r2) &&
      isFloat32Finite(finalPsi) &&
      isFloat32Finite(explainedEnergy);
    if (!allFloat32Safe) float32OverflowRejected++;

    if (allFloat32Safe && energyOk && snrOk) {
      validMask[vox] = 1;
      fatFractionMap[vox] = ff;
      waterMap[vox] = wNN;
      fatMap[vox] = fNN;
      r2StarMap[vox] = ref.r2;
      offResonanceMap[vox] = finalPsi;
      explainedEnergyMap[vox] = Math.max(0, Math.min(1, explainedEnergy));
      validVoxels++;
      if (ref.r2 <= 1e-5 || ref.r2 >= maxR2Star - 1e-5) r2BoundHits++;
      if (wrapPeriodHz <= 0 && Math.abs(finalPsi) >= effectiveMaxHz - 1e-5) psiBoundHits++;
    }
  }

  return {
    maps: {
      fatFractionMap,
      waterMap,
      fatMap,
      r2StarMap,
      offResonanceMap,
      explainedEnergyMap,
      validMask,
    },
    diagnostics: {
      maskedVoxels: maskCount,
      validVoxels,
      clampedVoxels,
      cancellationFallbackVoxels,
      float32OverflowRejected,
      r2BoundHits,
      psiBoundHits,
      unconvergedVoxels,
      lowEnergyRejected,
      lowSnrRejected,
      designConditionNumberMin: minCond,
      designConditionNumberMax: maxCond,
      aliasPeriodHz,
      nyquistOffResonanceHz: bound.nyquistHz,
      requestedMaxOffResonanceHz: bound.requestedHz,
      effectiveMaxOffResonanceHz: effectiveMaxHz,
      offResonanceClamped: bound.clamped,
      periodicOffResonanceWrap: wrapPeriodHz > 0,
      globalScaleRef: sRef,
      coarseIcmSweeps: coarseIcmInfo.sweeps,
      fineIcmSweeps: fineIcmInfo.sweeps,
      fineIcmConverged: fineIcmInfo.converged,
      notes,
      warnings,
      dephasing,
    },
  };
}

/**
 * Evaluate exact separable magnitude model g_n(eta, r2) = exp(-r2*t_n) * |(1-eta) + eta*c(t_n)|
 * and optimal linear S0* = max(0, (y . g) / ||g||^2) on unit-scaled voxel vector `y`.
 */
function evalMagnitudeModel(y, ey, teSec, cRe, cIm, eta, r2, out, residualVec) {
  const E = teSec.length;
  const g = out.g;
  let dot = 0;
  let gg = 0;
  const oneMinusEta = 1 - eta;
  for (let e = 0; e < E; e++) {
    const dec = Math.exp(-r2 * teSec[e]);
    const re = oneMinusEta + eta * cRe[e];
    const im = eta * cIm[e];
    const ge = dec * Math.hypot(re, im);
    g[e] = ge;
    dot += y[e] * ge;
    gg += ge * ge;
  }
  const s0 = gg > 1e-30 && dot > 0 ? dot / gg : 0;
  const sse = Math.max(0, ey - s0 * s0 * gg);
  out.s0 = s0;
  out.sse = sse;
  if (residualVec) {
    for (let e = 0; e < E; e++) {
      residualVec[e] = y[e] - s0 * g[e];
    }
  }
  return sse;
}

/**
 * Bounded damped Gauss-Newton / LM refinement for magnitude model on (eta, r2) in [etaLo, etaHi] x [0, r2Max],
 * with active-bound 1D projection so hitting eta=0/0.5/1 or R2*=0/max never freezes the other parameter.
 */
function refineMagnitudeBranch(y, ey, teSec, cRe, cIm, etaInit, r2Init, etaLo, etaHi, r2Max, scratch, lmBuf) {
  const E = teSec.length;
  const r0 = lmBuf.r0;
  const rEtaP = lmBuf.rPsiP;
  const rEtaM = lmBuf.rPsiM;
  const rR2P = lmBuf.rR2P;
  const rR2M = lmBuf.rR2M;
  const rTry = lmBuf.rTry;

  let eta = Math.min(etaHi, Math.max(etaLo, etaInit));
  let r2 = Math.min(r2Max, Math.max(0, r2Init));
  let sse = evalMagnitudeModel(y, ey, teSec, cRe, cIm, eta, r2, scratch, r0);
  let lambda = 1e-3;
  let converged = false;

  const hEta = 1e-4;
  const hR2 = 1e-2;

  for (let iter = 0; iter < 20; iter++) {
    const ePlus = Math.min(etaHi, eta + hEta);
    const eMinus = Math.max(etaLo, eta - hEta);
    const de = ePlus - eMinus;

    const rPlus = Math.min(r2Max, r2 + hR2);
    const rMinus = Math.max(0, r2 - hR2);
    const dr = rPlus - rMinus;

    if (de > 0) {
      evalMagnitudeModel(y, ey, teSec, cRe, cIm, ePlus, r2, scratch, rEtaP);
      evalMagnitudeModel(y, ey, teSec, cRe, cIm, eMinus, r2, scratch, rEtaM);
    }
    if (dr > 0) {
      evalMagnitudeModel(y, ey, teSec, cRe, cIm, eta, rPlus, scratch, rR2P);
      evalMagnitudeModel(y, ey, teSec, cRe, cIm, eta, rMinus, scratch, rR2M);
    }

    let j00 = 0;
    let j01 = 0;
    let j11 = 0;
    let g0 = 0;
    let g1 = 0;
    for (let k = 0; k < E; k++) {
      const je = de > 0 ? (rEtaP[k] - rEtaM[k]) / de : 0;
      const jr = dr > 0 ? (rR2P[k] - rR2M[k]) / dr : 0;
      const rk = r0[k];
      j00 += je * je;
      j01 += je * jr;
      j11 += jr * jr;
      g0 += je * rk;
      g1 += jr * rk;
    }

    let accepted = false;
    for (let trial = 0; trial < 10; trial++) {
      const step = computeProjectedLmStep(eta, r2, etaLo, etaHi, 0, r2Max, j00, j01, j11, g0, g1, lambda);
      if (!step) {
        lambda *= 10;
        continue;
      }
      if (step.stationary) {
        converged = true;
        accepted = true;
        break;
      }
      const nextEta = Math.min(etaHi, Math.max(etaLo, eta + step.dx));
      const nextR2 = Math.min(r2Max, Math.max(0, r2 + step.dy));
      const actualDEta = nextEta - eta;
      const actualDR2 = nextR2 - r2;

      if (Math.abs(actualDEta) < 1e-5 && Math.abs(actualDR2) < 1e-4) {
        const projStepFree =
          (Math.abs(step.dx) < 1e-5 || (eta <= etaLo + 1e-12 && step.dx < 0) || (eta >= etaHi - 1e-12 && step.dx > 0)) &&
          (Math.abs(step.dy) < 1e-4 || (r2 <= 1e-12 && step.dy < 0) || (r2 >= r2Max - 1e-12 && step.dy > 0));
        if (projStepFree) {
          converged = true;
          accepted = true;
          break;
        }
        lambda = Math.min(1e10, lambda * 5.0);
        continue;
      }
      const nextSse = evalMagnitudeModel(y, ey, teSec, cRe, cIm, nextEta, nextR2, scratch, rTry);
      if (nextSse < sse) {
        eta = nextEta;
        r2 = nextR2;
        sse = nextSse;
        for (let k = 0; k < E; k++) r0[k] = rTry[k];
        lambda = Math.max(1e-7, lambda * 0.3);
        accepted = true;
        if (Math.abs(actualDEta) < 1e-4 && Math.abs(actualDR2) < 1e-3) {
          converged = true;
        }
        break;
      }
      lambda = Math.min(1e10, lambda * 5.0);
    }
    if (converged || !accepted) break;
  }

  sse = evalMagnitudeModel(y, ey, teSec, cRe, cIm, eta, r2, scratch, null);
  return { eta, r2, s0: scratch.s0, sse, converged };
}

/**
 * Solve 4D magnitude-only multi-echo GRE fat fraction and R2* (Bydder 2008 / Hernando 2010).
 * Refines both water-dominant [0, 0.5] and fat-dominant [0.5, 1.0] branches and records their
 * residual gap so branch ambiguity is always visible.
 */
export function solveMagnitudeMultiEcho({
  magData,
  dims,
  tissueMask,
  teSec,
  imagingFrequencyMHz,
  spectrumId = 'ismrm-6peak',
  fatDominance = 'water-dominant',
  maxR2Star = 300,
  minExplainedEnergy = 0.9,
  minSnr = 5.0,
}) {
  if (!FAT_DOMINANCE_MODES.includes(fatDominance)) {
    throw new Error(`Unsupported fatDominance "${fatDominance}". Choose: ${FAT_DOMINANCE_MODES.join(', ')}.`);
  }
  if (spectrumId === 'single-peak' && fatDominance === 'full-range') {
    throw new Error(
      'Magnitude-only full-range (0–100%) fitting is mathematically unidentifiable with a single-peak fat spectrum because |W + F*exp(i*theta)| is strictly symmetric around 50%. Choose the ISMRM 6-peak spectrum or constrain to Water-dominant (0–50%) / Fat-dominant (50–100%).',
    );
  }
  if (!Number.isFinite(minExplainedEnergy) || minExplainedEnergy < 0 || minExplainedEnergy > 1) {
    throw new Error(`minExplainedEnergy must lie in [0, 1] (got ${minExplainedEnergy}).`);
  }
  if (!Number.isFinite(minSnr) || minSnr < 0) {
    throw new Error(`minSnr must be non-negative (got ${minSnr}).`);
  }

  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const E = teSec.length;
  const dof = E - 3;

  const dephasing = computeFatDephasing(teSec, imagingFrequencyMHz, spectrumId, 1);
  const { cRe, cIm } = dephasing;

  // Verify echo schedule actually modulates water vs fat (rejects all-in-phase schedules!)
  const r2Grid = buildR2StarGrid(maxR2Star, 13);
  const R = r2Grid.length;
  let minCond = Infinity;
  for (let r = 0; r < R; r++) {
    const d = buildDesignAtR2(teSec, cRe, cIm, r2Grid[r]);
    if (d.cond < minCond) minCond = d.cond;
  }
  if (!Number.isFinite(minCond) || minCond > MAX_DESIGN_COND) {
    throw new Error(
      `Echo schedule is ill-conditioned for water/fat separation (design condition number = ${minCond.toExponential(2)}). Check echo times and imaging frequency.`,
    );
  }

  const warnings = [];
  if (fatDominance === 'full-range' && E < 6) {
    warnings.push(
      `Magnitude-only full-range fitting used ${E} echoes; 6 or more echoes at high SNR are recommended to resolve 0–50% vs 50–100% ambiguity.`,
    );
  }

  const etaCount = 51;
  const totalBasis = etaCount * R;
  const basisU = new Float64Array(totalBasis * E);
  const etaValues = new Float64Array(etaCount);
  for (let ei = 0; ei < etaCount; ei++) {
    etaValues[ei] = ei / (etaCount - 1);
  }
  for (let ei = 0; ei < etaCount; ei++) {
    const eta = etaValues[ei];
    const oneMinus = 1 - eta;
    for (let ri = 0; ri < R; ri++) {
      const r2 = r2Grid[ri];
      const off = (ei * R + ri) * E;
      let normSq = 0;
      for (let e = 0; e < E; e++) {
        const dec = Math.exp(-r2 * teSec[e]);
        const val = dec * Math.hypot(oneMinus + eta * cRe[e], eta * cIm[e]);
        basisU[off + e] = val;
        normSq += val * val;
      }
      const invNorm = normSq > 1e-30 ? 1 / Math.sqrt(normSq) : 0;
      for (let e = 0; e < E; e++) {
        basisU[off + e] *= invNorm;
      }
    }
  }

  const fatFractionMap = new Float32Array(N);
  const waterMap = new Float32Array(N);
  const fatMap = new Float32Array(N);
  const r2StarMap = new Float32Array(N);
  const explainedEnergyMap = new Float32Array(N);
  const validMask = new Uint8Array(N);

  const y = new Float64Array(E);
  const scratch = { g: new Float64Array(E), s0: 0, sse: 0 };
  const lmBuf = makeLmBuf(E);

  let maskedVoxels = 0;
  let validVoxels = 0;
  let r2BoundHits = 0;
  let unconvergedVoxels = 0;
  let lowEnergyRejected = 0;
  let lowSnrRejected = 0;
  let float32OverflowRejected = 0;
  let altBranchPreferredCount = 0;
  let nearTieCount = 0;
  const branchGaps = [];

  for (let i = 0; i < N; i++) {
    if (!tissueMask[i]) continue;
    maskedVoxels++;

    let sMax = 0;
    for (let e = 0; e < E; e++) {
      const m = magData[e * N + i];
      if (m > sMax) sMax = m;
    }
    if (sMax <= 0) continue;

    const invS = 1 / sMax;
    let ey = 0;
    for (let e = 0; e < E; e++) {
      const v = magData[e * N + i] * invS;
      y[e] = v;
      ey += v * v;
    }
    if (ey <= 0) continue;

    let bestWaterDot = -1;
    let bestWaterEi = 0;
    let bestWaterRi = 0;
    let bestFatDot = -1;
    let bestFatEi = 25;
    let bestFatRi = 0;

    for (let ei = 0; ei < etaCount; ei++) {
      for (let ri = 0; ri < R; ri++) {
        const off = (ei * R + ri) * E;
        let dot = 0;
        for (let e = 0; e < E; e++) {
          dot += y[e] * basisU[off + e];
        }
        if (ei <= 25 && dot > bestWaterDot) {
          bestWaterDot = dot;
          bestWaterEi = ei;
          bestWaterRi = ri;
        }
        if (ei >= 25 && dot > bestFatDot) {
          bestFatDot = dot;
          bestFatEi = ei;
          bestFatRi = ri;
        }
      }
    }

    const wRef = refineMagnitudeBranch(
      y,
      ey,
      teSec,
      cRe,
      cIm,
      etaValues[bestWaterEi],
      r2Grid[bestWaterRi],
      0.0,
      0.5,
      maxR2Star,
      scratch,
      lmBuf,
    );
    const fRef = refineMagnitudeBranch(
      y,
      ey,
      teSec,
      cRe,
      cIm,
      etaValues[bestFatEi],
      r2Grid[bestFatRi],
      0.5,
      1.0,
      maxR2Star,
      scratch,
      lmBuf,
    );

    let chosen;
    let alt;
    if (fatDominance === 'water-dominant') {
      chosen = wRef;
      alt = fRef;
    } else if (fatDominance === 'fat-dominant') {
      chosen = fRef;
      alt = wRef;
    } else if (wRef.sse <= fRef.sse) {
      chosen = wRef;
      alt = fRef;
    } else {
      chosen = fRef;
      alt = wRef;
    }

    if (!chosen.converged) unconvergedVoxels++;

    const s0 = chosen.s0 * sMax;
    const explainedEnergy = 1.0 - chosen.sse / ey;
    const sigmaHat = Math.sqrt(Math.max(0, chosen.sse) / dof);
    const snr = chosen.s0 / Math.max(sigmaHat, 1e-30);
    const gap = (alt.sse - chosen.sse) / ey;

    const energyOk = Number.isFinite(explainedEnergy) && explainedEnergy >= minExplainedEnergy;
    const snrOk = Number.isFinite(snr) && snr >= minSnr;
    if (!energyOk) lowEnergyRejected++;
    if (!snrOk) lowSnrRejected++;

    const ff = 100.0 * chosen.eta;
    const wVal = s0 * (1 - chosen.eta);
    const fVal = s0 * chosen.eta;
    const allFloat32Safe =
      isFloat32Finite(ff) &&
      isFloat32Finite(wVal) &&
      isFloat32Finite(fVal) &&
      isFloat32Finite(chosen.r2) &&
      isFloat32Finite(explainedEnergy) &&
      s0 > 0;
    if (!allFloat32Safe) float32OverflowRejected++;

    if (allFloat32Safe && energyOk && snrOk) {
      validMask[i] = 1;
      fatFractionMap[i] = ff;
      waterMap[i] = wVal;
      fatMap[i] = fVal;
      r2StarMap[i] = chosen.r2;
      explainedEnergyMap[i] = Math.max(0, Math.min(1, explainedEnergy));
      validVoxels++;
      branchGaps.push(gap);
      if (gap < -1e-4) altBranchPreferredCount++;
      if (Math.abs(gap) < 0.005) nearTieCount++;
      if (chosen.r2 <= 1e-5 || chosen.r2 >= maxR2Star - 1e-5) r2BoundHits++;
    }
  }

  let medianBranchGap = null;
  if (branchGaps.length) {
    branchGaps.sort((a, b) => a - b);
    medianBranchGap = branchGaps[branchGaps.length >> 1];
  }
  const altBranchPreferredFraction = validVoxels > 0 ? altBranchPreferredCount / validVoxels : 0;
  if (fatDominance !== 'full-range' && altBranchPreferredFraction > 0.25) {
    warnings.push(
      `${(altBranchPreferredFraction * 100).toFixed(1)}% of valid voxels fit the excluded dominance branch better; verify whether ${fatDominance} matches the anatomy or switch to Full range / Complex mode.`,
    );
  }

  return {
    maps: {
      fatFractionMap,
      waterMap,
      fatMap,
      r2StarMap,
      offResonanceMap: null,
      explainedEnergyMap,
      validMask,
    },
    diagnostics: {
      maskedVoxels,
      validVoxels,
      r2BoundHits,
      unconvergedVoxels,
      lowEnergyRejected,
      lowSnrRejected,
      float32OverflowRejected,
      designConditionNumberMin: minCond,
      medianBranchGap,
      altBranchPreferredFraction,
      nearTieFraction: validVoxels > 0 ? nearTieCount / validVoxels : 0,
      warnings,
      dephasing,
    },
  };
}

/**
 * Compute Signal Fat Fraction (%) from pre-reconstructed 3D Dixon Water and Fat volumes.
 */
export function solveDixonPair({ waterData, fatData, dims, tissueMask }) {
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  if (waterData.length !== N || fatData.length !== N) {
    throw new Error(`Water (${waterData.length}) and Fat (${fatData.length}) voxel counts must match grid (${N}).`);
  }

  let maskedVoxels = 0;
  let negativeVoxels = 0;
  let nonFiniteVoxels = 0;
  for (let i = 0; i < N; i++) {
    if (!tissueMask[i]) continue;
    maskedVoxels++;
    const w = waterData[i];
    const f = fatData[i];
    if (!Number.isFinite(w) || !Number.isFinite(f)) {
      nonFiniteVoxels++;
    } else if (w < 0 || f < 0) {
      negativeVoxels++;
    }
  }
  if (maskedVoxels === 0) {
    throw new Error('Tissue mask contains no foreground voxels.');
  }
  if (nonFiniteVoxels > 0) {
    throw new Error(`Water or Fat volume contains ${nonFiniteVoxels} non-finite (NaN/Inf) voxels inside the tissue mask.`);
  }
  if (negativeVoxels / maskedVoxels > 0.01) {
    throw new Error(
      `Dixon Water/Fat pair contains ${negativeVoxels} negative in-mask voxels (${((100 * negativeVoxels) / maskedVoxels).toFixed(2)}% > 1%). Supply non-negative magnitude Water and Fat reconstructions.`,
    );
  }

  const fatFractionMap = new Float32Array(N);
  const totalSignalMap = new Float32Array(N);
  const validMask = new Uint8Array(N);

  const validSff = [];
  let validVoxels = 0;
  let zeroSumRejected = 0;
  let float32OverflowRejected = 0;

  for (let i = 0; i < N; i++) {
    if (!tissueMask[i]) continue;
    const w = waterData[i];
    const f = fatData[i];
    if (w < 0 || f < 0) continue;
    const tot = w + f;
    if (!(tot > 0) || !Number.isFinite(tot)) {
      zeroSumRejected++;
      continue;
    }
    const sff = (100.0 * f) / tot;
    if (!isFloat32Finite(sff) || !isFloat32Finite(tot)) {
      float32OverflowRejected++;
      continue;
    }
    validMask[i] = 1;
    fatFractionMap[i] = sff;
    totalSignalMap[i] = tot;
    validSff.push(sff);
    validVoxels++;
  }

  validSff.sort((a, b) => a - b);
  const medianSff = validSff.length ? validSff[validSff.length >> 1] : null;
  const warnings = [];
  if (medianSff !== null && medianSff > 50) {
    warnings.push(
      `Median signal fat fraction is ${medianSff.toFixed(1)}% (> 50%). Verify that the Water and Fat inputs are not swapped and share a common signal scale (normal for adipose/marrow-dominated FOVs).`,
    );
  }

  return {
    maps: {
      fatFractionMap,
      totalSignalMap,
      validMask,
    },
    diagnostics: {
      maskedVoxels,
      validVoxels,
      negativeVoxels,
      zeroSumRejected,
      float32OverflowRejected,
      medianSff,
      warnings,
    },
  };
}
