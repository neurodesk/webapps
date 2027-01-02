// Non-negative least squares (NNLS):
// - Householder-QR Lawson-Hanson NNLS with optional Tikhonov penalty mu
// - Fast warm-started Cholesky active-set Gram workspace (NNLSGramWorkspace)
// - Exact closed-form 2-variable bounded NNLS (solveNnls2Gram)
// Column-major matrix convention for A (m x n): A[i, j] === A[j * m + i].

const EPS = Number.EPSILON;

export function computeDataResidualSq(A, m, n, b, x) {
  let sumSq = 0;
  for (let i = 0; i < m; i += 1) {
    let pred = 0;
    for (let j = 0; j < n; j += 1) {
      const xj = x[j];
      if (xj !== 0) pred += A[j * m + i] * xj;
    }
    const diff = pred - b[i];
    sumSq += diff * diff;
  }
  return sumSq;
}

function solveSubsetHouseholderQR(M, rows, rhs, activeCols, p) {
  const W = new Float64Array(rows * p);
  for (let k = 0; k < p; k += 1) {
    const srcOff = activeCols[k] * rows;
    W.set(M.subarray(srcOff, srcOff + rows), k * rows);
  }
  const qtb = Float64Array.from(rhs);

  for (let k = 0; k < p; k += 1) {
    const colOff = k * rows;
    let normSq = 0;
    for (let i = k; i < rows; i += 1) {
      const v = W[colOff + i];
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0) continue;
    const alpha = W[colOff + k];
    const beta = alpha >= 0 ? -norm : norm;
    const v0 = alpha - beta;
    let vNormSq = v0 * v0;
    for (let i = k + 1; i < rows; i += 1) {
      const v = W[colOff + i];
      vNormSq += v * v;
    }
    const tau = 2 / vNormSq;
    W[colOff + k] = beta;

    for (let j = k + 1; j < p; j += 1) {
      const jOff = j * rows;
      let dot = v0 * W[jOff + k];
      for (let i = k + 1; i < rows; i += 1) dot += W[colOff + i] * W[jOff + i];
      const scale = tau * dot;
      W[jOff + k] -= scale * v0;
      for (let i = k + 1; i < rows; i += 1) W[jOff + i] -= scale * W[colOff + i];
    }

    let dotB = v0 * qtb[k];
    for (let i = k + 1; i < rows; i += 1) dotB += W[colOff + i] * qtb[i];
    const scaleB = tau * dotB;
    qtb[k] -= scaleB * v0;
    for (let i = k + 1; i < rows; i += 1) qtb[i] -= scaleB * W[colOff + i];
  }

  const R = new Float64Array(p * p);
  let maxDiag = 0;
  for (let r = 0; r < p; r += 1) {
    const diag = Math.abs(W[r * rows + r]);
    if (diag > maxDiag) maxDiag = diag;
    for (let c = r; c < p; c += 1) R[r * p + c] = W[c * rows + r];
  }

  const diagTol = maxDiag * Math.max(rows, p) * EPS * 16;
  const z = new Float64Array(p);
  let rankDeficient = maxDiag === 0;
  for (let r = p - 1; r >= 0; r -= 1) {
    const diag = R[r * p + r];
    if (Math.abs(diag) <= diagTol) {
      rankDeficient = true;
      z[r] = 0;
      continue;
    }
    let sum = qtb[r];
    for (let c = r + 1; c < p; c += 1) sum -= R[r * p + c] * z[c];
    z[r] = sum / diag;
  }

  return { z, R, rankDeficient };
}

function invQuadFormFromUpperR(R, xp, p) {
  if (p === 0) return 0;
  const y = new Float64Array(p);
  let sumSq = 0;
  for (let i = 0; i < p; i += 1) {
    const diag = R[i * p + i];
    if (diag === 0) return Number.NaN;
    let s = xp[i];
    for (let k = 0; k < i; k += 1) s -= R[k * p + i] * y[k];
    const yi = s / diag;
    y[i] = yi;
    sumSq += yi * yi;
  }
  return sumSq;
}

/**
 * Reference Householder-QR Lawson-Hanson NNLS solver.
 * Solves min_{x >= 0} ||A x - b||_2^2 + mu^2 ||x||_2^2.
 */
export function nnlsSolve(A, m, n, b, mu = 0, opts = {}) {
  const maxIter = opts.maxIter ?? Math.max(3 * n, 30);
  const useReg = mu > 0;
  const rows = useReg ? m + n : m;
  const maxPassive = Math.min(rows, n);

  let M = A;
  let rhs = b;
  if (useReg) {
    M = new Float64Array(rows * n);
    for (let j = 0; j < n; j += 1) {
      M.set(A.subarray(j * m, (j + 1) * m), j * rows);
      M[j * rows + m + j] = mu;
    }
    rhs = new Float64Array(rows);
    rhs.set(b, 0);
  }

  let cScale = 0;
  for (let j = 0; j < n; j += 1) {
    let dot = 0;
    const colOff = j * m;
    for (let i = 0; i < m; i += 1) dot += A[colOff + i] * b[i];
    const absDot = Math.abs(dot);
    if (absDot > cScale) cScale = absDot;
  }

  const x = new Float64Array(n);
  if (cScale === 0) {
    let resNormSq = 0;
    for (let i = 0; i < m; i += 1) resNormSq += b[i] * b[i];
    return {
      x,
      activeIndices: new Int32Array(0),
      nPassive: 0,
      resNormSq,
      seminormSq: 0,
      invQuadForm: 0,
      converged: true,
    };
  }

  const wTol = 16 * Math.max(m, n) * EPS * cScale;
  const inP = new Uint8Array(n);
  const activeCols = new Int32Array(n);
  let p = 0;

  if (opts.seedActive && (opts.seedCount ?? opts.seedActive.length) > 0) {
    const seedLen = Math.min(opts.seedCount ?? opts.seedActive.length, maxPassive);
    for (let k = 0; k < seedLen; k += 1) {
      const col = opts.seedActive[k];
      if (col >= 0 && col < n && !inP[col]) {
        inP[col] = 1;
        activeCols[p] = col;
        p += 1;
      }
    }
    while (p > 0) {
      const { z, rankDeficient } = solveSubsetHouseholderQR(M, rows, rhs, activeCols, p);
      if (rankDeficient) {
        inP.fill(0);
        p = 0;
        x.fill(0);
        break;
      }
      let minIdx = -1;
      let minVal = 0;
      for (let k = 0; k < p; k += 1) {
        if (z[k] <= minVal) {
          minVal = z[k];
          minIdx = k;
        }
      }
      if (minIdx >= 0) {
        const dropCol = activeCols[minIdx];
        inP[dropCol] = 0;
        x[dropCol] = 0;
        activeCols[minIdx] = activeCols[p - 1];
        p -= 1;
      } else {
        x.fill(0);
        for (let k = 0; k < p; k += 1) x[activeCols[k]] = z[k];
        break;
      }
    }
  }

  const rVec = new Float64Array(rows);
  const w = new Float64Array(n);
  const blocked = new Uint8Array(n);
  let lastR = null;
  let iter = 0;
  let converged = false;

  while (iter < maxIter) {
    for (let i = 0; i < rows; i += 1) rVec[i] = rhs[i];
    for (let k = 0; k < p; k += 1) {
      const col = activeCols[k];
      const xk = x[col];
      const colOff = col * rows;
      for (let i = 0; i < rows; i += 1) rVec[i] -= M[colOff + i] * xk;
    }

    let bestW = wTol;
    let bestCol = -1;
    for (let j = 0; j < n; j += 1) {
      if (inP[j] || blocked[j]) {
        w[j] = 0;
        continue;
      }
      const colOff = j * rows;
      let dot = 0;
      for (let i = 0; i < rows; i += 1) dot += M[colOff + i] * rVec[i];
      w[j] = dot;
      if (dot > bestW) {
        bestW = dot;
        bestCol = j;
      }
    }

    if (bestCol < 0 || p >= maxPassive) {
      converged = true;
      break;
    }

    inP[bestCol] = 1;
    activeCols[p] = bestCol;
    p += 1;

    while (iter < maxIter) {
      iter += 1;
      const { z, R, rankDeficient } = solveSubsetHouseholderQR(M, rows, rhs, activeCols, p);
      if (rankDeficient) {
        p -= 1;
        const rejectCol = activeCols[p];
        inP[rejectCol] = 0;
        x[rejectCol] = 0;
        blocked[rejectCol] = 1;
        break;
      }

      let allPositive = true;
      for (let k = 0; k < p; k += 1) {
        if (z[k] <= 0) {
          allPositive = false;
          break;
        }
      }

      if (allPositive) {
        x.fill(0);
        for (let k = 0; k < p; k += 1) x[activeCols[k]] = z[k];
        lastR = R;
        blocked.fill(0);
        break;
      }

      let step = 2;
      for (let k = 0; k < p; k += 1) {
        if (z[k] <= 0) {
          const col = activeCols[k];
          const denom = x[col] - z[k];
          const ratio = denom > 0 ? x[col] / denom : 0;
          if (ratio < step) step = ratio;
        }
      }

      if (step === 0) {
        p -= 1;
        const rejectCol = activeCols[p];
        inP[rejectCol] = 0;
        x[rejectCol] = 0;
        blocked[rejectCol] = 1;
        break;
      }

      for (let k = p - 1; k >= 0; k -= 1) {
        const col = activeCols[k];
        const nextVal = x[col] + step * (z[k] - x[col]);
        if (nextVal <= 0 || Math.abs(nextVal) <= EPS * Math.max(1, Math.abs(x[col]))) {
          x[col] = 0;
          inP[col] = 0;
          activeCols[k] = activeCols[p - 1];
          p -= 1;
        } else {
          x[col] = nextVal;
        }
      }
      lastR = null;
    }
  }

  if (p > 0 && lastR === null) {
    const solved = solveSubsetHouseholderQR(M, rows, rhs, activeCols, p);
    lastR = solved.R;
  }

  const activeIndices = activeCols.slice(0, p);
  const xp = new Float64Array(p);
  let seminormSq = 0;
  for (let k = 0; k < p; k += 1) {
    const val = x[activeIndices[k]];
    xp[k] = val;
    seminormSq += val * val;
  }
  const resNormSq = computeDataResidualSq(A, m, n, b, x);
  const invQuadForm = p > 0 && lastR ? invQuadFormFromUpperR(lastR, xp, p) : 0;

  return {
    x,
    activeIndices,
    nPassive: p,
    resNormSq,
    seminormSq,
    invQuadForm,
    converged,
  };
}

export function activeSetSignature(activeIndices, count) {
  let sig = 0n;
  for (let k = 0; k < count; k += 1) {
    sig |= 1n << BigInt(activeIndices[k]);
  }
  return sig;
}

/**
 * Fast Gram Cholesky active-set NNLS workspace with NaN fallback signal when ill-conditioned.
 */
export class NNLSGramWorkspace {
  constructor(m, n) {
    this.m = m;
    this.n = n;
    this.P = new Int32Array(n);
    this.inP = new Uint8Array(n);
    this.np = 0;
    this.GP = new Float64Array(n * n);
    this.L = new Float64Array(n * n);
    this.c = new Float64Array(n);
    this.cScale = 0;
    this.xp = new Float64Array(n);
    this.r = new Float64Array(m);
    this.w = new Float64Array(n);
    this.dinv = new Float64Array(n);
    this.y = new Float64Array(n);
    this.jfree = new Int32Array(n);
    this.Gfull = null;
  }

  load(A, b, Gfull = null) {
    const { m, n, c } = this;
    this.Gfull = Gfull;
    let cmax = 0;
    for (let j = 0; j < n; j += 1) {
      const colOff = j * m;
      let sum = 0;
      for (let i = 0; i < m; i += 1) sum += A[colOff + i] * b[i];
      c[j] = sum;
      const absSum = Math.abs(sum);
      if (absSum > cmax) cmax = absSum;
    }
    this.cScale = cmax;
    return this;
  }

  setActive(A, indices, count) {
    const { inP, P } = this;
    inP.fill(0);
    for (let t = 0; t < count; t += 1) {
      const j = indices[t];
      P[t] = j;
      inP[j] = 1;
    }
    for (let t = 0; t < count; t += 1) {
      this._fillGramColumn(A, P[t], t, t + 1);
    }
    this.np = count;
    return this;
  }

  refreshGram(A) {
    const { P, np } = this;
    for (let t = 0; t < np; t += 1) {
      this._fillGramColumn(A, P[t], t, t + 1);
    }
    return this;
  }

  _fillGramColumn(A, j, colPos, len) {
    const { m, n, P, GP, Gfull } = this;
    if (Gfull) {
      const gOff = j * n;
      for (let s = 0; s < len; s += 1) {
        const val = Gfull[gOff + P[s]];
        GP[colPos * n + s] = val;
        GP[s * n + colPos] = val;
      }
      return;
    }
    const jOff = j * m;
    for (let s = 0; s < len; s += 1) {
      const sOff = P[s] * m;
      let dot = 0;
      for (let i = 0; i < m; i += 1) dot += A[jOff + i] * A[sOff + i];
      GP[colPos * n + s] = dot;
      GP[s * n + colPos] = dot;
    }
  }

  _addActive(A, j) {
    const pos = this.np;
    this.P[pos] = j;
    this.inP[j] = 1;
    this.np = pos + 1;
    this._fillGramColumn(A, j, pos, pos + 1);
  }

  _removeActive(pos) {
    const { P, inP, GP, n } = this;
    const last = this.np - 1;
    inP[P[pos]] = 0;
    if (pos < last) {
      P[pos] = P[last];
      const posOff = pos * n;
      const lastOff = last * n;
      for (let s = 0; s <= last; s += 1) GP[posOff + s] = GP[lastOff + s];
      for (let s = 0; s <= last; s += 1) GP[s * n + pos] = GP[s * n + last];
      GP[posOff + pos] = GP[lastOff + last];
    }
    this.np = last;
  }

  seminormSq() {
    let s = 0;
    for (let i = 0; i < this.np; i += 1) {
      const v = this.xp[i];
      s += v * v;
    }
    return s;
  }

  invQuadForm() {
    const { L, xp, dinv, y, np, n } = this;
    let sumSq = 0;
    for (let i = 0; i < np; i += 1) {
      let t = xp[i];
      const colOff = i * n;
      for (let k = 0; k < i; k += 1) t -= L[colOff + k] * y[k];
      const yi = t * dinv[i];
      y[i] = yi;
      sumSq += yi * yi;
    }
    return sumSq;
  }

  activeSignature() {
    return activeSetSignature(this.P, this.np);
  }

  copySolutionInto(out) {
    out.fill(0);
    for (let i = 0; i < this.np; i += 1) out[this.P[i]] = this.xp[i];
    return out;
  }

  solve(A, b, mu) {
    const { m, n, P, inP, GP, L, c, xp, r, w, dinv, jfree } = this;
    const muSq = mu * mu;
    const wTol = Math.pow(EPS, 0.75) * this.cScale;
    const epsPiv = 10 * n * EPS;
    const maxIter = 2 * n + 10;
    const maxP = mu > 0 ? n : Math.min(m, n);

    let iters = 0;
    let lvalid = 0;

    while (true) {
      iters += 1;
      if (iters > maxIter) return Number.NaN;
      const p = this.np;

      for (let jcol = lvalid; jcol < p; jcol += 1) {
        const jOff = jcol * n;
        for (let k = 0; k < jcol; k += 1) {
          const kOff = k * n;
          let s2 = GP[jOff + k];
          for (let k2 = 0; k2 < k; k2 += 1) s2 -= L[kOff + k2] * L[jOff + k2];
          L[jOff + k] = s2 * dinv[k];
        }
        let s = GP[jOff + jcol] + muSq;
        for (let k = 0; k < jcol; k += 1) {
          const lkj = L[jOff + k];
          s -= lkj * lkj;
        }
        if (!(s > epsPiv * (GP[jOff + jcol] + muSq))) return Number.NaN;
        const Ljj = Math.sqrt(s);
        L[jOff + jcol] = Ljj;
        dinv[jcol] = 1 / Ljj;
      }
      lvalid = p;

      for (let i = 0; i < p; i += 1) {
        let s = c[P[i]];
        const iOff = i * n;
        for (let k = 0; k < i; k += 1) s -= L[iOff + k] * xp[k];
        xp[i] = s * dinv[i];
      }

      for (let i = p - 1; i >= 0; i -= 1) {
        const xi = xp[i] * dinv[i];
        xp[i] = xi;
        const iOff = i * n;
        for (let k = 0; k < i; k += 1) xp[k] -= L[iOff + k] * xi;
      }

      let imv = -1;
      let xmin = 0;
      for (let i = 0; i < p; i += 1) {
        if (xp[i] <= xmin) {
          xmin = xp[i];
          imv = i;
        }
      }
      if (imv >= 0) {
        this._removeActive(imv);
        if (imv < lvalid) lvalid = imv;
        continue;
      }

      let nfree = 0;
      for (let j = 0; j < n; j += 1) {
        if (!inP[j]) {
          jfree[nfree] = j;
          nfree += 1;
        }
      }
      let wmax = wTol;
      let jmax = -1;
      const Gfull = this.Gfull;
      if (Gfull) {
        for (let t = 0; t < nfree; t += 1) {
          const j = jfree[t];
          const gOff = j * n;
          let dot = c[j];
          for (let s = 0; s < p; s += 1) dot -= Gfull[gOff + P[s]] * xp[s];
          w[j] = dot;
          if (dot > wmax) {
            wmax = dot;
            jmax = j;
          }
        }
      } else {
        for (let i = 0; i < m; i += 1) r[i] = b[i];
        for (let t = 0; t < p; t += 1) {
          const xt = xp[t];
          const colOff = P[t] * m;
          for (let i = 0; i < m; i += 1) r[i] -= xt * A[colOff + i];
        }
        for (let t = 0; t < nfree; t += 1) {
          const j = jfree[t];
          const colOff = j * m;
          let dot = 0;
          for (let i = 0; i < m; i += 1) dot += A[colOff + i] * r[i];
          w[j] = dot;
          if (dot > wmax) {
            wmax = dot;
            jmax = j;
          }
        }
      }

      if (jmax >= 0) {
        if (p >= maxP) return Number.NaN;
        this._addActive(A, jmax);
        if (mu > 0) {
          const wThresh = Math.max(wTol, 0.2 * wmax);
          for (let extra = 0; extra < 3; extra += 1) {
            if (this.np >= maxP) break;
            let wBest = wThresh;
            let jBest = -1;
            for (let j = 0; j < n; j += 1) {
              if (!inP[j] && w[j] > wBest) {
                wBest = w[j];
                jBest = j;
              }
            }
            if (jBest < 0) break;
            this._addActive(A, jBest);
          }
        }
        continue;
      }

      if (Gfull) {
        for (let i = 0; i < m; i += 1) r[i] = b[i];
        for (let t = 0; t < p; t += 1) {
          const xt = xp[t];
          const colOff = P[t] * m;
          for (let i = 0; i < m; i += 1) r[i] -= xt * A[colOff + i];
        }
      }
      let resSq = 0;
      for (let i = 0; i < m; i += 1) resSq += r[i] * r[i];
      return resSq;
    }
  }
}

/**
 * Exact 2-variable NNLS (`a >= 0, b >= 0`, optional `b <= bMax`) minimizing
 * `||a * c0 + b * c1 - y||^2` from precomputed Gram inner products.
 */
export function solveNnls2Gram(g00, g01, g11, d0, d1, yy, bMax = Infinity) {
  let bestA = 0.0;
  let bestB = 0.0;
  let bestRss = yy;

  const det = g00 * g11 - g01 * g01;
  if (det > 1e-18 * g00 * g11) {
    const a = (g11 * d0 - g01 * d1) / det;
    const b = (g00 * d1 - g01 * d0) / det;
    if (a >= 0 && b >= 0 && b <= bMax) {
      const rss = Math.max(0.0, yy - 2.0 * (a * d0 + b * d1) + a * a * g00 + 2.0 * a * b * g01 + b * b * g11);
      if (rss < bestRss) {
        bestRss = rss;
        bestA = a;
        bestB = b;
      }
    }
  }

  if (g11 > 1e-24 && d1 > 0) {
    const b = d1 / g11;
    const bc = b < bMax ? b : bMax;
    const rss = Math.max(0.0, yy - 2.0 * bc * d1 + bc * bc * g11);
    if (rss < bestRss) {
      bestRss = rss;
      bestA = 0.0;
      bestB = bc;
    }
  }

  if (g00 > 1e-24 && d0 > 0) {
    const a = d0 / g00;
    const rss = Math.max(0.0, yy - 2.0 * a * d0 + a * a * g00);
    if (rss < bestRss) {
      bestRss = rss;
      bestA = a;
      bestB = 0.0;
    }
  }

  if (bMax < Infinity && g00 > 1e-24) {
    const a = Math.max(0.0, (d0 - g01 * bMax) / g00);
    const rss = Math.max(0.0, yy - 2.0 * (a * d0 + bMax * d1) + a * a * g00 + 2.0 * a * bMax * g01 + bMax * bMax * g11);
    if (rss < bestRss) {
      bestRss = rss;
      bestA = a;
      bestB = bMax;
    }
  }

  return { a: bestA, b: bestB, rss: bestRss };
}
