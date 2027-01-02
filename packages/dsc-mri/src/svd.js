/**
 * SVD deconvolution kernels for DSC-MRI perfusion quantification:
 * - oSVD: Block-circulant oscillation-index SVD (Wu et al. 2003, MRM 50:164-174;
 *   5:5:95 threshold grid matching FAIR-Unipd/dsc-mri-toolbox DSC_mri_oSVD.m)
 * - cSVD: Block-circulant SVD with fixed truncation threshold (Wu et al. 2003)
 * - sSVD: Standard causal Toeplitz SVD (Ostergaard et al. 1996, MRM 36:715-725)
 *
 * Uses pure-JS one-sided Jacobi SVD (double precision) computed once per volume.
 */

import { jacobiSvd } from '@neurodesk/math-fit/svd';

export const DEFAULT_OSVD_GRID = Object.freeze(
  Array.from({ length: 19 }, (_, idx) => Number(((idx + 1) * 0.05).toFixed(2))),
);

export { jacobiSvd };

/**
 * Build lower-triangular Toeplitz AIF matrix (N x N) with 3-point weighted AIF kernel
 * matching Ostergaard et al. (1996) and FAIR-Unipd/dsc-mri-toolbox DSC_mri_SVD.m.
 */
export function buildToeplitzAifMatrix(aif) {
  const n = aif.length;
  const col = new Float64Array(n);
  col[0] = aif[0];
  for (let k = 1; k < n - 1; k++) {
    col[k] = (aif[k - 1] + 4.0 * aif[k] + aif[k + 1]) / 6.0;
  }
  if (n > 1) {
    col[n - 1] = aif[n - 1];
  }
  const G = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const rowOff = i * n;
    for (let j = 0; j <= i; j++) {
      G[rowOff + j] = col[i - j];
    }
  }
  return G;
}

/**
 * Build zero-padded 2N x 2N block-circulant AIF matrix with 3-point weighted AIF kernel
 * matching Wu et al. (2003) and FAIR-Unipd/dsc-mri-toolbox DSC_mri_cSVD.m / DSC_mri_oSVD.m.
 */
export function buildCirculantAifMatrix(aif) {
  const n = aif.length;
  const n2 = 2 * n;
  const col = new Float64Array(n2);
  col[0] = aif[0];
  for (let k = 1; k < n - 1; k++) {
    col[k] = (aif[k - 1] + 4.0 * aif[k] + aif[k + 1]) / 6.0;
  }
  if (n > 1) {
    col[n - 1] = (aif[n - 2] + 4.0 * aif[n - 1]) / 6.0;
    col[n] = aif[n - 1] / 6.0;
  }
  const G = new Float64Array(n2 * n2);
  for (let i = 0; i < n2; i++) {
    const rowOff = i * n2;
    for (let j = 0; j < n2; j++) {
      let idx = i - j;
      if (idx < 0) idx += n2;
      G[rowOff + j] = col[idx];
    }
  }
  return G;
}

/**
 * Compute Wu et al. (2003) second-difference Oscillation Index on residue vector r:
 *   OI = (1 / (L * rMax)) * sum_{j=2}^{L-1} |r[j] - 2*r[j-1] + r[j-2]|
 * Returns Infinity if rMax <= 0.
 */
export function computeOscillationIndex(r, length, rMax) {
  if (!(rMax > 0.0) || length < 3) return Number.POSITIVE_INFINITY;
  let diffSum = 0.0;
  for (let j = 2; j < length; j++) {
    diffSum += Math.abs(r[j] - 2.0 * r[j - 1] + r[j - 2]);
  }
  return diffSum / (length * rMax);
}

/**
 * Precompute the SVD and reusable linear operators for a single AIF & method.
 */
export function prepareDeconvolution(aif, trSec, options = {}) {
  const method = options.method ?? "oSVD";
  const nt = aif.length;
  if (nt < 4) {
    throw new Error(`AIF must have at least 4 timepoints (got ${nt}).`);
  }
  if (!(trSec > 0) || !Number.isFinite(trSec)) {
    throw new Error(`trSec must be finite and positive (got ${trSec}).`);
  }

  const isCircular = method === "cSVD" || method === "oSVD";
  if (!isCircular && method !== "sSVD") {
    throw new Error(`Unsupported deconvolution method: ${method}`);
  }

  const L = isCircular ? 2 * nt : nt;
  const G = isCircular ? buildCirculantAifMatrix(aif) : buildToeplitzAifMatrix(aif);
  const { U, S, V, sweeps, converged } = jacobiSvd(G, L, L, {
    maxSweeps: options.maxSweeps ?? 60,
    tol: options.tol ?? 1e-14,
  });

  const sMax = S[0];
  if (!(sMax > 0.0) || !Number.isFinite(sMax)) {
    throw new Error("AIF convolution matrix is identically zero; cannot deconvolve.");
  }

  const invTr = 1.0 / trSec;

  // For zero-padded tissue curves, only rows [0..nt-1] of U contribute to y = U^T * C_pad.
  // Store UtTop row-major (L x nt): mode k row is U[k*L .. k*L + nt - 1].
  const UtTop = new Float64Array(L * nt);
  for (let k = 0; k < L; k++) {
    const uCol = k * L;
    const dst = k * nt;
    for (let t = 0; t < nt; t++) {
      UtTop[dst + t] = U[uCol + t];
    }
  }

  if (method === "sSVD" || method === "cSVD") {
    const threshold =
      options.svdThreshold ?? (method === "sSVD" ? 0.2 : 0.15);
    const cutoff = threshold * sMax;
    // Precompute M = (1/TR) * V * diag(w) * UtTop (L x nt, row-major).
    const M = new Float64Array(L * nt);
    let keptModes = 0;
    for (let k = 0; k < L; k++) {
      if (S[k] >= cutoff && S[k] > 0.0) {
        keptModes += 1;
        const scale = invTr / S[k];
        const vCol = k * L;
        const uRow = k * nt;
        for (let i = 0; i < L; i++) {
          const vi = V[vCol + i] * scale;
          const mRow = i * nt;
          for (let t = 0; t < nt; t++) {
            M[mRow + t] += vi * UtTop[uRow + t];
          }
        }
      }
    }
    return {
      method,
      isCircular,
      nt,
      L,
      trSec,
      sMax,
      S,
      sweeps,
      converged,
      threshold,
      keptModes,
      M,
    };
  }

  // oSVD: precompute mode cutoffs for ascending grid (default 5:5:95 matching DSC_mri_oSVD.m).
  const oiThreshold = options.oiThreshold ?? 0.065;
  const grid = options.osvdGrid ?? DEFAULT_OSVD_GRID;
  const activeCounts = new Int32Array(grid.length);
  for (let g = 0; g < grid.length; g++) {
    const cutoff = grid[g] * sMax;
    let count = 0;
    while (count < L && S[count] >= cutoff && S[count] > 0.0) {
      count += 1;
    }
    activeCounts[g] = count;
  }

  // Pre-scale V columns by invTr / S[k] for all modes up to activeCounts[0].
  const maxActive = activeCounts[0];
  const Vscaled = new Float64Array(maxActive * L);
  for (let k = 0; k < maxActive; k++) {
    const scale = invTr / S[k];
    const src = k * L;
    for (let i = 0; i < L; i++) {
      Vscaled[src + i] = V[src + i] * scale;
    }
  }

  return {
    method,
    isCircular,
    nt,
    L,
    trSec,
    sMax,
    S,
    sweeps,
    converged,
    oiThreshold,
    grid,
    activeCounts,
    maxActive,
    UtTop,
    Vscaled,
  };
}

/**
 * Deconvolve a single tissue concentration curve (length nt) using a prepared SVD model.
 * Writes the winning residue vector into `residueOut` (length L) when provided.
 */
export function deconvolveCurve(prepared, curve, residueOut = null, coeffsScratch = null) {
  const { method, isCircular, nt, L, trSec } = prepared;
  const r = residueOut ?? new Float64Array(L);

  if (method === "sSVD" || method === "cSVD") {
    const M = prepared.M;
    let rMax = -Number.POSITIVE_INFINITY;
    let peakIdx = 0;
    for (let i = 0; i < L; i++) {
      const mRow = i * nt;
      let sum = 0.0;
      for (let t = 0; t < nt; t++) {
        sum += M[mRow + t] * curve[t];
      }
      r[i] = sum;
      if (sum > rMax) {
        rMax = sum;
        peakIdx = i;
      }
    }
    const cbfRaw = rMax > 0.0 ? rMax : 0.0;
    const oi = cbfRaw > 0.0 ? computeOscillationIndex(r, L, cbfRaw) : 0.0;
    const signedDelaySec =
      cbfRaw > 0.0
        ? isCircular && peakIdx >= nt
          ? (peakIdx - L) * trSec
          : peakIdx * trSec
        : 0.0;
    return {
      cbfRaw,
      signedDelaySec,
      tmaxSec: signedDelaySec > 0.0 ? signedDelaySec : 0.0,
      oi,
      thresholdUsed: prepared.threshold,
      residuePeakIdx: peakIdx,
    };
  }

  // oSVD: compute y[0..maxActive-1] = UtTop * curve once, start at grid[0],
  // then incrementally drop singular modes as threshold rises.
  const { maxActive, UtTop, Vscaled, grid, activeCounts, oiThreshold } = prepared;
  const y = coeffsScratch ?? new Float64Array(maxActive);
  for (let k = 0; k < maxActive; k++) {
    const uRow = k * nt;
    let dot = 0.0;
    for (let t = 0; t < nt; t++) {
      dot += UtTop[uRow + t] * curve[t];
    }
    y[k] = dot;
  }

  r.fill(0.0);
  for (let k = 0; k < maxActive; k++) {
    const yk = y[k];
    if (yk === 0.0) continue;
    const vCol = k * L;
    for (let i = 0; i < L; i++) {
      r[i] += Vscaled[vCol + i] * yk;
    }
  }

  let curActive = maxActive;
  let chosenThreshold = grid[grid.length - 1];
  let chosenOi = 0.0;
  let rMax = 0.0;
  let peakIdx = 0;

  for (let g = 0; g < grid.length; g++) {
    const nextActive = activeCounts[g];
    if (nextActive < curActive) {
      for (let k = nextActive; k < curActive; k++) {
        const yk = y[k];
        if (yk === 0.0) continue;
        const vCol = k * L;
        for (let i = 0; i < L; i++) {
          r[i] -= Vscaled[vCol + i] * yk;
        }
      }
      curActive = nextActive;
    }

    rMax = -Number.POSITIVE_INFINITY;
    peakIdx = 0;
    for (let i = 0; i < L; i++) {
      if (r[i] > rMax) {
        rMax = r[i];
        peakIdx = i;
      }
    }

    chosenThreshold = grid[g];
    if (!(rMax > 0.0)) {
      chosenOi = 0.0;
      rMax = 0.0;
      break;
    }

    chosenOi = computeOscillationIndex(r, L, rMax);
    if (chosenOi < oiThreshold) {
      break;
    }
  }

  const cbfRaw = rMax > 0.0 ? rMax : 0.0;
  const signedDelaySec =
    cbfRaw > 0.0
      ? peakIdx >= nt
        ? (peakIdx - L) * trSec
        : peakIdx * trSec
      : 0.0;

  return {
    cbfRaw,
    signedDelaySec,
    tmaxSec: signedDelaySec > 0.0 ? signedDelaySec : 0.0,
    oi: chosenOi,
    thresholdUsed: chosenThreshold,
    residuePeakIdx: peakIdx,
  };
}
