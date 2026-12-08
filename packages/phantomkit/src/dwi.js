/**
 * Browser-native Diffusion-Weighted MRI (DWI) processing for PhantomKit:
 * - FSL .bval / .bvec parsing and multi-shell detection
 * - Weighted Log-Linear Least Squares (WLLS, Veraart et al. 2013) diffusion tensor
 *   estimation: Pass 1 weighted by empirical S² followed by iterative S_hat² refinements
 *   (default 2 refinements, producing ADC/MD in mm²/s, FA, AD, RD, and mean b0),
 *   with rank-revealing Householder QR rank check and isotropic mono-exponential WLLS
 *   fallback when gradients are absent or rank-deficient (publishing FA/AD/RD only for
 *   full-rank tensor fits and writing NaN for unfitted voxels)
 * - Exact b0-pair difference SNR matching upstream PhantomKit _compute_diff_snr
 */
import { writeFloat32Nifti, writeUint8Nifti } from './nifti.js';

export const DEFAULT_B0_THRESHOLD = 10;

export function parseBvals(text) {
  const raw = String(text || '').trim();
  if (!raw) {
    return [];
  }
  const tokens = raw.split(/\s+/);
  const values = tokens.map((token) => Number(token));
  if (values.some((v) => !Number.isFinite(v) || v < 0)) {
    throw new Error('Invalid .bval file: expected non-negative numeric b-values.');
  }
  return values;
}

export function parseBvecs(text) {
  const lines = String(text || '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return [];
  }
  const rows = lines.map((line) => line.split(/\s+/).map(Number));
  if (rows.some((row) => row.some((v) => !Number.isFinite(v)))) {
    throw new Error('Invalid .bvec file: expected numeric gradient vector components.');
  }

  let vectors;
  if (rows.length === 3 && rows[0].length === rows[1].length && rows[1].length === rows[2].length) {
    const n = rows[0].length;
    vectors = Array.from({ length: n }, (_, k) => [rows[0][k], rows[1][k], rows[2][k]]);
  } else if (rows.every((row) => row.length === 3)) {
    vectors = rows;
  } else {
    throw new Error('Invalid .bvec file: expected 3 rows of N values or N rows of 3 values.');
  }

  return vectors.map(([x, y, z]) => {
    const norm = Math.hypot(x, y, z);
    return norm > 1e-8 ? [x / norm, y / norm, z / norm] : [0, 0, 0];
  });
}

export function classifyDwiShells(bvals, options = {}) {
  const { b0Threshold = DEFAULT_B0_THRESHOLD, shellTolerance = 75 } = options;
  const b0Indices = [];
  const dwIndices = [];
  const shells = [];

  for (let i = 0; i < bvals.length; i += 1) {
    const b = bvals[i];
    if (b <= b0Threshold) {
      b0Indices.push(i);
      continue;
    }
    dwIndices.push(i);
    let matched = null;
    for (const shell of shells) {
      if (Math.abs(shell.center - b) <= shellTolerance) {
        matched = shell;
        break;
      }
    }
    if (matched) {
      matched.indices.push(i);
      matched.sum += b;
      matched.center = matched.sum / matched.indices.length;
    } else {
      shells.push({ center: b, sum: b, indices: [i] });
    }
  }

  shells.sort((a, b) => a.center - b.center);
  return {
    b0Indices,
    dwIndices,
    shells: shells.map((s) => ({
      bValue: Math.round(s.center / 50) * 50 || Math.round(s.center),
      meanB: s.center,
      indices: s.indices,
    })),
  };
}

/**
 * Exact Jacobi eigendecomposition for a 3x3 real symmetric matrix.
 * Returns eigenvalues sorted descending: [lambda1, lambda2, lambda3].
 */
export function solveSymmetric3x3Eigenvalues(dxx, dyy, dzz, dxy, dxz, dyz) {
  const a = [
    [dxx, dxy, dxz],
    [dxy, dyy, dyz],
    [dxz, dyz, dzz],
  ];

  for (let sweep = 0; sweep < 15; sweep += 1) {
    let p = 0;
    let q = 1;
    let maxOff = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > maxOff) {
      maxOff = Math.abs(a[0][2]);
      p = 0;
      q = 2;
    }
    if (Math.abs(a[1][2]) > maxOff) {
      maxOff = Math.abs(a[1][2]);
      p = 1;
      q = 2;
    }
    if (maxOff < 1e-14) {
      break;
    }

    const app = a[p][p];
    const aqq = a[q][q];
    const apq = a[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    a[p][p] = app - t * apq;
    a[q][q] = aqq + t * apq;
    a[p][q] = 0;
    a[q][p] = 0;

    const r = 3 - p - q;
    const arp = a[r][p];
    const arq = a[r][q];
    a[r][p] = c * arp - s * arq;
    a[p][r] = a[r][p];
    a[r][q] = s * arp + c * arq;
    a[q][r] = a[r][q];
  }

  const eigs = [a[0][0], a[1][1], a[2][2]];
  eigs.sort((u, v) => v - u);
  return eigs;
}

/**
 * Column-pivoted Householder QR weighted least-squares solver with relative rank check.
 * Solves min || sqrt(W) (A x - y) ||_2 directly on the design matrix A (avoiding normal-equation
 * squaring of condition number) and returns null if A is rank-deficient (e.g., coplanar gradients).
 */
export function solveWeightedLeastSquaresQR(designRows, y, weights, relTol = 1e-6) {
  const m = designRows.length;
  const n = designRows[0]?.length || 0;
  if (m < n || n === 0) {
    return null;
  }

  // Copy weighted A (m x n) and weighted b (m)
  const a = new Array(m);
  const b = new Float64Array(m);
  let validCount = 0;
  for (let i = 0; i < m; i += 1) {
    const w = weights[i];
    const sw = w > 0 && Number.isFinite(w) ? Math.sqrt(w) : 0;
    if (sw > 0) validCount += 1;
    const src = designRows[i];
    const row = new Float64Array(n);
    for (let j = 0; j < n; j += 1) {
      row[j] = src[j] * sw;
    }
    a[i] = row;
    b[i] = y[i] * sw;
  }
  if (validCount < n) {
    return null;
  }

  const colPerm = Array.from({ length: n }, (_, j) => j);
  const colNormSq = new Float64Array(n);
  for (let j = 0; j < n; j += 1) {
    let s = 0;
    for (let i = 0; i < m; i += 1) s += a[i][j] * a[i][j];
    colNormSq[j] = s;
  }

  let maxDiag = 0;
  for (let k = 0; k < n; k += 1) {
    // Pivot column with largest remaining norm
    let pivotCol = k;
    let maxNorm = colNormSq[k];
    for (let j = k + 1; j < n; j += 1) {
      if (colNormSq[j] > maxNorm) {
        maxNorm = colNormSq[j];
        pivotCol = j;
      }
    }
    if (pivotCol !== k) {
      for (let i = 0; i < m; i += 1) {
        const tmp = a[i][k];
        a[i][k] = a[i][pivotCol];
        a[i][pivotCol] = tmp;
      }
      const tmpN = colNormSq[k];
      colNormSq[k] = colNormSq[pivotCol];
      colNormSq[pivotCol] = tmpN;
      const tmpP = colPerm[k];
      colPerm[k] = colPerm[pivotCol];
      colPerm[pivotCol] = tmpP;
    }

    let normX = 0;
    for (let i = k; i < m; i += 1) normX += a[i][k] * a[i][k];
    normX = Math.sqrt(normX);
    if (!Number.isFinite(normX) || normX === 0) {
      return null;
    }
    if (k === 0) {
      maxDiag = normX;
    } else if (normX <= maxDiag * relTol) {
      return null;
    }

    const alpha = a[k][k] >= 0 ? -normX : normX;
    const v0 = a[k][k] - alpha;
    let vNormSq = v0 * v0;
    for (let i = k + 1; i < m; i += 1) vNormSq += a[i][k] * a[i][k];
    if (vNormSq === 0) {
      return null;
    }
    const beta = 2 / vNormSq;

    // Apply reflection to columns k..n-1
    a[k][k] = alpha;
    for (let j = k + 1; j < n; j += 1) {
      let dot = v0 * a[k][j];
      for (let i = k + 1; i < m; i += 1) dot += a[i][k] * a[i][j];
      const scale = beta * dot;
      a[k][j] -= scale * v0;
      for (let i = k + 1; i < m; i += 1) a[i][j] -= scale * a[i][k];
    }

    // Apply reflection to rhs b
    let dotB = v0 * b[k];
    for (let i = k + 1; i < m; i += 1) dotB += a[i][k] * b[i];
    const scaleB = beta * dotB;
    b[k] -= scaleB * v0;
    for (let i = k + 1; i < m; i += 1) b[i] -= scaleB * a[i][k];

    // Update column norms for remaining submatrix
    for (let j = k + 1; j < n; j += 1) {
      let s = 0;
      for (let i = k + 1; i < m; i += 1) s += a[i][j] * a[i][j];
      colNormSq[j] = s;
    }
  }

  // Check relative condition on final R diagonal
  for (let k = 0; k < n; k += 1) {
    if (!Number.isFinite(a[k][k]) || Math.abs(a[k][k]) <= maxDiag * relTol) {
      return null;
    }
  }

  // Back-substitution on upper-triangular R
  const xPerm = new Float64Array(n);
  for (let k = n - 1; k >= 0; k -= 1) {
    let sum = b[k];
    for (let j = k + 1; j < n; j += 1) sum -= a[k][j] * xPerm[j];
    xPerm[k] = sum / a[k][k];
    if (!Number.isFinite(xPerm[k])) {
      return null;
    }
  }

  const x = new Array(n);
  for (let k = 0; k < n; k += 1) {
    x[colPerm[k]] = xPerm[k];
  }
  return x;
}

function canFitFullTensor(selectedIndices, bvals, bvecs, b0Threshold) {
  if (!Array.isArray(bvecs) || bvecs.length !== bvals.length) {
    return false;
  }
  const rows = [];
  let dwCount = 0;
  for (const idx of selectedIndices) {
    const b = bvals[idx];
    const [gx, gy, gz] = bvecs[idx];
    if (b > b0Threshold && Math.hypot(gx, gy, gz) > 1e-6) {
      dwCount += 1;
    }
    const bs = b * 1e-3;
    rows.push([1, -bs * gx * gx, -bs * gy * gy, -bs * gz * gz, -2 * bs * gx * gy, -2 * bs * gx * gz, -2 * bs * gy * gz]);
  }
  if (dwCount < 6) {
    return false;
  }
  const ones = new Array(rows.length).fill(1);
  return solveWeightedLeastSquaresQR(rows, ones, ones, 1e-5) !== null;
}

/**
 * Fit voxel-wise diffusion tensor (or isotropic mono-exponential WLLS ADC fallback)
 * from a decoded 4D NIfTI DWI volume and FSL bvals/bvecs.
 *
 * Uses empirical S² WLLS pass 1 followed by iterative S_hat² reweightings (Veraart et al. 2013).
 * Outputs ADC/MD (and AD/RD/FA for full-rank tensor fits) in mm²/s, writing NaN for unfitted voxels.
 */
export function fitDiffusionTensorVolume(decoded4d, bvals, bvecs = null, options = {}) {
  const {
    b0Threshold = DEFAULT_B0_THRESHOLD,
    shellFilter = 'all',
    iterations = 2,
    maskData = null,
    onProgress = null,
  } = options;
  const [nx, ny, nz, ntRaw] = decoded4d.dims;
  const nVols = Math.max(1, ntRaw || 1);
  const nvox = nx * ny * nz;

  if (!Array.isArray(bvals) || bvals.length !== nVols) {
    throw new Error(`bval count (${bvals?.length || 0}) does not match 4D DWI volume count (${nVols}).`);
  }

  const shellInfo = classifyDwiShells(bvals, { b0Threshold });
  if (shellInfo.b0Indices.length === 0) {
    throw new Error(`DWI series has no b0 volumes (b <= ${b0Threshold} s/mm²).`);
  }
  if (shellInfo.dwIndices.length === 0) {
    throw new Error(`DWI series has no diffusion-weighted volumes (b > ${b0Threshold} s/mm²).`);
  }

  let selectedIndices;
  let activeShellLabel = 'all';
  if (shellFilter !== 'all') {
    const target = Number(shellFilter);
    if (!Number.isFinite(target) || target <= b0Threshold) {
      throw new Error(`Invalid DWI b-value shell "${shellFilter}".`);
    }
    // Prefer exact rounded bValue match; otherwise pick the single closest shell within tolerance.
    let matchedShell = shellInfo.shells.find((s) => s.bValue === target);
    if (!matchedShell) {
      let bestDist = Infinity;
      for (const s of shellInfo.shells) {
        const dist = Math.abs(s.meanB - target);
        if (dist <= 75 && dist < bestDist) {
          bestDist = dist;
          matchedShell = s;
        }
      }
    }
    if (!matchedShell) {
      throw new Error(`Requested b-value shell ${target} s/mm² was not found in this DWI series (available: ${shellInfo.shells.map((s) => s.bValue).join(', ')}).`);
    }
    selectedIndices = [...shellInfo.b0Indices, ...matchedShell.indices].sort((a, b) => a - b);
    activeShellLabel = `b${matchedShell.bValue}`;
  } else {
    selectedIndices = Array.from({ length: nVols }, (_, i) => i);
  }

  const hasBvecs = Array.isArray(bvecs) && bvecs.length === bvals.length;
  const useTensor = canFitFullTensor(selectedIndices, bvals, bvecs, b0Threshold);
  const fallbackReason = !useTensor
    ? hasBvecs
      ? 'Gradient table is rank-deficient (e.g. fewer than 6 non-collinear or coplanar directions); used isotropic mono-exponential WLLS.'
      : 'No .bvec gradient table provided; used isotropic mono-exponential WLLS.'
    : null;
  const m = selectedIndices.length;

  const designRows = selectedIndices.map((idx) => {
    const bs = bvals[idx] * 1e-3;
    if (useTensor) {
      const [gx, gy, gz] = bvecs[idx];
      return [
        1,
        -bs * gx * gx,
        -bs * gy * gy,
        -bs * gz * gz,
        -2 * bs * gx * gy,
        -2 * bs * gx * gz,
        -2 * bs * gy * gz,
      ];
    }
    return [1, -bs];
  });

  // Initialize parametric maps to NaN so unfitted voxels never bias vial means toward zero.
  const adcData = new Float32Array(nvox).fill(NaN);
  const faData = useTensor ? new Float32Array(nvox).fill(NaN) : null;
  const adData = useTensor ? new Float32Array(nvox).fill(NaN) : null;
  const rdData = useTensor ? new Float32Array(nvox).fill(NaN) : null;
  const b0MeanData = new Float32Array(nvox);

  const nB0 = shellInfo.b0Indices.length;
  let fittedVoxels = 0;
  const progressStep = Math.max(1, Math.floor(nvox / 10));

  for (let v = 0; v < nvox; v += 1) {
    if (onProgress && v > 0 && v % progressStep === 0) {
      onProgress(v / nvox);
    }

    let b0Sum = 0;
    let b0Count = 0;
    for (let k = 0; k < nB0; k += 1) {
      const val = decoded4d.data[shellInfo.b0Indices[k] * nvox + v];
      if (Number.isFinite(val)) {
        b0Sum += val;
        b0Count += 1;
      }
    }
    const b0Mean = b0Count > 0 ? b0Sum / b0Count : 0;
    b0MeanData[v] = b0Mean;
    if (!(b0Mean > 0)) {
      continue;
    }
    if (maskData && !maskData[v]) {
      continue;
    }

    const activeRows = [];
    const activeLog = [];
    const empiricalW = [];
    let hasPositiveDw = false;
    let hasPositiveB0 = false;

    for (let k = 0; k < m; k += 1) {
      const volIdx = selectedIndices[k];
      const val = decoded4d.data[volIdx * nvox + v];
      if (Number.isFinite(val) && val > 0) {
        activeRows.push(designRows[k]);
        activeLog.push(Math.log(val));
        empiricalW.push(val * val);
        if (bvals[volIdx] <= b0Threshold) {
          hasPositiveB0 = true;
        } else {
          hasPositiveDw = true;
        }
      }
    }

    if (!hasPositiveB0 || !hasPositiveDw) {
      continue;
    }

    const minObs = useTensor ? 7 : 2;
    if (activeRows.length < minObs) {
      continue;
    }

    // Pass 1: empirical signal-squared WLLS (Veraart et al. 2013 / MRtrix3 dwi2tensor).
    let theta = solveWeightedLeastSquaresQR(activeRows, activeLog, empiricalW, 1e-5);
    if (!theta) {
      continue;
    }

    // Iterative reweighting with predicted S_hat^2 (default 2 refinement passes).
    const refinements = Math.max(0, Number(iterations) || 0);
    for (let iter = 0; iter < refinements; iter += 1) {
      const wIter = new Array(activeRows.length);
      for (let k = 0; k < activeRows.length; k += 1) {
        const row = activeRows[k];
        let predLog = 0;
        for (let j = 0; j < row.length; j += 1) {
          predLog += row[j] * theta[j];
        }
        const sHat = Math.exp(Math.max(-30, Math.min(30, predLog)));
        wIter[k] = sHat * sHat;
      }
      const nextTheta = solveWeightedLeastSquaresQR(activeRows, activeLog, wIter, 1e-5);
      if (!nextTheta) {
        break;
      }
      theta = nextTheta;
    }

    if (useTensor) {
      const dxx = theta[1] * 1e-3;
      const dyy = theta[2] * 1e-3;
      const dzz = theta[3] * 1e-3;
      const dxy = theta[4] * 1e-3;
      const dxz = theta[5] * 1e-3;
      const dyz = theta[6] * 1e-3;
      const [l1, l2, l3] = solveSymmetric3x3Eigenvalues(dxx, dyy, dzz, dxy, dxz, dyz);
      const md = (l1 + l2 + l3) / 3;
      const c1 = Math.max(0, l1);
      const c2 = Math.max(0, l2);
      const c3 = Math.max(0, l3);
      const cMean = (c1 + c2 + c3) / 3;
      const denom = c1 * c1 + c2 * c2 + c3 * c3;
      const fa =
        denom > 1e-24
          ? Math.min(1, Math.max(0, Math.sqrt((1.5 * ((c1 - cMean) ** 2 + (c2 - cMean) ** 2 + (c3 - cMean) ** 2)) / denom)))
          : 0;

      if (Number.isFinite(md) && Number.isFinite(fa)) {
        adcData[v] = md;
        faData[v] = fa;
        adData[v] = l1;
        rdData[v] = (l2 + l3) / 2;
        fittedVoxels += 1;
      }
    } else {
      const adc = theta[1] * 1e-3;
      if (Number.isFinite(adc)) {
        adcData[v] = adc;
        fittedVoxels += 1;
      }
    }
  }

  if (fittedVoxels === 0) {
    throw new Error('Diffusion fitting produced zero valid voxels. Check DWI signal values, bvals, and bvecs.');
  }

  const header3d = {
    dims: [nx, ny, nz, 1],
    pixdim: [decoded4d.pixdim[0] || 1, decoded4d.pixdim[1] || 1, decoded4d.pixdim[2] || 1, decoded4d.pixdim[3] || 1, 1],
    sformCode: decoded4d.sformCode || 1,
    affine: decoded4d.affine,
  };

  // Replace NaN with 0 only in exported NIfTI viewer arrays while keeping NaN in in-memory stats arrays.
  const sanitizeForNifti = (arr) => {
    if (!arr) return null;
    const out = new Float32Array(arr.length);
    for (let i = 0; i < arr.length; i += 1) out[i] = Number.isFinite(arr[i]) ? arr[i] : 0;
    return out;
  };

  return {
    method: useTensor ? 'dti-wlls' : 'mono-exponential-wlls',
    hasTensorMetrics: useTensor,
    fallbackReason,
    b0Threshold,
    shell: activeShellLabel,
    shells: shellInfo.shells.map((s) => s.bValue),
    nB0,
    nDw: selectedIndices.length - nB0,
    fittedVoxels,
    header3d,
    adcData,
    faData,
    adData,
    rdData,
    b0MeanData,
    adcNifti: writeFloat32Nifti(header3d, sanitizeForNifti(adcData)),
    faNifti: faData ? writeFloat32Nifti(header3d, sanitizeForNifti(faData)) : null,
    adNifti: adData ? writeFloat32Nifti(header3d, sanitizeForNifti(adData)) : null,
    rdNifti: rdData ? writeFloat32Nifti(header3d, sanitizeForNifti(rdData)) : null,
    b0MeanNifti: writeFloat32Nifti(header3d, b0MeanData),
  };
}

/**
 * Difference-based SNR across every pair of b0 volumes (i < j),
 * matching upstream phantom_processor.py:_compute_diff_snr:
 *   S = (mean(vol_i) + mean(vol_j)) / 2
 *   noise = population std(vol_i - vol_j)
 *   SNR = S * sqrt(2) / noise
 */
export function computeB0DiffSnr(decoded4d, labelData, vialNames, bvals, options = {}) {
  const { b0Threshold = DEFAULT_B0_THRESHOLD } = options;
  const [nx, ny, nz, ntRaw] = decoded4d.dims;
  const nVols = Math.max(1, ntRaw || 1);
  const nvox = nx * ny * nz;

  if (labelData.length !== nvox) {
    throw new Error(`Label volume length (${labelData.length}) does not match DWI voxels (${nvox}).`);
  }
  if (!Array.isArray(bvals) || bvals.length !== nVols) {
    return null;
  }

  const b0Indices = [];
  for (let i = 0; i < bvals.length; i += 1) {
    if (bvals[i] <= b0Threshold) {
      b0Indices.push(i);
    }
  }
  if (b0Indices.length < 2) {
    return null;
  }

  const vialVoxelIndices = Array.from({ length: vialNames.length }, () => []);
  for (let i = 0; i < nvox; i += 1) {
    const label = labelData[i];
    if (label >= 1 && label <= vialNames.length) {
      vialVoxelIndices[label - 1].push(i);
    }
  }

  const pairs = {};
  for (let a = 0; a < b0Indices.length; a += 1) {
    for (let b = a + 1; b < b0Indices.length; b += 1) {
      const offA = b0Indices[a] * nvox;
      const offB = b0Indices[b] * nvox;
      const snrVals = vialNames.map((_, vIdx) => {
        const indices = vialVoxelIndices[vIdx];
        const count = indices.length;
        if (count < 2) {
          return null;
        }
        let sumA = 0;
        let sumB = 0;
        let sumDiff = 0;
        const diffs = new Float64Array(count);
        for (let k = 0; k < count; k += 1) {
          const idx = indices[k];
          const va = decoded4d.data[offA + idx];
          const vb = decoded4d.data[offB + idx];
          sumA += va;
          sumB += vb;
          const d = va - vb;
          diffs[k] = d;
          sumDiff += d;
        }
        const meanDiff = sumDiff / count;
        let sqDiff = 0;
        for (let k = 0; k < count; k += 1) {
          const centered = diffs[k] - meanDiff;
          sqDiff += centered * centered;
        }
        const noiseStd = Math.sqrt(sqDiff / count);
        if (!(noiseStd > 0) || !Number.isFinite(noiseStd)) {
          return null;
        }
        const signal = (sumA / count + sumB / count) / 2;
        const snr = (signal * Math.SQRT2) / noiseStd;
        return Number.isFinite(snr) ? Math.round(snr * 10000) / 10000 : null;
      });
      pairs[`${a}_${b}`] = snrVals;
    }
  }

  return {
    vials: [...vialNames],
    n_b0: b0Indices.length,
    b0Indices,
    pairs,
  };
}

/**
 * Validate FSL bval/bvec gradient tables for DWI quality assurance (gradcheck).
 * Reports b0/DW counts, shell structure, full-rank DTI solvability, zero-norm DW vectors,
 * and unique vs. antipodal direction coverage.
 */
export function checkDwiGradients(bvals, bvecs = null, options = {}) {
  const { b0Threshold = DEFAULT_B0_THRESHOLD } = options;
  const warnings = [];
  if (!Array.isArray(bvals) || bvals.length < 2) {
    return {
      ok: false,
      nVols: Array.isArray(bvals) ? bvals.length : 0,
      nB0: 0,
      nDw: 0,
      shells: [],
      hasBvecs: false,
      tensorRankOk: false,
      uniqueDirections: 0,
      zeroNormDwIndices: [],
      warnings: ['DWI gradient check requires at least 2 b-values.'],
    };
  }

  const shellInfo = classifyDwiShells(bvals, { b0Threshold });
  if (shellInfo.b0Indices.length === 0) {
    warnings.push(`No b0 volumes found (b <= ${b0Threshold} s/mm²).`);
  }
  if (shellInfo.dwIndices.length === 0) {
    warnings.push(`No diffusion-weighted volumes found (b > ${b0Threshold} s/mm²).`);
  }

  const hasBvecs = Array.isArray(bvecs) && bvecs.length === bvals.length;
  const zeroNormDwIndices = [];
  const uniqueDirs = [];

  if (!hasBvecs) {
    warnings.push('No matching .bvec file supplied; only isotropic mono-exponential ADC can be fitted.');
  } else {
    for (const idx of shellInfo.dwIndices) {
      const [gx, gy, gz] = bvecs[idx];
      const norm = Math.hypot(gx, gy, gz);
      if (!(norm > 1e-6)) {
        zeroNormDwIndices.push(idx);
        continue;
      }
      const ux = gx / norm;
      const uy = gy / norm;
      const uz = gz / norm;
      const isDup = uniqueDirs.some(([vx, vy, vz]) => Math.abs(ux * vx + uy * vy + uz * vz) > 0.999);
      if (!isDup) {
        uniqueDirs.push([ux, uy, uz]);
      }
    }
    if (zeroNormDwIndices.length > 0) {
      warnings.push(`${zeroNormDwIndices.length} diffusion-weighted volume(s) have zero-norm gradient vectors (indices: ${zeroNormDwIndices.join(', ')}).`);
    }
  }

  const allIndices = Array.from({ length: bvals.length }, (_, i) => i);
  const tensorRankOk = hasBvecs ? canFitFullTensor(allIndices, bvals, bvecs, b0Threshold) : false;
  if (hasBvecs && !tensorRankOk) {
    warnings.push(`Gradient directions are rank-deficient for 6-component DTI (${uniqueDirs.length} unique non-collinear directions).`);
  }

  return {
    ok: warnings.length === 0,
    nVols: bvals.length,
    nB0: shellInfo.b0Indices.length,
    nDw: shellInfo.dwIndices.length,
    shells: shellInfo.shells.map((s) => s.bValue),
    hasBvecs,
    tensorRankOk,
    uniqueDirections: uniqueDirs.length,
    zeroNormDwIndices,
    warnings,
  };
}

/**
 * Compute mean b0 volume and a binary foreground mask (thresholded fraction of max b0)
 * for browser-native ANTs N4 bias-field correction (`dwibiascorrect ants`).
 */
export function buildDwiForegroundMask(decoded4d, bvals, options = {}) {
  const { b0Threshold = DEFAULT_B0_THRESHOLD, thresholdFraction = 0.1 } = options;
  const [nx, ny, nz, ntRaw] = decoded4d.dims;
  const nVols = Math.max(1, ntRaw || 1);
  const nvox = nx * ny * nz;
  const shellInfo = classifyDwiShells(bvals, { b0Threshold });
  const b0Indices = shellInfo.b0Indices.length ? shellInfo.b0Indices : [0];

  const b0MeanData = new Float32Array(nvox);
  let maxVal = 0;
  for (let v = 0; v < nvox; v += 1) {
    let sum = 0;
    let count = 0;
    for (let k = 0; k < b0Indices.length; k += 1) {
      const idx = b0Indices[k];
      if (idx >= nVols) continue;
      const val = decoded4d.data[idx * nvox + v];
      if (Number.isFinite(val)) {
        sum += val;
        count += 1;
      }
    }
    const mean = count > 0 ? sum / count : 0;
    b0MeanData[v] = mean > 0 ? mean : 0;
    if (b0MeanData[v] > maxVal) {
      maxVal = b0MeanData[v];
    }
  }

  const cutoff = maxVal * thresholdFraction;
  const maskData = new Uint8Array(nvox);
  let maskVoxels = 0;
  for (let v = 0; v < nvox; v += 1) {
    if (b0MeanData[v] > cutoff) {
      maskData[v] = 1;
      maskVoxels += 1;
    }
  }
  const header3d = { ...decoded4d, dims: [nx, ny, nz, 1] };
  return {
    header3d,
    b0MeanData,
    b0MeanNifti: writeFloat32Nifti(header3d, b0MeanData),
    maskData,
    maskNifti: writeUint8Nifti(header3d, maskData, 1),
    maskVoxels,
    maxVal,
  };
}
