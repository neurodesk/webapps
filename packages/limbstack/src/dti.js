import { mat4Det3, mat4Invert, mat4Multiply, polarRotation3x3 } from "./geometry.js";

export const B0_THRESHOLD = 50;

export function parseBval(text) {
  const vals = String(text).trim().split(/\s+/).filter(Boolean).map(Number);
  if (!vals.length || vals.some((v) => !Number.isFinite(v))) {
    throw new Error("Invalid .bval file.");
  }
  return vals;
}

export function parseBvec(text, expectedFrames = null) {
  const lines = String(text)
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).filter(Boolean).map(Number))
    .filter((row) => row.length > 0);

  let bvecs;
  if (lines.length === 3 && lines.every((r) => r.length === lines[0].length)) {
    bvecs = lines;
  } else if (lines.length >= 1 && lines.every((r) => r.length === 3)) {
    bvecs = [
      lines.map((r) => r[0]),
      lines.map((r) => r[1]),
      lines.map((r) => r[2]),
    ];
  } else {
    throw new Error("Invalid .bvec file: expected 3xN or Nx3 numeric table.");
  }

  if (expectedFrames !== null && bvecs[0].length !== expectedFrames) {
    throw new Error(`bvec has ${bvecs[0].length} directions, expected ${expectedFrames}.`);
  }
  if (bvecs.flat().some((v) => !Number.isFinite(v))) {
    throw new Error("bvec contains non-finite values.");
  }
  return bvecs;
}

export function formatBval(bvals) {
  return `${bvals.map((b) => Number(b.toFixed(4))).join(" ")}\n`;
}

export function formatBvec(bvecs) {
  return `${bvecs.map((row) => row.map((v) => Number(v.toFixed(6))).join(" ")).join("\n")}\n`;
}

export function findB0Indices(bvals, threshold = B0_THRESHOLD) {
  const indices = [];
  for (let i = 0; i < bvals.length; i++) {
    if (bvals[i] <= threshold) indices.push(i);
  }
  return indices;
}

/**
 * Compute mean b0 3D volume from a 4D DWI volume.
 */
export function computeMeanB0(dwiVol, bvals, threshold = B0_THRESHOLD) {
  const [nx, ny, nz] = dwiVol.dims;
  const nt = dwiVol.dims[3] ?? 1;
  const volSize = nx * ny * nz;
  const b0Idx = findB0Indices(bvals, threshold);
  const indices = b0Idx.length > 0 ? b0Idx : [0];
  const out = new Float32Array(volSize);

  for (const t of indices) {
    if (t >= nt) continue;
    const off = t * volSize;
    for (let i = 0; i < volSize; i++) out[i] += dwiVol.data[off + i];
  }
  const inv = 1 / indices.length;
  for (let i = 0; i < volSize; i++) out[i] *= inv;

  return {
    dims: [nx, ny, nz],
    affine: new Float64Array(dwiVol.affine),
    data: out,
  };
}

/**
 * Extract the exact orthogonal 3x3 basis mapping FSL voxel-frame bvecs to RAS world vectors:
 *   FSL bvecs are in voxel coordinates with x negated when det(affine) > 0 (neurological).
 * Uses polar decomposition on the affine's linear part so B^T B = I even under shear.
 */
export function fslBvecBasisToRas(affine) {
  const det = mat4Det3(affine);
  if (Math.abs(det) < 1e-12) {
    throw new Error("Singular affine matrix cannot define an FSL bvec basis.");
  }
  const flipX = det > 0 ? -1 : 1;
  // M_fsl = A * diag(flipX, 1, 1) always has det < 0.
  // Multiply column 0 by -1 to get det > 0 for polarRotation3x3, then restore the sign on col 0.
  const s0 = -flipX;
  const mPos = new Float64Array([
    affine[0] * s0, affine[1], affine[2],
    affine[4] * s0, affine[5], affine[6],
    affine[8] * s0, affine[9], affine[10],
  ]);
  const qPos = polarRotation3x3(mPos);
  return new Float64Array([
    -qPos[0], qPos[1], qPos[2],
    -qPos[3], qPos[4], qPos[5],
    -qPos[6], qPos[7], qPos[8],
  ]);
}

function mat3Mul(a, b) {
  const out = new Float64Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return out;
}

function mat3Transpose(a) {
  return new Float64Array([
    a[0], a[3], a[6],
    a[1], a[4], a[7],
    a[2], a[5], a[8],
  ]);
}

function applyMat3ToBvecs(mat3, bvecs, bvals) {
  const n = bvecs[0].length;
  const out = [new Array(n), new Array(n), new Array(n)];
  for (let i = 0; i < n; i++) {
    if (bvals[i] <= B0_THRESHOLD) {
      out[0][i] = 0;
      out[1][i] = 0;
      out[2][i] = 0;
      continue;
    }
    const gx = bvecs[0][i];
    const gy = bvecs[1][i];
    const gz = bvecs[2][i];
    const rx = mat3[0] * gx + mat3[1] * gy + mat3[2] * gz;
    const ry = mat3[3] * gx + mat3[4] * gy + mat3[5] * gz;
    const rz = mat3[6] * gx + mat3[7] * gy + mat3[8] * gz;
    const len = Math.hypot(rx, ry, rz);
    if (len > 1e-8) {
      out[0][i] = rx / len;
      out[1][i] = ry / len;
      out[2][i] = rz / len;
    } else {
      out[0][i] = 0;
      out[1][i] = 0;
      out[2][i] = 0;
    }
  }
  return out;
}

/** Convert FSL voxel-frame bvecs into physical RAS unit directions. */
export function bvecsFslToRas(bvecs, bvals, affine) {
  return applyMat3ToBvecs(fslBvecBasisToRas(affine), bvecs, bvals);
}

/** Convert physical RAS unit directions into FSL voxel-frame bvecs for `affine`. */
export function bvecsRasToFsl(rasBvecs, bvals, affine) {
  return applyMat3ToBvecs(mat3Transpose(fslBvecBasisToRas(affine)), rasBvecs, bvals);
}

/** Re-express FSL bvecs from `srcAffine` into `dstAffine` without physical rotation (e.g., Z-flip or stack resampling). */
export function reexpressBvecs(bvecs, bvals, srcAffine, dstAffine) {
  const m = mat3Mul(mat3Transpose(fslBvecBasisToRas(dstAffine)), fslBvecBasisToRas(srcAffine));
  return applyMat3ToBvecs(m, bvecs, bvals);
}

/**
 * Rotate FSL-convention bvecs by the proper rotation component (polar decomposition)
 * of a forward RAS affine transform `forwardRas` (moving -> reference), converting cleanly
 * between srcAffine's FSL voxel frame, RAS world space, and dstAffine's FSL voxel frame.
 */
export function rotateBvecs(bvecs, bvals, forwardRas, srcAffine, dstAffine = srcAffine) {
  const lin = new Float64Array([
    forwardRas[0], forwardRas[1], forwardRas[2],
    forwardRas[4], forwardRas[5], forwardRas[6],
    forwardRas[8], forwardRas[9], forwardRas[10],
  ]);
  const rRas = polarRotation3x3(lin);
  const bSrc = fslBvecBasisToRas(srcAffine);
  const bDstInv = mat3Transpose(fslBvecBasisToRas(dstAffine));
  const rotFsl = mat3Mul(bDstInv, mat3Mul(rRas, bSrc));
  return applyMat3ToBvecs(rotFsl, bvecs, bvals);
}

/**
 * Exact 3x3 symmetric eigendecomposition via Jacobi rotations.
 * Returns eigenvalues sorted descending [l1, l2, l3] and corresponding unit eigenvectors [v1, v2, v3].
 */
export function eigenSym3x3(dxx, dxy, dxz, dyy, dyz, dzz) {
  const a = [
    [dxx, dxy, dxz],
    [dxy, dyy, dyz],
    [dxz, dyz, dzz],
  ];
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  for (let iter = 0; iter < 25; iter++) {
    // Find largest off-diagonal element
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
    if (maxOff < 1e-13) break;

    const app = a[p][p];
    const aqq = a[q][q];
    const apq = a[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0
      ? 1 / (tau + Math.sqrt(1 + tau * tau))
      : -1 / (-tau + Math.sqrt(1 + tau * tau));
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

    for (let k = 0; k < 3; k++) {
      const vkp = v[k][p];
      const vkq = v[k][q];
      v[k][p] = c * vkp - s * vkq;
      v[k][q] = s * vkp + c * vkq;
    }
  }

  const pairs = [
    { val: a[0][0], vec: [v[0][0], v[1][0], v[2][0]] },
    { val: a[1][1], vec: [v[0][1], v[1][1], v[2][1]] },
    { val: a[2][2], vec: [v[0][2], v[1][2], v[2][2]] },
  ];
  pairs.sort((x, y) => y.val - x.val);
  return {
    values: [pairs[0].val, pairs[1].val, pairs[2].val],
    vectors: [pairs[0].vec, pairs[1].vec, pairs[2].vec],
  };
}

/**
 * Solve 7x7 symmetric positive-definite linear system A * x = b via Cholesky with
 * tiny ridge regularization fallback for rank-deficient edge voxels.
 */
function solve7x7(ata, atb) {
  const n = 7;
  const L = new Float64Array(n * n);
  let ridge = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    let ok = true;
    L.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j <= i; j++) {
        let sum = ata[i * n + j] + (i === j ? ridge : 0);
        for (let k = 0; k < j; k++) sum -= L[i * n + k] * L[j * n + k];
        if (i === j) {
          if (!(sum > 1e-18)) {
            ok = false;
            break;
          }
          L[i * n + j] = Math.sqrt(sum);
        } else {
          L[i * n + j] = sum / L[j * n + j];
        }
      }
      if (!ok) break;
    }
    if (ok) {
      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let sum = atb[i];
        for (let k = 0; k < i; k++) sum -= L[i * n + k] * y[k];
        y[i] = sum / L[i * n + i];
      }
      const x = new Float64Array(n);
      for (let i = n - 1; i >= 0; i--) {
        let sum = y[i];
        for (let k = i + 1; k < n; k++) sum -= L[k * n + i] * x[k];
        x[i] = sum / L[i * n + i];
      }
      return x;
    }
    ridge = ridge === 0 ? 1e-10 : ridge * 100;
  }
  return null;
}

/**
 * Build the 7xN design matrix rows for log-linear DTI fitting:
 *   ln(S_k) = ln(S0) - b_k * (gx^2 Dxx + 2 gx gy Dxy + 2 gx gz Dxz + gy^2 Dyy + 2 gy gz Dyz + gz^2 Dzz)
 * Parameter vector x = [ln(S0), Dxx, Dxy, Dxz, Dyy, Dyz, Dzz].
 * Note: b-values are scaled by 1e-3 internally (s/mm^2 -> ms/um^2) for numerical conditioning,
 * and tensor components are returned in physical mm^2/s (matching FSL dtifit!).
 */
export function buildDtiDesignMatrix(bvals, bvecs) {
  const m = bvals.length;
  const X = new Float64Array(m * 7);
  for (let k = 0; k < m; k++) {
    const bs = bvals[k] * 1e-3;
    const gx = bvecs[0][k];
    const gy = bvecs[1][k];
    const gz = bvecs[2][k];
    const row = k * 7;
    X[row + 0] = 1;
    X[row + 1] = -bs * gx * gx;
    X[row + 2] = -2 * bs * gx * gy;
    X[row + 3] = -2 * bs * gx * gz;
    X[row + 4] = -bs * gy * gy;
    X[row + 5] = -2 * bs * gy * gz;
    X[row + 6] = -bs * gz * gz;
  }
  return X;
}

/**
 * Precompute the 7xN OLS pseudoinverse P = (X^T X)^{-1} X^T (used for ultra-fast
 * subvoxel local tensor fitting inside Tensor_Det tractography).
 */
export function precomputeDtiOlsPseudoinverse(bvals, bvecs) {
  const m = bvals.length;
  const X = buildDtiDesignMatrix(bvals, bvecs);
  const ata = new Float64Array(49);
  for (let k = 0; k < m; k++) {
    const row = k * 7;
    for (let i = 0; i < 7; i++) {
      const xi = X[row + i];
      for (let j = 0; j < 7; j++) {
        ata[i * 7 + j] += xi * X[row + j];
      }
    }
  }
  const pinv = new Float64Array(7 * m);
  for (let k = 0; k < m; k++) {
    const rhs = new Float64Array(7);
    for (let i = 0; i < 7; i++) rhs[i] = X[k * 7 + i];
    const col = solve7x7(ata, rhs);
    if (!col) throw new Error("DTI gradient table is rank-deficient (fewer than 6 independent directions).");
    for (let i = 0; i < 7; i++) pinv[i * m + k] = col[i];
  }
  return pinv;
}

/**
 * Fit the diffusion tensor voxel-by-voxel using OLS + 1-pass WLS (matching FSL dtifit --wls).
 *
 * Returns NIfTI-ready volumes:
 *   tensor (4D, 6 frames: [Dxx, Dxy, Dxz, Dyy, Dyz, Dzz] in mm^2/s)
 *   fa, md, ad, rd, s0, residual (3D Float32)
 *   v1 (4D, 3 frames in FSL voxel coordinates matching bvecs)
 *   validMask (Uint8Array)
 */
export function fitDiffusionTensor(dwiVol, bvals, bvecs, maskVol = null, { weighted = true } = {}) {
  const [nx, ny, nz] = dwiVol.dims;
  const nt = dwiVol.dims[3] ?? 1;
  if (bvals.length !== nt || bvecs[0].length !== nt) {
    throw new Error(`Gradient table length (${bvals.length}) does not match DWI frames (${nt}).`);
  }
  const b0Idx = findB0Indices(bvals);
  if (b0Idx.length === 0) throw new Error("DTI fit requires at least one b=0 volume.");
  if (nt - b0Idx.length < 6) throw new Error("DTI fit requires at least 6 diffusion-weighted directions.");

  const volSize = nx * ny * nz;
  const X = buildDtiDesignMatrix(bvals, bvecs);
  const pinvOls = precomputeDtiOlsPseudoinverse(bvals, bvecs);

  const tensorData = new Float32Array(volSize * 6);
  const faData = new Float32Array(volSize);
  const mdData = new Float32Array(volSize);
  const adData = new Float32Array(volSize);
  const rdData = new Float32Array(volSize);
  const s0Data = new Float32Array(volSize);
  const v1Data = new Float32Array(volSize * 3);
  const residualData = new Float32Array(volSize);
  const validMask = new Uint8Array(volSize);

  const dwi = dwiVol.data;
  const mask = maskVol?.data ?? null;

  const sig = new Float64Array(nt);
  const logSig = new Float64Array(nt);
  const xOls = new Float64Array(7);
  const ata = new Float64Array(49);
  const atb = new Float64Array(7);

  for (let idx = 0; idx < volSize; idx++) {
    if (mask && mask[idx] <= 0.5) continue;

    let b0Sum = 0;
    let maxSig = 0;
    for (let k = 0; k < nt; k++) {
      const s = dwi[k * volSize + idx];
      sig[k] = Number.isFinite(s) && s > 0 ? s : 0;
      if (sig[k] > maxSig) maxSig = sig[k];
    }
    for (const k of b0Idx) b0Sum += sig[k];
    const meanB0 = b0Sum / b0Idx.length;
    if (!(meanB0 > 0) || !(maxSig > 0)) continue;

    const floorSig = Math.max(1e-6, meanB0 * 1e-4);
    for (let k = 0; k < nt; k++) {
      logSig[k] = Math.log(Math.max(sig[k], floorSig));
    }

    // Pass 1: fast OLS via precomputed pseudoinverse
    for (let i = 0; i < 7; i++) {
      let sum = 0;
      const pOff = i * nt;
      for (let k = 0; k < nt; k++) sum += pinvOls[pOff + k] * logSig[k];
      xOls[i] = sum;
    }

    let params = xOls;

    // Pass 2: WLS weighted by predicted signal squared S_hat^2 (FSL dtifit --wls)
    if (weighted) {
      ata.fill(0);
      atb.fill(0);
      for (let k = 0; k < nt; k++) {
        const row = k * 7;
        let predLog = 0;
        for (let i = 0; i < 7; i++) predLog += X[row + i] * xOls[i];
        const predS = Math.exp(Math.max(-20, Math.min(20, predLog)));
        const w = predS * predS;
        const wy = w * logSig[k];
        for (let i = 0; i < 7; i++) {
          const wxi = w * X[row + i];
          atb[i] += X[row + i] * wy;
          for (let j = i; j < 7; j++) {
            ata[i * 7 + j] += wxi * X[row + j];
          }
        }
      }
      for (let i = 0; i < 7; i++) {
        for (let j = 0; j < i; j++) ata[i * 7 + j] = ata[j * 7 + i];
      }
      const xWls = solve7x7(ata, atb);
      if (xWls) params = xWls;
    }

    const s0 = Math.exp(Math.max(-20, Math.min(20, params[0])));
    // Rescale back from ms/um^2 to physical mm^2/s (multiply by 1e-3)
    const dxx = params[1] * 1e-3;
    const dxy = params[2] * 1e-3;
    const dxz = params[3] * 1e-3;
    const dyy = params[4] * 1e-3;
    const dyz = params[5] * 1e-3;
    const dzz = params[6] * 1e-3;

    if (![s0, dxx, dxy, dxz, dyy, dyz, dzz].every(Number.isFinite)) continue;

    // Project onto the symmetric positive-semidefinite cone (l_i >= 0) so tensor maps,
    // Stejskal-Tanner synthesis, and residuals share the exact same physical tensor model.
    const eig = eigenSym3x3(dxx, dxy, dxz, dyy, dyz, dzz);
    const l1 = Math.max(0, eig.values[0]);
    const l2 = Math.max(0, eig.values[1]);
    const l3 = Math.max(0, eig.values[2]);
    const [e1, e2, e3] = eig.vectors;
    const pxx = l1 * e1[0] * e1[0] + l2 * e2[0] * e2[0] + l3 * e3[0] * e3[0];
    const pxy = l1 * e1[0] * e1[1] + l2 * e2[0] * e2[1] + l3 * e3[0] * e3[1];
    const pxz = l1 * e1[0] * e1[2] + l2 * e2[0] * e2[2] + l3 * e3[0] * e3[2];
    const pyy = l1 * e1[1] * e1[1] + l2 * e2[1] * e2[1] + l3 * e3[1] * e3[1];
    const pyz = l1 * e1[1] * e1[2] + l2 * e2[1] * e2[2] + l3 * e3[1] * e3[2];
    const pzz = l1 * e1[2] * e1[2] + l2 * e2[2] * e2[2] + l3 * e3[2] * e3[2];

    tensorData[0 * volSize + idx] = pxx;
    tensorData[1 * volSize + idx] = pxy;
    tensorData[2 * volSize + idx] = pxz;
    tensorData[3 * volSize + idx] = pyy;
    tensorData[4 * volSize + idx] = pyz;
    tensorData[5 * volSize + idx] = pzz;
    s0Data[idx] = s0;

    const md = (l1 + l2 + l3) / 3;
    const denom = l1 * l1 + l2 * l2 + l3 * l3;
    let fa = 0;
    if (denom > 0) {
      const num = (l1 - md) * (l1 - md) + (l2 - md) * (l2 - md) + (l3 - md) * (l3 - md);
      fa = Math.min(1, Math.max(0, Math.sqrt(1.5 * num / denom)));
    }

    faData[idx] = fa;
    mdData[idx] = md;
    adData[idx] = l1;
    rdData[idx] = 0.5 * (l2 + l3);
    v1Data[0 * volSize + idx] = e1[0];
    v1Data[1 * volSize + idx] = e1[1];
    v1Data[2 * volSize + idx] = e1[2];

    // Normalized signal fit RMSE for QC using the same PSD tensor
    let errSq = 0;
    for (let k = 0; k < nt; k++) {
      const b = bvals[k];
      const gx = bvecs[0][k];
      const gy = bvecs[1][k];
      const gz = bvecs[2][k];
      const adc = gx * gx * pxx + 2 * gx * gy * pxy + 2 * gx * gz * pxz +
                  gy * gy * pyy + 2 * gy * gz * pyz + gz * gz * pzz;
      const pred = s0 * Math.exp(-b * Math.max(0, adc));
      const diff = (sig[k] - pred) / meanB0;
      errSq += diff * diff;
    }
    residualData[idx] = Math.sqrt(errSq / nt);
    validMask[idx] = 1;
  }

  const baseAffine = new Float64Array(dwiVol.affine);
  return {
    tensor: { dims: [nx, ny, nz, 6], affine: new Float64Array(baseAffine), data: tensorData },
    fa: { dims: [nx, ny, nz], affine: new Float64Array(baseAffine), data: faData },
    md: { dims: [nx, ny, nz], affine: new Float64Array(baseAffine), data: mdData },
    ad: { dims: [nx, ny, nz], affine: new Float64Array(baseAffine), data: adData },
    rd: { dims: [nx, ny, nz], affine: new Float64Array(baseAffine), data: rdData },
    s0: { dims: [nx, ny, nz], affine: new Float64Array(baseAffine), data: s0Data },
    v1: { dims: [nx, ny, nz, 3], affine: new Float64Array(baseAffine), data: v1Data },
    residual: { dims: [nx, ny, nz], affine: new Float64Array(baseAffine), data: residualData },
    validMask,
  };
}

/**
 * Synthesize 4D DWI onto a common canonical b-table from a fitted 6-component tensor and B0 image
 * using the Stejskal-Tanner equation (exact equivalent of MATLAB tensor_to_dwi.m):
 *   S(k) = B0 * exp(-b_k * g_k^T D g_k)
 */
export function synthesizeDwiFromTensor({
  tensorVol,
  b0Vol,
  targetBvals,
  targetBvecs,
  maskVol = null,
}) {
  const [nx, ny, nz] = b0Vol.dims;
  const volSize = nx * ny * nz;
  const nt = targetBvals.length;
  const out = new Float32Array(volSize * nt);

  const T = tensorVol.data;
  const B0 = b0Vol.data;
  const mask = maskVol?.data ?? null;

  for (let k = 0; k < nt; k++) {
    const b = targetBvals[k];
    const gx = targetBvecs[0][k];
    const gy = targetBvecs[1][k];
    const gz = targetBvecs[2][k];
    const gxx = gx * gx;
    const gxy2 = 2 * gx * gy;
    const gxz2 = 2 * gx * gz;
    const gyy = gy * gy;
    const gyz2 = 2 * gy * gz;
    const gzz = gz * gz;
    const outOff = k * volSize;

    if (b <= B0_THRESHOLD) {
      for (let i = 0; i < volSize; i++) {
        if (mask && mask[i] <= 0.5) continue;
        const s0 = B0[i];
        out[outOff + i] = Number.isFinite(s0) && s0 > 0 ? s0 : 0;
      }
      continue;
    }

    for (let i = 0; i < volSize; i++) {
      if (mask && mask[i] <= 0.5) continue;
      const s0 = B0[i];
      if (!Number.isFinite(s0) || s0 <= 0) continue;
      const adc =
        gxx * T[i] +
        gxy2 * T[volSize + i] +
        gxz2 * T[2 * volSize + i] +
        gyy * T[3 * volSize + i] +
        gyz2 * T[4 * volSize + i] +
        gzz * T[5 * volSize + i];
      if (!Number.isFinite(adc)) continue;
      const clampedAdc = Math.max(0, adc);
      out[outOff + i] = s0 * Math.exp(-b * clampedAdc);
    }
  }

  return {
    dims: [nx, ny, nz, nt],
    affine: new Float64Array(b0Vol.affine),
    data: out,
  };
}

/**
 * Combine AP and PA DWI volumes and gradient tables in exact combine_dti.m order:
 *   [AP b0s, PA b0s, AP DWIs, PA DWIs]
 */
export function combineApPaDwi({
  apVol,
  apBvals,
  apBvecs,
  paVol,
  paBvals,
  paBvecs,
}) {
  if (!apVol && !paVol) throw new Error("combineApPaDwi requires at least one DWI volume.");
  if (!paVol) {
    return {
      volume: apVol,
      bvals: [...apBvals],
      bvecs: apBvecs.map((r) => [...r]),
    };
  }
  if (!apVol) {
    return {
      volume: paVol,
      bvals: [...paBvals],
      bvecs: paBvecs.map((r) => [...r]),
    };
  }

  const [nx, ny, nz] = apVol.dims;
  if (paVol.dims[0] !== nx || paVol.dims[1] !== ny || paVol.dims[2] !== nz) {
    throw new Error("AP and PA DWI dimensions must match before combining.");
  }
  if (!apVol.affine.every((v, i) => Math.abs(v - paVol.affine[i]) <= 1e-2)) {
    throw new Error("AP and PA DWI affines do not match; align both polarities onto a common grid before combining.");
  }

  const volSize = nx * ny * nz;
  const apB0 = [];
  const apDwi = [];
  apBvals.forEach((b, i) => (b <= B0_THRESHOLD ? apB0.push(i) : apDwi.push(i)));

  const paB0 = [];
  const paDwi = [];
  paBvals.forEach((b, i) => (b <= B0_THRESHOLD ? paB0.push(i) : paDwi.push(i)));

  const totalFrames = apB0.length + paB0.length + apDwi.length + paDwi.length;
  const data = new Float32Array(volSize * totalFrames);
  const bvals = [];
  const bvecs = [[], [], []];

  let dstFrame = 0;
  const appendFrames = (vol, bvalArr, bvecArr, indices) => {
    for (const srcFrame of indices) {
      data.set(
        vol.data.subarray(srcFrame * volSize, (srcFrame + 1) * volSize),
        dstFrame * volSize,
      );
      bvals.push(bvalArr[srcFrame]);
      bvecs[0].push(bvecArr[0][srcFrame]);
      bvecs[1].push(bvecArr[1][srcFrame]);
      bvecs[2].push(bvecArr[2][srcFrame]);
      dstFrame++;
    }
  };

  appendFrames(apVol, apBvals, apBvecs, apB0);
  appendFrames(paVol, paBvals, paBvecs, paB0);
  appendFrames(apVol, apBvals, apBvecs, apDwi);
  appendFrames(paVol, paBvals, paBvecs, paDwi);

  return {
    volume: {
      dims: [nx, ny, nz, totalFrames],
      affine: new Float64Array(apVol.affine),
      data,
    },
    bvals,
    bvecs,
  };
}

/**
 * Compute RAS unit direction vector from FSL voxel-frame eigenvector v1.
 */
export function fslVecToRasUnit(vx, vy, vz, affine) {
  const basis = fslBvecBasisToRas(affine);
  const rx = basis[0] * vx + basis[1] * vy + basis[2] * vz;
  const ry = basis[3] * vx + basis[4] * vy + basis[5] * vz;
  const rz = basis[6] * vx + basis[7] * vy + basis[8] * vz;
  const len = Math.hypot(rx, ry, rz);
  return len > 1e-8 ? [rx / len, ry / len, rz / len] : [0, 0, 0];
}

/**
 * Invert affine safely (re-exported convenience for voxel<->RAS transforms in tractography).
 */
export { mat4Invert, mat4Multiply };
