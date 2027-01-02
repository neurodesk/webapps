// Constrained & unconstrained B0 shimming optimizers (pure Float64Array, zero dependencies).
// Ported from Shimming Toolbox (v1.5.0, GPL-3.0-only):
//   - shimmingtoolbox/optimizer/linear_lsq.py (LinearLsqOptimizer -> scipy.optimize.lsq_linear)
//   - shimmingtoolbox/optimizer/basic_optimizer.py (PsuedoInverse -> scipy.linalg.pinv)
//   - shimmingtoolbox/optimizer/quadprog_optimizer.py (QuadProgOpt -> quadprog.solve_qp)

const EPS = Number.EPSILON;

/**
 * Compute thin Householder QR reduction of an m x n row-major matrix A (m >= n)
 * and simultaneously apply Q^T to length-m right-hand side b.
 * Preserves condition number (kappa(R) == kappa(A)) without forming A^T A.
 */
export function thinQrReduce(A, b, m, n) {
  const work = Float64Array.from(A);
  const rhs = Float64Array.from(b);
  const kMax = Math.min(m, n);

  for (let k = 0; k < kMax; k += 1) {
    let normSq = 0;
    for (let i = k; i < m; i += 1) {
      const v = work[i * n + k];
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0) continue;

    const x0 = work[k * n + k];
    const sign = x0 >= 0 ? 1 : -1;
    const u0 = x0 + sign * norm;
    const vLen = m - k;
    const v = new Float64Array(vLen);
    v[0] = 1;
    let betaDenom = 1;
    for (let i = 1; i < vLen; i += 1) {
      const vi = work[(k + i) * n + k] / u0;
      v[i] = vi;
      betaDenom += vi * vi;
    }
    const beta = 2 / betaDenom;

    work[k * n + k] = -sign * norm;
    for (let i = k + 1; i < m; i += 1) work[i * n + k] = 0;

    for (let j = k + 1; j < n; j += 1) {
      let dot = 0;
      for (let i = 0; i < vLen; i += 1) dot += v[i] * work[(k + i) * n + j];
      const scale = beta * dot;
      for (let i = 0; i < vLen; i += 1) work[(k + i) * n + j] -= scale * v[i];
    }

    let dotB = 0;
    for (let i = 0; i < vLen; i += 1) dotB += v[i] * rhs[k + i];
    const scaleB = beta * dotB;
    for (let i = 0; i < vLen; i += 1) rhs[k + i] -= scaleB * v[i];
  }

  const R = new Float64Array(kMax * n);
  for (let i = 0; i < kMax; i += 1) {
    for (let j = i; j < n; j += 1) R[i * n + j] = work[i * n + j];
  }
  const c = rhs.subarray(0, kMax);
  return { R, c, rows: kMax };
}

/**
 * One-sided Jacobi SVD of a small m x n matrix A (row-major).
 * Returns { U (m x n), S (n), V (n x n) } such that A = U * diag(S) * V^T.
 */
export function jacobiSvd(A, m, n) {
  const U = Float64Array.from(A);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) V[i * n + i] = 1;

  const maxSweeps = 60;
  for (let sweep = 0; sweep < maxSweeps; sweep += 1) {
    let converged = true;
    for (let p = 0; p < n - 1; p += 1) {
      for (let q = p + 1; q < n; q += 1) {
        let app = 0;
        let aqq = 0;
        let apq = 0;
        for (let i = 0; i < m; i += 1) {
          const up = U[i * n + p];
          const uq = U[i * n + q];
          app += up * up;
          aqq += uq * uq;
          apq += up * uq;
        }
        if (Math.abs(apq) <= 1e-15 * Math.sqrt(app * aqq)) continue;
        converged = false;
        const tau = (aqq - app) / (2 * apq);
        const t =
          tau >= 0
            ? 1 / (tau + Math.sqrt(1 + tau * tau))
            : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        for (let i = 0; i < m; i += 1) {
          const up = U[i * n + p];
          const uq = U[i * n + q];
          U[i * n + p] = c * up - s * uq;
          U[i * n + q] = s * up + c * uq;
        }
        for (let i = 0; i < n; i += 1) {
          const vp = V[i * n + p];
          const vq = V[i * n + q];
          V[i * n + p] = c * vp - s * vq;
          V[i * n + q] = s * vp + c * vq;
        }
      }
    }
    if (converged) break;
  }

  const S = new Float64Array(n);
  for (let j = 0; j < n; j += 1) {
    let normSq = 0;
    for (let i = 0; i < m; i += 1) {
      const v = U[i * n + j];
      normSq += v * v;
    }
    const sigma = Math.sqrt(normSq);
    S[j] = sigma;
    if (sigma > 0) {
      for (let i = 0; i < m; i += 1) U[i * n + j] /= sigma;
    }
  }
  return { U, S, V };
}

/**
 * Minimum-norm least-squares solution min ||A x - b||_2 via SVD pseudoinverse,
 * matching scipy.linalg.pinv cutoff: max(origRows, n) * eps * max(S).
 */
export function svdLeastSquares(A, b, m, n, rcond = null, origRows = m) {
  if (n === 0) return new Float64Array(0);
  const { U, S, V } = jacobiSvd(A, m, n);
  let sMax = 0;
  for (let j = 0; j < n; j += 1) {
    if (S[j] > sMax) sMax = S[j];
  }
  const cutoff = (rcond ?? Math.max(origRows, n) * EPS) * sMax;
  const x = new Float64Array(n);
  for (let j = 0; j < n; j += 1) {
    if (S[j] <= cutoff) continue;
    let utb = 0;
    for (let i = 0; i < m; i += 1) utb += U[i * n + j] * b[i];
    const coeff = utb / S[j];
    for (let k = 0; k < n; k += 1) x[k] += V[k * n + j] * coeff;
  }
  return x;
}

/**
 * Stark-Parker Active-Set Bounded-Variable Least Squares (BVLS) on the reduced
 * system min_x 0.5 * ||R x - c||_2^2  subject to  lb[j] <= x[j] <= ub[j].
 */
export function solveBoxConstrainedReduced(R, c, m, n, lb, ub, origRows = m) {
  const x = new Float64Array(n);
  const state = new Int8Array(n);

  for (let j = 0; j < n; j += 1) {
    if (lb[j] > ub[j] + 1e-12) {
      throw new Error(`Infeasible channel ${j} bounds: [${lb[j]}, ${ub[j]}].`);
    }
    if (Math.abs(ub[j] - lb[j]) <= 1e-15) {
      x[j] = lb[j];
      state[j] = -1;
    } else if (Number.isFinite(lb[j]) && Number.isFinite(ub[j])) {
      x[j] = Math.min(ub[j], Math.max(lb[j], 0));
    } else if (Number.isFinite(lb[j])) {
      x[j] = Math.max(lb[j], 0);
    } else if (Number.isFinite(ub[j])) {
      x[j] = Math.min(ub[j], 0);
    } else {
      x[j] = 0;
    }
  }

  const grad = new Float64Array(n);
  const resid = new Float64Array(m);

  const computeGrad = () => {
    for (let i = 0; i < m; i += 1) {
      let s = -c[i];
      for (let j = 0; j < n; j += 1) s += R[i * n + j] * x[j];
      resid[i] = s;
    }
    for (let j = 0; j < n; j += 1) {
      let g = 0;
      for (let i = 0; i < m; i += 1) g += R[i * n + j] * resid[i];
      grad[j] = g;
    }
  };

  let scaleR = 0;
  for (let i = 0; i < R.length; i += 1) scaleR += R[i] * R[i];
  const gradTol = 1e-11 * Math.max(1, Math.sqrt(scaleR));
  const maxOuter = 20 * n + 100;

  for (let outer = 0; outer < maxOuter; outer += 1) {
    let innerGuard = 0;
    while (innerGuard < 10 * n + 20) {
      innerGuard += 1;
      const freeIdx = [];
      for (let j = 0; j < n; j += 1) {
        if (state[j] === 0) freeIdx.push(j);
      }
      if (freeIdx.length === 0) break;

      const nf = freeIdx.length;
      const Af = new Float64Array(m * nf);
      const bf = new Float64Array(m);
      for (let i = 0; i < m; i += 1) {
        let rhs = c[i];
        for (let j = 0; j < n; j += 1) {
          if (state[j] !== 0) rhs -= R[i * n + j] * x[j];
        }
        bf[i] = rhs;
        for (let k = 0; k < nf; k += 1) Af[i * nf + k] = R[i * n + freeIdx[k]];
      }

      const zFree = svdLeastSquares(Af, bf, m, nf, null, origRows);
      let alpha = 1;
      let blockingIdx = -1;
      let blockingSide = 0;

      for (let k = 0; k < nf; k += 1) {
        const j = freeIdx[k];
        const zj = zFree[k];
        const xj = x[j];
        if (zj < lb[j] - 1e-12) {
          const denom = xj - zj;
          const a = denom > 0 ? (xj - lb[j]) / denom : 0;
          if (a < alpha) {
            alpha = Math.max(0, a);
            blockingIdx = j;
            blockingSide = -1;
          }
        } else if (zj > ub[j] + 1e-12) {
          const denom = zj - xj;
          const a = denom > 0 ? (ub[j] - xj) / denom : 0;
          if (a < alpha) {
            alpha = Math.max(0, a);
            blockingIdx = j;
            blockingSide = 1;
          }
        }
      }

      if (blockingIdx === -1) {
        for (let k = 0; k < nf; k += 1) {
          const j = freeIdx[k];
          x[j] = Math.min(ub[j], Math.max(lb[j], zFree[k]));
        }
        break;
      }

      for (let k = 0; k < nf; k += 1) {
        const j = freeIdx[k];
        x[j] = x[j] + alpha * (zFree[k] - x[j]);
      }
      x[blockingIdx] = blockingSide === -1 ? lb[blockingIdx] : ub[blockingIdx];
      state[blockingIdx] = blockingSide;
    }

    computeGrad();
    let bestJ = -1;
    let bestViolation = gradTol;
    for (let j = 0; j < n; j += 1) {
      if (Math.abs(ub[j] - lb[j]) <= 1e-15) continue;
      if (state[j] === -1 && grad[j] < -bestViolation) {
        bestViolation = -grad[j];
        bestJ = j;
      } else if (state[j] === 1 && grad[j] > bestViolation) {
        bestViolation = grad[j];
        bestJ = j;
      }
    }
    if (bestJ === -1) break;
    state[bestJ] = 0;
  }

  return x;
}

/**
 * Exact Euclidean projection onto { x : lb <= x <= ub, sum_i |x_i| <= sumMax }.
 * Throws an error if the constraint intersection is infeasible (min_{x in [lb, ub]} ||x||_1 > sumMax).
 */
export function projectBoxAndL1(v, lb, ub, sumMax) {
  const n = v.length;
  const clamped = new Float64Array(n);
  let minPossibleL1 = 0;
  for (let i = 0; i < n; i += 1) {
    if (lb[i] > ub[i] + 1e-12) {
      throw new Error(`Infeasible box bounds on channel ${i}: [${lb[i]}, ${ub[i]}].`);
    }
    if (lb[i] > 0) minPossibleL1 += lb[i];
    else if (ub[i] < 0) minPossibleL1 += -ub[i];
    clamped[i] = Math.min(ub[i], Math.max(lb[i], v[i]));
  }
  if (!Number.isFinite(sumMax)) return clamped;
  if (minPossibleL1 > sumMax + 1e-10) {
    throw new Error(
      `Infeasible hardware constraints: minimum possible L1 current sum (${minPossibleL1.toFixed(6)}) exceeds coef_sum_max (${sumMax}).`
    );
  }

  let l1 = 0;
  for (let i = 0; i < n; i += 1) l1 += Math.abs(clamped[i]);
  if (l1 <= sumMax + 1e-12) return clamped;

  const evalLambda = (lam) => {
    let s = 0;
    for (let i = 0; i < n; i += 1) {
      const vi = v[i];
      const shrunk = vi > lam ? vi - lam : vi < -lam ? vi + lam : 0;
      const proj = Math.min(ub[i], Math.max(lb[i], shrunk));
      s += Math.abs(proj);
    }
    return s;
  };

  let lo = 0;
  let hi = 1;
  for (let i = 0; i < n; i += 1) {
    hi = Math.max(hi, Math.abs(v[i]) + 1);
  }
  while (evalLambda(hi) > sumMax && hi < 1e18) hi *= 2;
  if (evalLambda(hi) > sumMax + 1e-9) {
    throw new Error(`Infeasible L1 box projection for coef_sum_max=${sumMax}.`);
  }

  for (let it = 0; it < 90; it += 1) {
    const mid = 0.5 * (lo + hi);
    if (evalLambda(mid) > sumMax) lo = mid;
    else hi = mid;
  }

  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const vi = v[i];
    const shrunk = vi > hi ? vi - hi : vi < -hi ? vi + hi : 0;
    out[i] = Math.min(ub[i], Math.max(lb[i], shrunk));
  }
  return out;
}

/**
 * Project the zero vector onto all channel box bounds and per-coil L1 sum limits.
 * Returns exact zeros when feasible, clamps to the closest feasible point when bounds
 * exclude zero, and throws if the hardware constraints are mutually infeasible.
 */
export function projectFeasibleZero(bounds, coilSumGroups = null) {
  const n = bounds.length;
  const x = new Float64Array(n);
  for (let j = 0; j < n; j += 1) {
    const [lo, hi] = bounds[j];
    if (lo > hi + 1e-12) {
      throw new Error(`Infeasible channel ${j} bounds: [${lo}, ${hi}].`);
    }
    x[j] = Math.min(hi, Math.max(lo, 0));
  }
  if (Array.isArray(coilSumGroups)) {
    for (const grp of coilSumGroups) {
      if (!Number.isFinite(grp.sumMax)) continue;
      const idx = grp.indices;
      const subV = new Float64Array(idx.length);
      const subLb = new Float64Array(idx.length);
      const subUb = new Float64Array(idx.length);
      for (let k = 0; k < idx.length; k += 1) {
        subV[k] = x[idx[k]];
        subLb[k] = bounds[idx[k]][0];
        subUb[k] = bounds[idx[k]][1];
      }
      const proj = projectBoxAndL1(subV, subLb, subUb, grp.sumMax);
      for (let k = 0; k < idx.length; k += 1) x[idx[k]] = proj[k];
    }
  }
  return x;
}

/**
 * Exact Goldfarb-Idnani (1983) Dual Active-Set Quadratic Programming solver:
 *   min_x  0.5 * x^T G x - a^T x
 *   s.t.   C_k^T x >= b_k   for k = 0 .. q-1
 *
 * Matches Fortran `quadprog.solve_qp` (used by Shimming Toolbox's QuadProgOpt).
 * Immune to ill-conditioning (e.g. diag(1e8, 1)) via Cholesky preconditioning +
 * orthogonal Givens QR updates, with exact infeasibility detection and strict
 * per-component KKT verification.
 */
export function solveGoldfarbIdnani(G, a, Ccols, bVals) {
  const m = a.length;
  const q = Ccols.length;

  // 1. Cholesky factorization G = L * L^T (lower triangular L stored row-major)
  const L = new Float64Array(m * m);
  for (let i = 0; i < m; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let sum = G[i * m + j];
      for (let k = 0; k < j; k += 1) sum -= L[i * m + k] * L[j * m + k];
      if (i === j) {
        if (!Number.isFinite(sum) || sum <= 0) {
          throw new Error("Quadratic programming Hessian matrix is not positive definite.");
        }
        L[i * m + i] = Math.sqrt(sum);
      } else {
        L[i * m + j] = sum / L[j * m + j];
      }
    }
  }

  // Compute J = L^{-T} (upper triangular, stored row-major: J[row * m + col])
  // So J * J^T = G^{-1} and J^T * G * J = I.
  const J = new Float64Array(m * m);
  for (let col = 0; col < m; col += 1) {
    // Solve L * y = e_col -> then J[row, col] = (L^{-1})[col, row]
    const y = new Float64Array(m);
    y[col] = 1 / L[col * m + col];
    for (let i = col + 1; i < m; i += 1) {
      let s = 0;
      for (let k = col; k < i; k += 1) s += L[i * m + k] * y[k];
      y[i] = -s / L[i * m + i];
    }
    // (L^{-T})[row, col] = (L^{-1})[col, row] => here y[i] is (L^{-1})[i, col]
    for (let i = col; i < m; i += 1) {
      J[col * m + i] = y[i];
    }
  }

  // Unconstrained minimizer: solve L * y = a, then L^T * x = y
  const y0 = new Float64Array(m);
  for (let i = 0; i < m; i += 1) {
    let s = a[i];
    for (let k = 0; k < i; k += 1) s -= L[i * m + k] * y0[k];
    y0[i] = s / L[i * m + i];
  }
  const x = new Float64Array(m);
  for (let i = m - 1; i >= 0; i -= 1) {
    let s = y0[i];
    for (let k = i + 1; k < m; k += 1) s -= L[k * m + i] * x[k];
    x[i] = s / L[i * m + i];
  }

  // Constraint norms for scale-invariant violation selection
  const cNorms = new Float64Array(q);
  for (let k = 0; k < q; k += 1) {
    const col = Ccols[k];
    let s = 0;
    for (let i = 0; i < m; i += 1) s += col[i] * col[i];
    cNorms[k] = Math.sqrt(s) || 1;
  }

  // Active set state
  const active = new Int32Array(m);
  const isActive = new Uint8Array(q);
  const u = new Float64Array(m);
  const R = new Float64Array(m * m); // upper triangular R[row * m + col], rows/cols 0..nAct-1
  let nAct = 0;

  const givens = (aVal, bVal) => {
    if (bVal === 0) return [1, 0, aVal];
    if (aVal === 0) return [0, bVal > 0 ? 1 : -1, Math.abs(bVal)];
    const r = Math.hypot(aVal, bVal);
    return [aVal / r, bVal / r, r];
  };

  // Apply Givens rotation [[c, s], [-s, c]] to columns (colA, colB) of J from the right:
  // [J_a', J_b'] = [c*J_a + s*J_b, -s*J_a + c*J_b]
  const rotateJCols = (colA, colB, c, s) => {
    for (let row = 0; row < m; row += 1) {
      const ja = J[row * m + colA];
      const jb = J[row * m + colB];
      J[row * m + colA] = c * ja + s * jb;
      J[row * m + colB] = -s * ja + c * jb;
    }
  };

  const dropConstraint = (lDrop) => {
    const droppedIdx = active[lDrop];
    isActive[droppedIdx] = 0;
    // Shift active, u, and columns of R left from lDrop+1..nAct-1
    for (let k = lDrop; k < nAct - 1; k += 1) {
      active[k] = active[k + 1];
      u[k] = u[k + 1];
      for (let row = 0; row <= k + 1; row += 1) {
        R[row * m + k] = R[row * m + k + 1];
      }
    }
    for (let row = 0; row < nAct; row += 1) R[row * m + (nAct - 1)] = 0;
    nAct -= 1;

    // Eliminate subdiagonal R[(k+1), k] for k = lDrop .. nAct-1 via Givens rotations
    for (let k = lDrop; k < nAct; k += 1) {
      const aVal = R[k * m + k];
      const bVal = R[(k + 1) * m + k];
      if (bVal === 0) continue;
      const [c, s, r] = givens(aVal, bVal);
      R[k * m + k] = r;
      R[(k + 1) * m + k] = 0;
      for (let col = k + 1; col < nAct; col += 1) {
        const top = R[k * m + col];
        const bot = R[(k + 1) * m + col];
        R[k * m + col] = c * top + s * bot;
        R[(k + 1) * m + col] = -s * top + c * bot;
      }
      rotateJCols(k, k + 1, c, s);
    }
  };

  const addConstraint = (pIdx, d, uPlus) => {
    // Eliminate d[k] for k = m-1 down to nAct+1 into d[k-1] using Givens rotations on J
    for (let k = m - 1; k > nAct; k -= 1) {
      const aVal = d[k - 1];
      const bVal = d[k];
      if (bVal === 0) continue;
      const [c, s, r] = givens(aVal, bVal);
      d[k - 1] = r;
      d[k] = 0;
      rotateJCols(k - 1, k, c, s);
    }
    for (let row = 0; row <= nAct; row += 1) {
      R[row * m + nAct] = d[row];
    }
    active[nAct] = pIdx;
    isActive[pIdx] = 1;
    u[nAct] = uPlus;
    nAct += 1;
  };

  const maxIter = 50 * (m + q) + 500;
  let converged = false;

  for (let iter = 0; iter < maxIter; iter += 1) {
    // Step 1: pick most violated inactive constraint
    let pIdx = -1;
    let worstNormSlack = -1e-12;
    let worstRawSlack = 0;
    for (let k = 0; k < q; k += 1) {
      if (isActive[k]) continue;
      const col = Ccols[k];
      let dot = 0;
      for (let i = 0; i < m; i += 1) dot += col[i] * x[i];
      const rawSlack = dot - bVals[k];
      const normSlack = rawSlack / cNorms[k];
      if (normSlack < worstNormSlack) {
        worstNormSlack = normSlack;
        worstRawSlack = rawSlack;
        pIdx = k;
      }
    }
    if (pIdx === -1) {
      converged = true;
      break;
    }

    const cp = Ccols[pIdx];
    let uPlus = 0;
    let sP = worstRawSlack;

    // Step 2: inner dual-step loop until constraint p is added or infeasibility is proven
    let innerSteps = 0;
    while (innerSteps <= m + q + 10) {
      innerSteps += 1;

      // d = J^T * cp
      const d = new Float64Array(m);
      for (let j = 0; j < m; j += 1) {
        let s = 0;
        for (let i = 0; i < m; i += 1) s += J[i * m + j] * cp[i];
        d[j] = s;
      }

      // Primal direction z = J_2 * d_2
      const z = new Float64Array(m);
      let d2NormSq = 0;
      for (let j = nAct; j < m; j += 1) {
        const dj = d[j];
        d2NormSq += dj * dj;
        if (dj !== 0) {
          for (let i = 0; i < m; i += 1) z[i] += J[i * m + j] * dj;
        }
      }

      // Dual multiplier direction r = R^{-1} * d_1
      const r = new Float64Array(nAct);
      for (let i = nAct - 1; i >= 0; i -= 1) {
        let s = d[i];
        for (let k = i + 1; k < nAct; k += 1) s -= R[i * m + k] * r[k];
        const diag = R[i * m + i];
        r[i] = Math.abs(diag) > 1e-18 ? s / diag : 0;
      }

      // Partial step t1 (dual feasibility)
      let t1 = Infinity;
      let lDrop = -1;
      for (let k = 0; k < nAct; k += 1) {
        if (r[k] > 1e-14) {
          const ratio = u[k] / r[k];
          if (ratio < t1) {
            t1 = ratio;
            lDrop = k;
          }
        }
      }

      // Full step t2 (primal feasibility of entering constraint p)
      let zDotCp = 0;
      for (let i = 0; i < m; i += 1) zDotCp += z[i] * cp[i];
      let d1NormSq = 0;
      for (let j = 0; j < nAct; j += 1) d1NormSq += d[j] * d[j];
      const hasPrimalDir = d2NormSq > 1e-26 * Math.max(1, d1NormSq) && zDotCp > 1e-28 * cNorms[pIdx] * cNorms[pIdx];
      const t2 = hasPrimalDir ? -sP / zDotCp : Infinity;

      const t = Math.min(t1, t2);
      if (!Number.isFinite(t)) {
        throw new Error(
          "Quadratic programming constraints (box bounds and coef_sum_max) are infeasible."
        );
      }

      if (!Number.isFinite(t2)) {
        // Pure dual step: update multipliers and drop blocking active constraint
        for (let k = 0; k < nAct; k += 1) u[k] -= t1 * r[k];
        uPlus += t1;
        dropConstraint(lDrop);
        continue;
      }

      // Primal + dual step
      for (let i = 0; i < m; i += 1) x[i] += t * z[i];
      for (let k = 0; k < nAct; k += 1) u[k] -= t * r[k];
      uPlus += t;

      if (t === t2) {
        addConstraint(pIdx, d, uPlus);
        break;
      } else {
        // Recompute slack sP at updated x and drop blocking active constraint
        let dot = 0;
        for (let i = 0; i < m; i += 1) dot += cp[i] * x[i];
        sP = dot - bVals[pIdx];
        dropConstraint(lDrop);
      }
    }
  }

  if (!converged) {
    throw new Error(
      "Quadratic programming optimizer did not converge within maximum active-set iterations."
    );
  }

  // Verify strict KKT conditions (primal feasibility, dual feasibility, per-component stationarity)
  for (let k = 0; k < q; k += 1) {
    const col = Ccols[k];
    let dot = 0;
    for (let i = 0; i < m; i += 1) dot += col[i] * x[i];
    const tol = 1e-6 * Math.max(1, Math.abs(bVals[k]), cNorms[k]);
    if (dot - bVals[k] < -tol) {
      throw new Error(`Quadratic programming primal constraint ${k} violated by ${dot - bVals[k]}.`);
    }
  }
  for (let k = 0; k < nAct; k += 1) {
    if (u[k] < -1e-6 * Math.max(1, Math.abs(u[k]))) {
      throw new Error(`Quadratic programming dual multiplier ${k} is negative (${u[k]}).`);
    }
  }
  for (let i = 0; i < m; i += 1) {
    let gxi = 0;
    for (let j = 0; j < m; j += 1) gxi += G[i * m + j] * x[j];
    let cui = 0;
    let cuAbs = 0;
    for (let k = 0; k < nAct; k += 1) {
      const term = Ccols[active[k]][i] * u[k];
      cui += term;
      cuAbs += Math.abs(term);
    }
    const statErr = Math.abs(gxi - a[i] - cui);
    const rowScale = Math.max(1, Math.abs(a[i]), Math.abs(gxi), cuAbs);
    if (statErr > 1e-5 * rowScale) {
      throw new Error(
        `Quadratic programming KKT stationarity failed on component ${i}: residual ${statErr} (scale ${rowScale}).`
      );
    }
  }

  return x;
}

/**
 * Solve Shimming Toolbox's QuadProgOpt convex QP using exact Goldfarb-Idnani dual active-set:
 *   min_{x, t}  0.5 * [x; t]^T P [x; t] + [b0; 0]^T [x; t]
 *   s.t.        lb <= x <= ub,  t >= x,  t >= -x,  sum_{j in G} t_j <= sumMax_G
 *
 * Matches quadprog.solve_qp in Shimming Toolbox v1.5.0 (epsilon = 1e-6 on both x and t).
 */
function solveQuadProg({ Hbase, b0, bounds, coilSumGroups }) {
  const n = b0.length;
  const epsilon = 1e-6;
  const activeSumGroups = (coilSumGroups ?? []).filter(
    (g) => Number.isFinite(g.sumMax) && g.indices.length > 0
  );

  // Quick infeasibility check up front via projectFeasibleZero
  projectFeasibleZero(bounds, coilSumGroups);

  if (activeSumGroups.length === 0) {
    // Without L1 sum constraints, at optimum t_j = |x_j|, so epsilon * (||x||^2 + ||t||^2) == 2*epsilon*||x||^2.
    // Solving directly in R^n gives exact identical solution to R^{2n} with half the dimension.
    const G = new Float64Array(n * n);
    const a = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      a[i] = -b0[i];
      for (let j = 0; j < n; j += 1) {
        G[i * n + j] = 2 * (Hbase[i * n + j] + (i === j ? 2 * epsilon : 0));
      }
    }
    const Ccols = [];
    const bVals = [];
    for (let j = 0; j < n; j += 1) {
      const [lo, hi] = bounds[j];
      if (Number.isFinite(lo)) {
        const col = new Float64Array(n);
        col[j] = 1;
        Ccols.push(col);
        bVals.push(lo);
      }
      if (Number.isFinite(hi)) {
        const col = new Float64Array(n);
        col[j] = -1;
        Ccols.push(col);
        bVals.push(-hi);
      }
    }
    return solveGoldfarbIdnani(G, a, Ccols, bVals);
  }

  // Full 2n formulation z = [x; t] matching QuadProgOpt._get_linear_inequality_matrices verbatim
  const m = 2 * n;
  const G = new Float64Array(m * m);
  const a = new Float64Array(m);
  for (let i = 0; i < n; i += 1) {
    a[i] = -b0[i];
    for (let j = 0; j < n; j += 1) {
      G[i * m + j] = 2 * (Hbase[i * n + j] + (i === j ? epsilon : 0));
    }
    G[(n + i) * m + (n + i)] = 2 * epsilon;
  }

  const Ccols = [];
  const bVals = [];

  // t_j >= x_j  <=>  -x_j + t_j >= 0
  // t_j >= -x_j <=>   x_j + t_j >= 0
  for (let j = 0; j < n; j += 1) {
    const cPos = new Float64Array(m);
    cPos[j] = 1;
    cPos[n + j] = 1;
    Ccols.push(cPos);
    bVals.push(0);

    const cNeg = new Float64Array(m);
    cNeg[j] = -1;
    cNeg[n + j] = 1;
    Ccols.push(cNeg);
    bVals.push(0);
  }

  // Per-coil L1 sum limits: sum_{j in G} t_j <= sumMax  <=>  -sum_{j in G} t_j >= -sumMax
  for (const grp of activeSumGroups) {
    const col = new Float64Array(m);
    for (const idx of grp.indices) col[n + idx] = -1;
    Ccols.push(col);
    bVals.push(-grp.sumMax);
  }

  // Box bounds on x_j
  for (let j = 0; j < n; j += 1) {
    const [lo, hi] = bounds[j];
    if (Number.isFinite(lo)) {
      const col = new Float64Array(m);
      col[j] = 1;
      Ccols.push(col);
      bVals.push(lo);
    }
    if (Number.isFinite(hi)) {
      const col = new Float64Array(m);
      col[j] = -1;
      Ccols.push(col);
      bVals.push(-hi);
    }
  }

  const zSol = solveGoldfarbIdnani(G, a, Ccols, bVals);
  return Float64Array.from(zSol.subarray(0, n));
}

export function verifyConstrainedSolution(x, bounds, coilSumGroups, tol = 1e-6) {
  for (let j = 0; j < x.length; j += 1) {
    if (!Number.isFinite(x[j])) {
      throw new Error(`Optimizer produced non-finite current on channel ${j}.`);
    }
    if (x[j] < bounds[j][0] - tol || x[j] > bounds[j][1] + tol) {
      throw new Error(`Channel ${j} current (${x[j]}) violates hardware bounds [${bounds[j][0]}, ${bounds[j][1]}].`);
    }
  }
  if (Array.isArray(coilSumGroups)) {
    for (const grp of coilSumGroups) {
      if (!Number.isFinite(grp.sumMax)) continue;
      let l1 = 0;
      for (const idx of grp.indices) l1 += Math.abs(x[idx]);
      if (l1 > grp.sumMax + tol) {
        throw new Error(`Coil L1 current sum (${l1.toFixed(6)}) exceeds coef_sum_max (${grp.sumMax}).`);
      }
    }
  }
}

/**
 * Core single-group B0 shim optimizer matching Shimming Toolbox's Optimizer subclasses:
 *   - 'lin_lsq' (LinearLsqOptimizer: box-constrained least squares)
 *   - 'pseudo_inverse' (Optimizer: unconstrained Moore-Penrose SVD pseudoinverse)
 *   - 'quad_prog' (QuadProgOpt: exact Goldfarb-Idnani box + per-coil L1 sum-of-currents QP)
 */
export function optimizeShimGroup({
  coilMat,
  nVoxels,
  nChannels,
  unshimmedVec,
  weights,
  bounds,
  method = "lin_lsq",
  regFactor = 0,
  coilSumGroups = null,
}) {
  if (nChannels === 0) return new Float64Array(0);

  const hasFiniteSum =
    Array.isArray(coilSumGroups) && coilSumGroups.some((g) => Number.isFinite(g.sumMax));

  if ((method === "lin_lsq" || method === "least_squares") && hasFiniteSum) {
    throw new Error(
      "Constrained least-squares (lin_lsq) cannot enforce coef_sum_max limits; select Quadratic programming (quad_prog) instead."
    );
  }

  if (nVoxels === 0) {
    if (method === "pseudo_inverse") return new Float64Array(nChannels);
    const x0 = projectFeasibleZero(bounds, coilSumGroups);
    verifyConstrainedSolution(x0, bounds, coilSumGroups);
    return x0;
  }

  let allZero = true;
  for (let i = 0; i < nVoxels; i += 1) {
    if (unshimmedVec[i] !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) {
    if (method === "pseudo_inverse") return new Float64Array(nChannels);
    // Only short-circuit to zeros if zero is strictly feasible under all hardware bounds;
    // otherwise fall through to the constrained optimizer to minimize residual inside bounds.
    let zeroFeasible = true;
    for (let j = 0; j < nChannels; j += 1) {
      if (bounds[j][0] > 0 || bounds[j][1] < 0) {
        zeroFeasible = false;
        break;
      }
    }
    if (zeroFeasible) {
      projectFeasibleZero(bounds, coilSumGroups);
      return new Float64Array(nChannels);
    }
  }

  if (method === "quad_prog") {
    let wSum = 0;
    let factorSq = 0;
    for (let i = 0; i < nVoxels; i += 1) {
      wSum += weights[i];
      factorSq += weights[i] * unshimmedVec[i] * unshimmedVec[i];
    }
    const stabilityFactor = factorSq / wSum || 1;
    const invFactor = 1 / (wSum * stabilityFactor);

    const Hbase = new Float64Array(nChannels * nChannels);
    const b0 = new Float64Array(nChannels);
    for (let i = 0; i < nVoxels; i += 1) {
      const wi = weights[i] * invFactor;
      const ui = unshimmedVec[i];
      const rowOff = i * nChannels;
      for (let c = 0; c < nChannels; c += 1) {
        const mc = coilMat[rowOff + c];
        const wmc = wi * mc;
        b0[c] += 2 * wmc * ui;
        for (let d = c; d < nChannels; d += 1) {
          Hbase[c * nChannels + d] += wmc * coilMat[rowOff + d];
        }
      }
    }
    for (let c = 0; c < nChannels; c += 1) {
      for (let d = 0; d < c; d += 1) {
        Hbase[c * nChannels + d] = Hbase[d * nChannels + c];
      }
      if (regFactor > 0) {
        // Exact upstream OptimizerUtils.set_reg_vector: reg_factor / (n_channels * |ub - lb|)
        const boundWidth = Math.abs(bounds[c][1] - bounds[c][0]);
        if (Number.isFinite(boundWidth) && boundWidth > 0) {
          Hbase[c * nChannels + c] += regFactor / (nChannels * boundWidth);
        }
      }
    }

    const x = solveQuadProg({ Hbase, b0, bounds, coilSumGroups });
    verifyConstrainedSolution(x, bounds, coilSumGroups);
    return x;
  }

  // Build weighted linear system matching upstream basic_optimizer.Optimizer.optimize:
  //   1. Scale sqrt(w) * coil_mat and sqrt(w) * unshimmed by factor_fmap = ||sqrt(w) * unshimmed||_2
  //   2. When regFactor > 0 (for BOTH lin_lsq and pseudo_inverse), append diagonal rows:
  //      reg_factor / reg_factor_channel / ||1 / reg_factor_channel||_2
  //      where reg_factor_channel[c] = |ub[c] - lb[c]|.
  const hasReg = regFactor > 0;
  const mTotal = hasReg ? nVoxels + nChannels : nVoxels;
  const A = new Float64Array(mTotal * nChannels);
  const b = new Float64Array(mTotal);

  let uSqSum = 0;
  for (let i = 0; i < nVoxels; i += 1) {
    uSqSum += weights[i] * unshimmedVec[i] * unshimmedVec[i];
  }
  const factorFmap = Math.sqrt(uSqSum) || 1;
  const invFactorFmap = 1 / factorFmap;

  for (let i = 0; i < nVoxels; i += 1) {
    const sw = Math.sqrt(weights[i]) * invFactorFmap;
    b[i] = -sw * unshimmedVec[i];
    const rowOff = i * nChannels;
    for (let c = 0; c < nChannels; c += 1) {
      A[rowOff + c] = sw * coilMat[rowOff + c];
    }
  }

  if (hasReg) {
    const invWidth = new Float64Array(nChannels);
    let invWidthNormSq = 0;
    for (let c = 0; c < nChannels; c += 1) {
      const boundWidth = Math.abs(bounds[c][1] - bounds[c][0]);
      if (Number.isFinite(boundWidth) && boundWidth > 0) {
        const inv = 1 / boundWidth;
        invWidth[c] = inv;
        invWidthNormSq += inv * inv;
      }
    }
    const factorReg = Math.sqrt(invWidthNormSq) || 1;
    for (let c = 0; c < nChannels; c += 1) {
      A[(nVoxels + c) * nChannels + c] = (regFactor * invWidth[c]) / factorReg;
      b[nVoxels + c] = 0;
    }
  }

  // Condition-preserving thin QR reduction while retaining original row count mTotal for SVD rank cutoff
  let R = A;
  let rhs = b;
  let mRed = mTotal;
  if (mTotal > nChannels) {
    const qr = thinQrReduce(A, b, mTotal, nChannels);
    R = qr.R;
    rhs = qr.c;
    mRed = qr.rows;
  }

  if (method === "pseudo_inverse") {
    return svdLeastSquares(R, rhs, mRed, nChannels, null, mTotal);
  }

  const lb = new Float64Array(nChannels);
  const ub = new Float64Array(nChannels);
  let anyFinite = false;
  for (let c = 0; c < nChannels; c += 1) {
    lb[c] = bounds[c][0];
    ub[c] = bounds[c][1];
    if (Number.isFinite(lb[c]) || Number.isFinite(ub[c])) anyFinite = true;
  }

  if (!anyFinite) {
    return svdLeastSquares(R, rhs, mRed, nChannels, null, mTotal);
  }
  const x = solveBoxConstrainedReduced(R, rhs, mRed, nChannels, lb, ub, mTotal);
  verifyConstrainedSolution(x, bounds, coilSumGroups);
  return x;
}
