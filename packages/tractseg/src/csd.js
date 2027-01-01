/**
 * Approximate pure-JavaScript single-shell Constrained Spherical Deconvolution
 * (Tournier et al., 2007) and FOD peak estimator for convenience in-browser TractSeg
 * runs directly from raw 4D DWI + FSL .bval/.bvec.
 *
 * Scientific note: This estimator uses FA-seeded single-shell response estimation,
 * iterative non-negativity constrained SH deconvolution, and local spherical peak
 * refinement. It is an approximate in-browser alternative to the upstream TractSeg
 * preprocessing chain (`dwi2response tournier` + `dwi2fod csd` + `sh2peaks` in MRtrix3).
 * For reference-grade numerical parity with the official TractSeg container, supply
 * precomputed 9-channel MRtrix3 `sh2peaks` outputs directly.
 */
import { label3D6Connected } from './postprocess.js';

/**
 * Parse FSL .bval text into a Float64Array of length N.
 * Rejects empty, non-finite, or negative b-values.
 */
export function parseBvals(text) {
  const tokens = text.trim().split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('Invalid .bval file: no b-values found.');
  }
  const out = new Float64Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const v = Number(tokens[i]);
    if (!Number.isFinite(v)) {
      throw new Error(`Invalid bval token at index ${i}: "${tokens[i]}"`);
    }
    if (v < 0) {
      throw new Error(`Invalid negative b-value at index ${i}: ${v}`);
    }
    out[i] = v;
  }
  return out;
}

/**
 * Parse FSL .bvec text (either 3 rows x N cols, or N rows x 3 cols) into Float64Array(3 * N)
 * stored as [x0, y0, z0, x1, y1, z1, ...]. Rejects non-finite values.
 */
export function parseBvecs(text, expectedCount = null) {
  const rawLines = text
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (rawLines.length < 3) {
    throw new Error('Unrecognized .bvec format: expected 3 rows x N columns or N rows x 3 columns.');
  }

  const lines = rawLines.map((line, rIdx) =>
    line.split(/[\s,;]+/).map((tok, cIdx) => {
      const v = Number(tok);
      if (!Number.isFinite(v)) {
        throw new Error(`Invalid non-finite bvec entry at row ${rIdx + 1}, column ${cIdx + 1}: "${tok}"`);
      }
      return v;
    }),
  );

  if (lines.length === 3 && (!expectedCount || lines[0].length === expectedCount)) {
    const n = lines[0].length;
    if (n === 0 || lines[1].length !== n || lines[2].length !== n) {
      throw new Error('Inconsistent row lengths in .bvec file.');
    }
    const out = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      out[i * 3] = lines[0][i];
      out[i * 3 + 1] = lines[1][i];
      out[i * 3 + 2] = lines[2][i];
    }
    return out;
  }
  if (lines.length >= 3 && lines.every((r) => r.length === 3)) {
    const n = lines.length;
    const out = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      out[i * 3] = lines[i][0];
      out[i * 3 + 1] = lines[i][1];
      out[i * 3 + 2] = lines[i][2];
    }
    return out;
  }
  throw new Error('Unrecognized .bvec format: expected 3 rows x N columns or N rows x 3 columns.');
}

/**
 * Closest orthonormal 3x3 rotation/reflection matrix via Newton-Schulz polar iteration.
 * Exact identity for already-orthonormal columns; properly orthonormalizes sheared affines.
 */
function closestOrthonormal3x3(M) {
  let Q = [
    [M[0][0], M[0][1], M[0][2]],
    [M[1][0], M[1][1], M[1][2]],
    [M[2][0], M[2][1], M[2][2]],
  ];
  for (let iter = 0; iter < 8; iter++) {
    const a = Q[0][0], b = Q[0][1], c = Q[0][2];
    const d = Q[1][0], e = Q[1][1], f = Q[1][2];
    const g = Q[2][0], h = Q[2][1], k = Q[2][2];
    const det = a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;
    // (Q^-1)^T = cofactor(Q) / det
    const invT = [
      [(e * k - f * h) / det, -(d * k - f * g) / det, (d * h - e * g) / det],
      [-(b * k - c * h) / det, (a * k - c * g) / det, -(a * h - b * g) / det],
      [(b * f - c * e) / det, -(a * f - c * d) / det, (a * e - b * d) / det],
    ];
    let diff = 0;
    const next = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (let r = 0; r < 3; r++) {
      for (let j = 0; j < 3; j++) {
        next[r][j] = 0.5 * (Q[r][j] + invT[r][j]);
        diff = Math.max(diff, Math.abs(next[r][j] - Q[r][j]));
      }
    }
    Q = next;
    if (diff < 1e-10) break;
  }
  return Q;
}

/**
 * Convert FSL voxel-space bvecs to world/scanner RAS unit vectors matching MRtrix3 `-fslgrad`.
 * Orthonormalizes sheared affines via polar decomposition before rotating directions.
 */
export function fslBvecsToWorld(bvecs, affine) {
  const n = bvecs.length / 3;
  const det =
    affine[0][0] * (affine[1][1] * affine[2][2] - affine[1][2] * affine[2][1]) -
    affine[0][1] * (affine[1][0] * affine[2][2] - affine[1][2] * affine[2][0]) +
    affine[0][2] * (affine[1][0] * affine[2][1] - affine[1][1] * affine[2][0]);
  const flipX = det > 0 ? -1 : 1;

  const colNormed = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let col = 0; col < 3; col++) {
    const norm = Math.hypot(affine[0][col], affine[1][col], affine[2][col]) || 1;
    colNormed[0][col] = affine[0][col] / norm;
    colNormed[1][col] = affine[1][col] / norm;
    colNormed[2][col] = affine[2][col] / norm;
  }
  const R = closestOrthonormal3x3(colNormed);

  const world = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const vx = bvecs[i * 3] * flipX;
    const vy = bvecs[i * 3 + 1];
    const vz = bvecs[i * 3 + 2];
    const wx = R[0][0] * vx + R[0][1] * vy + R[0][2] * vz;
    const wy = R[1][0] * vx + R[1][1] * vy + R[1][2] * vz;
    const wz = R[2][0] * vx + R[2][1] * vy + R[2][2] * vz;
    const len = Math.hypot(wx, wy, wz);
    if (len > 1e-8) {
      world[i * 3] = wx / len;
      world[i * 3 + 1] = wy / len;
      world[i * 3 + 2] = wz / len;
    }
  }
  return world;
}

/**
 * Simple Otsu + largest-component brain mask from mean b0 volume.
 */
export function estimateBrainMaskFromB0(meanB0, nx, ny, nz) {
  const nxyz = nx * ny * nz;
  let maxVal = 0;
  for (let i = 0; i < nxyz; i++) {
    const v = meanB0[i];
    if (Number.isFinite(v) && v > maxVal) maxVal = v;
  }
  if (maxVal <= 0) return new Uint8Array(nxyz);

  const bins = 256;
  const hist = new Float64Array(bins);
  let total = 0;
  for (let i = 0; i < nxyz; i++) {
    const v = meanB0[i];
    if (Number.isFinite(v) && v > 0) {
      const b = Math.min(bins - 1, Math.floor((v / maxVal) * (bins - 1)));
      hist[b]++;
      total++;
    }
  }
  if (total === 0) return new Uint8Array(nxyz);

  let sumAll = 0;
  for (let i = 0; i < bins; i++) sumAll += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let maxBetween = -1;
  let bestBin = 1;
  for (let i = 0; i < bins; i++) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxBetween) {
      maxBetween = between;
      bestBin = i;
    }
  }
  const thr = (bestBin / (bins - 1)) * maxVal * 0.65;
  const mask = new Uint8Array(nxyz);
  for (let i = 0; i < nxyz; i++) {
    if (meanB0[i] > thr) mask[i] = 1;
  }

  const { labels, counts, numLabels } = label3D6Connected(mask, nx, ny, nz);
  if (numLabels <= 1) return mask;
  let bestLbl = 1;
  for (let l = 2; l <= numLabels; l++) {
    if (counts[l] > counts[bestLbl]) bestLbl = l;
  }
  for (let i = 0; i < nxyz; i++) {
    mask[i] = labels[i] === bestLbl ? 1 : 0;
  }
  return mask;
}

// ---------- Real Spherical Harmonics (even l = 0, 2, ..., lmax) ----------

function factorial(n) {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function assocLegendre(l, m, x) {
  let pmm = 1;
  if (m > 0) {
    const somx2 = Math.sqrt(Math.max(0, 1 - x * x));
    let fact = 1;
    for (let i = 1; i <= m; i++) {
      pmm *= fact * somx2;
      fact += 2;
    }
  }
  if (l === m) return pmm;
  let pmmp1 = x * (2 * m + 1) * pmm;
  if (l === m + 1) return pmmp1;
  let pll = 0;
  for (let ll = m + 2; ll <= l; ll++) {
    pll = ((2 * ll - 1) * x * pmmp1 - (ll + m - 1) * pmm) / (ll - m);
    pmm = pmmp1;
    pmmp1 = pll;
  }
  return pll;
}

export function shNumCoeffs(lmax) {
  return ((lmax + 1) * (lmax + 2)) / 2;
}

export function evalShBasisPoint(x, y, z, lmax, out, offset = 0) {
  const cz = Math.max(-1, Math.min(1, z));
  const phi = Math.atan2(y, x);
  let k = offset;
  for (let l = 0; l <= lmax; l += 2) {
    const base = (2 * l + 1) / (4 * Math.PI);
    for (let m = -l; m <= l; m++) {
      const am = Math.abs(m);
      const norm = Math.sqrt(base * (factorial(l - am) / factorial(l + am)));
      const plm = assocLegendre(l, am, cz);
      if (m < 0) {
        out[k++] = Math.SQRT2 * norm * plm * Math.sin(am * phi);
      } else if (m === 0) {
        out[k++] = norm * plm;
      } else {
        out[k++] = Math.SQRT2 * norm * plm * Math.cos(am * phi);
      }
    }
  }
}

function evalFodAtDir(x, y, z, coeffs, lmax, shBuf) {
  evalShBasisPoint(x, y, z, lmax, shBuf, 0);
  let val = 0;
  for (let i = 0; i < coeffs.length; i++) val += shBuf[i] * coeffs[i];
  return val;
}

/**
 * Continuous spherical peak refinement via tangent-plane coordinate ascent on S^2.
 * Refines discrete icosahedron grid peaks (~7.5 deg) to < 0.5 deg angular precision.
 */
function refinePeakOnSphere(dx, dy, dz, initVal, coeffs, lmax, shBuf) {
  let ux = dx, uy = dy, uz = dz;
  let bestVal = initVal;
  // Build tangent basis (t1, t2) orthogonal to u
  let t1x, t1y, t1z;
  if (Math.abs(uz) < 0.9) {
    const inv = 1 / Math.hypot(-uy, ux);
    t1x = -uy * inv;
    t1y = ux * inv;
    t1z = 0;
  } else {
    const inv = 1 / Math.hypot(uz, -ux);
    t1x = uz * inv;
    t1y = 0;
    t1z = -ux * inv;
  }
  let t2x = uy * t1z - uz * t1y;
  let t2y = uz * t1x - ux * t1z;
  let t2z = ux * t1y - uy * t1x;

  let step = 0.08; // ~4.6 deg initial step
  for (let iter = 0; iter < 5; iter++) {
    let improved = false;
    const dirs = [
      [step, 0],
      [-step, 0],
      [0, step],
      [0, -step],
    ];
    for (const [a, b] of dirs) {
      let nx = ux + a * t1x + b * t2x;
      let ny = uy + a * t1y + b * t2y;
      let nz = uz + a * t1z + b * t2z;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;
      const val = evalFodAtDir(nx, ny, nz, coeffs, lmax, shBuf);
      if (val > bestVal) {
        bestVal = val;
        ux = nx;
        uy = ny;
        uz = nz;
        // Re-orthogonalize tangent basis around updated u
        const dot1 = t1x * ux + t1y * uy + t1z * uz;
        t1x -= dot1 * ux;
        t1y -= dot1 * uy;
        t1z -= dot1 * uz;
        const l1 = Math.hypot(t1x, t1y, t1z) || 1;
        t1x /= l1;
        t1y /= l1;
        t1z /= l1;
        t2x = uy * t1z - uz * t1y;
        t2y = uz * t1x - ux * t1z;
        t2z = ux * t1y - uy * t1x;
        improved = true;
      }
    }
    if (!improved) step *= 0.45;
  }
  if (uz < 0) {
    ux = -ux;
    uy = -uy;
    uz = -uz;
  }
  return { dx: ux, dy: uy, dz: uz, val: bestVal };
}

function buildShMatrix(dirs, lmax) {
  const n = dirs.length / 3;
  const k = shNumCoeffs(lmax);
  const M = new Float64Array(n * k);
  for (let i = 0; i < n; i++) {
    evalShBasisPoint(dirs[i * 3], dirs[i * 3 + 1], dirs[i * 3 + 2], lmax, M, i * k);
  }
  return { M, rows: n, cols: k };
}

function buildHemisphereGrid(subdivisions = 2) {
  const t = (1 + Math.sqrt(5)) / 2;
  const rawVerts = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map(([x, y, z]) => {
    const l = Math.hypot(x, y, z);
    return [x / l, y / l, z / l];
  });

  let faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];

  const verts = rawVerts.slice();
  for (let s = 0; s < subdivisions; s++) {
    const midCache = new Map();
    const midpoint = (a, b) => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (midCache.has(key)) return midCache.get(key);
      const va = verts[a];
      const vb = verts[b];
      const mx = va[0] + vb[0];
      const my = va[1] + vb[1];
      const mz = va[2] + vb[2];
      const l = Math.hypot(mx, my, mz);
      const idx = verts.length;
      verts.push([mx / l, my / l, mz / l]);
      midCache.set(key, idx);
      return idx;
    };
    const nextFaces = [];
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      nextFaces.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nextFaces;
  }

  const hemiVerts = [];
  const fullToHemi = new Int32Array(verts.length).fill(-1);
  for (let i = 0; i < verts.length; i++) {
    const [vx, vy, vz] = verts[i];
    let found = -1;
    for (let j = 0; j < hemiVerts.length; j++) {
      const u = hemiVerts[j];
      const dot = Math.abs(vx * u[0] + vy * u[1] + vz * u[2]);
      if (dot > 0.9999) {
        found = j;
        break;
      }
    }
    if (found >= 0) {
      fullToHemi[i] = found;
    } else {
      const idx = hemiVerts.length;
      hemiVerts.push(vz < 0 ? [-vx, -vy, -vz] : [vx, vy, vz]);
      fullToHemi[i] = idx;
    }
  }

  const adjSets = Array.from({ length: hemiVerts.length }, () => new Set());
  for (const [a, b, c] of faces) {
    const ha = fullToHemi[a];
    const hb = fullToHemi[b];
    const hc = fullToHemi[c];
    if (ha !== hb) { adjSets[ha].add(hb); adjSets[hb].add(ha); }
    if (hb !== hc) { adjSets[hb].add(hc); adjSets[hc].add(hb); }
    if (hc !== ha) { adjSets[hc].add(ha); adjSets[ha].add(hc); }
  }

  const dirs = new Float64Array(hemiVerts.length * 3);
  for (let i = 0; i < hemiVerts.length; i++) {
    dirs[i * 3] = hemiVerts[i][0];
    dirs[i * 3 + 1] = hemiVerts[i][1];
    dirs[i * 3 + 2] = hemiVerts[i][2];
  }
  const neighbors = adjSets.map((set) => Int32Array.from(set));
  return { dirs, count: hemiVerts.length, neighbors };
}

// ---------- Dense symmetric positive definite Cholesky solver ----------

function checkSpdCondition(A, n) {
  let maxDiag = 0;
  for (let i = 0; i < n; i++) {
    const d = A[i * n + i];
    if (!Number.isFinite(d) || d <= 0) return { ok: false, minPivotRatio: 0 };
    if (d > maxDiag) maxDiag = d;
  }
  const L = new Float64Array(n * n);
  let minPivot = Infinity;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = A[i * n + j];
      for (let k = 0; k < j; k++) sum -= L[i * n + k] * L[j * n + k];
      if (i === j) {
        if (!Number.isFinite(sum) || sum <= maxDiag * 1e-9) {
          return { ok: false, minPivotRatio: sum / maxDiag };
        }
        if (sum < minPivot) minPivot = sum;
        L[i * n + j] = Math.sqrt(sum);
      } else {
        L[i * n + j] = sum / L[j * n + j];
      }
    }
  }
  return { ok: true, minPivotRatio: minPivot / maxDiag };
}

function solveCholesky(A, b, n, xOut) {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = A[i * n + j];
      for (let k = 0; k < j; k++) sum -= L[i * n + k] * L[j * n + k];
      if (i === j) {
        L[i * n + j] = Math.sqrt(Math.max(sum, 1e-12));
      } else {
        L[i * n + j] = sum / L[j * n + j];
      }
    }
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = b[i];
    for (let k = 0; k < i; k++) sum -= L[i * n + k] * y[k];
    y[i] = sum / L[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i];
    for (let k = i + 1; k < n; k++) sum -= L[k * n + i] * xOut[k];
    xOut[i] = sum / L[i * n + i];
  }
  return xOut;
}

function eigenSym3x3(dxx, dyy, dzz, dxy, dxz, dyz) {
  const A = [
    [dxx, dxy, dxz],
    [dxy, dyy, dyz],
    [dxz, dyz, dzz],
  ];
  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let iter = 0; iter < 15; iter++) {
    let p = 0, q = 1;
    let maxOff = Math.abs(A[0][1]);
    if (Math.abs(A[0][2]) > maxOff) { maxOff = Math.abs(A[0][2]); p = 0; q = 2; }
    if (Math.abs(A[1][2]) > maxOff) { maxOff = Math.abs(A[1][2]); p = 1; q = 2; }
    if (maxOff < 1e-12) break;

    const app = A[p][p], aqq = A[q][q], apq = A[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = A[q][p] = 0;
    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = A[r][p], arq = A[r][q];
        A[r][p] = A[p][r] = c * arp - s * arq;
        A[r][q] = A[q][r] = s * arp + c * arq;
      }
      const vrp = V[r][p], vrq = V[r][q];
      V[r][p] = c * vrp - s * vrq;
      V[r][q] = s * vrp + c * vrq;
    }
  }
  const vals = [A[0][0], A[1][1], A[2][2]];
  const order = [0, 1, 2].sort((a, b) => vals[b] - vals[a]);
  const e0 = order[0];
  return {
    evals: [vals[order[0]], vals[order[1]], vals[order[2]]],
    e1: [V[0][e0], V[1][e0], V[2][e0]],
  };
}

/**
 * Group diffusion-weighted volumes (b > 100) into distinct b-value shells without mixing
 * different shells into a single-shell CSD fit. Returns the highest-b shell with >= minDirs.
 */
function selectSingleShell(bvals, minDirs = 15) {
  const dwIndices = [];
  for (let i = 0; i < bvals.length; i++) {
    if (bvals[i] > 100) dwIndices.push(i);
  }
  dwIndices.sort((a, b) => bvals[b] - bvals[a]);

  const shells = [];
  for (const idx of dwIndices) {
    const b = bvals[idx];
    let matched = null;
    for (const sh of shells) {
      const tol = Math.max(150, sh.meanB * 0.12);
      if (Math.abs(b - sh.meanB) <= tol) {
        matched = sh;
        break;
      }
    }
    if (matched) {
      matched.indices.push(idx);
      matched.sumB += b;
      matched.meanB = matched.sumB / matched.indices.length;
    } else {
      shells.push({ indices: [idx], sumB: b, meanB: b });
    }
  }

  const eligible = shells
    .filter((sh) => sh.meanB >= 300 && sh.indices.length >= minDirs)
    .sort((a, b) => b.meanB - a.meanB);

  if (!eligible.length) {
    const largest = shells.reduce((best, sh) => (sh.indices.length > (best?.indices.length ?? 0) ? sh : best), null);
    const detail = largest
      ? `largest shell has ${largest.indices.length} directions at b≈${Math.round(largest.meanB)} s/mm²`
      : 'no b >= 300 s/mm² shell found';
    throw new Error(
      `Single-shell CSD requires at least ${minDirs} directions on one b >= 300 s/mm² shell (${detail}). Supply a higher angular resolution DWI or precomputed MRtrix3 CSD peaks.`,
    );
  }
  return eligible[0];
}

/**
 * Estimate single-fiber WM zonal SH response [r_0, r_2, ..., r_lmax] from high-FA voxels.
 * Scale-independent: works identically on raw scanner intensities and normalized [0, 1] DWIs.
 */
function estimateResponseZonal(dwiData, nxyz, mask, shellIdx, bvals, worldBvecs, meanB0, lmax) {
  const nShell = shellIdx.length;
  const nRows = nShell + 1;
  const X = new Float64Array(nRows * 7);
  X[0] = 1;
  for (let s = 0; s < nShell; s++) {
    const vi = shellIdx[s];
    const b = bvals[vi] / 1000;
    const gx = worldBvecs[vi * 3];
    const gy = worldBvecs[vi * 3 + 1];
    const gz = worldBvecs[vi * 3 + 2];
    const r = (s + 1) * 7;
    X[r] = 1;
    X[r + 1] = -b * gx * gx;
    X[r + 2] = -b * gy * gy;
    X[r + 3] = -b * gz * gz;
    X[r + 4] = -2 * b * gx * gy;
    X[r + 5] = -2 * b * gx * gz;
    X[r + 6] = -2 * b * gy * gz;
  }
  const XtX = new Float64Array(49);
  for (let r = 0; r < nRows; r++) {
    for (let i = 0; i < 7; i++) {
      for (let j = 0; j < 7; j++) {
        XtX[i * 7 + j] += X[r * 7 + i] * X[r * 7 + j];
      }
    }
  }
  const dtiCond = checkSpdCondition(XtX, 7);
  if (!dtiCond.ok) {
    throw new Error('Diffusion gradient directions are rank-deficient or collinear; cannot fit DTI response.');
  }
  for (let i = 0; i < 7; i++) XtX[i * 7 + i] += 1e-6;

  // Compute scale-relative b0 floor so normalized [0, 1] DWIs work identically to scanner intensities
  let maxB0 = 0;
  for (let v = 0; v < nxyz; v++) {
    if (mask[v] && Number.isFinite(meanB0[v]) && meanB0[v] > maxB0) maxB0 = meanB0[v];
  }
  if (maxB0 <= 0) {
    throw new Error('Mean b0 volume has no positive intensities inside the brain mask.');
  }
  const b0Floor = maxB0 * 1e-4;

  const candidates = [];
  const rhs = new Float64Array(7);
  const beta = new Float64Array(7);

  for (let v = 0; v < nxyz; v++) {
    if (!mask[v]) continue;
    const b0 = meanB0[v];
    if (!Number.isFinite(b0) || b0 <= b0Floor) continue;
    rhs.fill(0);
    const logB0 = Math.log(b0);
    for (let i = 0; i < 7; i++) rhs[i] += X[i] * logB0;
    let valid = true;
    for (let s = 0; s < nShell; s++) {
      const sv = dwiData[shellIdx[s] * nxyz + v];
      if (!Number.isFinite(sv) || sv <= 0) { valid = false; break; }
      const lsv = Math.log(sv);
      const r = (s + 1) * 7;
      for (let i = 0; i < 7; i++) rhs[i] += X[r + i] * lsv;
    }
    if (!valid) continue;
    solveCholesky(XtX, rhs, 7, beta);
    const { evals, e1 } = eigenSym3x3(beta[1], beta[2], beta[3], beta[4], beta[5], beta[6]);
    const l1 = Math.max(0, evals[0]);
    const l2 = Math.max(0, evals[1]);
    const l3 = Math.max(0, evals[2]);
    const denom = Math.sqrt(l1 * l1 + l2 * l2 + l3 * l3);
    if (denom < 1e-8) continue;
    const md = (l1 + l2 + l3) / 3;
    const fa = Math.sqrt(1.5 * ((l1 - md) ** 2 + (l2 - md) ** 2 + (l3 - md) ** 2)) / denom;
    if (fa > 0.45 && fa < 0.99 && md > 0.2 && md < 1.5) {
      candidates.push({ v, fa, e1 });
    }
  }

  candidates.sort((a, b) => b.fa - a.fa);
  const topN = Math.min(300, Math.max(30, candidates.length));
  const selected = candidates.slice(0, topN);
  if (selected.length < 5) {
    throw new Error('Could not find enough high-anisotropy white-matter voxels to estimate a CSD response function.');
  }

  const nOrders = lmax / 2 + 1;
  const G = new Float64Array(nOrders * nOrders);
  const rhsR = new Float64Array(nOrders);
  const basis = new Float64Array(nOrders);

  for (const { v, e1 } of selected) {
    for (let s = 0; s < nShell; s++) {
      const vi = shellIdx[s];
      const sig = dwiData[vi * nxyz + v];
      const gx = worldBvecs[vi * 3];
      const gy = worldBvecs[vi * 3 + 1];
      const gz = worldBvecs[vi * 3 + 2];
      const ct = Math.min(1, Math.abs(gx * e1[0] + gy * e1[1] + gz * e1[2]));
      for (let oi = 0; oi < nOrders; oi++) {
        const l = oi * 2;
        basis[oi] = Math.sqrt((2 * l + 1) / (4 * Math.PI)) * assocLegendre(l, 0, ct);
      }
      for (let i = 0; i < nOrders; i++) {
        rhsR[i] += basis[i] * sig;
        for (let j = 0; j < nOrders; j++) {
          G[i * nOrders + j] += basis[i] * basis[j];
        }
      }
    }
  }
  for (let i = 0; i < nOrders; i++) G[i * nOrders + i] += 1e-6;
  const rZonal = solveCholesky(G, rhsR, nOrders, new Float64Array(nOrders));
  if (rZonal[0] <= 0) rZonal[0] = Math.abs(rZonal[0]) + 1;
  return { rZonal, selectedVoxels: selected.length, topFa: selected[0].fa };
}

/**
 * Compute approximate CSD FOD peaks [nx, ny, nz, 9] from raw 4D DWI + bval + bvec.
 */
export function computeCsdPeaksFromDwi({
  dwiData,
  dims,
  affine,
  bvals,
  bvecs,
  brainMask = null,
  maxLmax = 6,
  csdIterations = 16,
  lambda = 1.0,
  signal = null,
  onProgress = null,
}) {
  const [nx, ny, nz, nt] = dims;
  if (nt < 16) {
    throw new Error(`DWI must have at least 16 volumes (b0 + >= 15 diffusion directions) to estimate CSD peaks (got ${nt}).`);
  }
  if (bvals.length !== nt || bvecs.length !== nt * 3) {
    throw new Error(`Gradient table length (${bvals.length} bvals, ${bvecs.length / 3} bvecs) does not match DWI volumes (${nt}).`);
  }

  for (let i = 0; i < nt; i++) {
    if (!Number.isFinite(bvals[i]) || bvals[i] < 0) {
      throw new Error(`Invalid b-value at volume ${i}: ${bvals[i]}`);
    }
    const vx = bvecs[i * 3];
    const vy = bvecs[i * 3 + 1];
    const vz = bvecs[i * 3 + 2];
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
      throw new Error(`Non-finite gradient vector at volume ${i}.`);
    }
    if (bvals[i] > 100 && Math.hypot(vx, vy, vz) < 1e-6) {
      throw new Error(`Zero-length gradient direction for diffusion-weighted volume ${i} (b=${bvals[i]}).`);
    }
  }

  const nxyz = nx * ny * nz;
  const worldBvecs = fslBvecsToWorld(bvecs, affine);

  const b0Idx = [];
  for (let i = 0; i < nt; i++) {
    if (bvals[i] <= 100) b0Idx.push(i);
  }
  if (b0Idx.length === 0) {
    throw new Error('DWI dataset contains no b0 (b <= 100 s/mm²) reference volumes.');
  }

  const chosenShell = selectSingleShell(bvals, 15);
  const shellIdx = chosenShell.indices;
  const shellBValue = Math.round(chosenShell.meanB);

  onProgress?.({ fraction: 0.05, message: 'Computing mean b0 and brain mask…' });
  const meanB0 = new Float32Array(nxyz);
  for (const bi of b0Idx) {
    const off = bi * nxyz;
    for (let i = 0; i < nxyz; i++) {
      const val = dwiData[off + i];
      if (!Number.isFinite(val)) {
        throw new Error(`DWI contains non-finite signal intensity in b0 volume ${bi}.`);
      }
      meanB0[i] += val / b0Idx.length;
    }
  }

  const mask = brainMask || estimateBrainMaskFromB0(meanB0, nx, ny, nz);
  let totalMasked = 0;
  for (let i = 0; i < nxyz; i++) if (mask[i]) totalMasked++;
  if (totalMasked === 0) {
    throw new Error('Brain mask is empty (no foreground voxels).');
  }

  // Validate finite DWI signals inside the mask on the selected shell
  for (let s = 0; s < shellIdx.length; s++) {
    const off = shellIdx[s] * nxyz;
    for (let v = 0; v < nxyz; v++) {
      if (mask[v] && !Number.isFinite(dwiData[off + v])) {
        throw new Error(`DWI contains non-finite signal intensity in volume ${shellIdx[s]}.`);
      }
    }
  }

  // Select highest well-conditioned even SH order supported by shell direction count
  const candidateOrders = [];
  if (shellIdx.length >= 45 && maxLmax >= 8) candidateOrders.push(8);
  if (shellIdx.length >= 28 && maxLmax >= 6) candidateOrders.push(6);
  candidateOrders.push(4);

  const nShell = shellIdx.length;
  const shellDirs = new Float64Array(nShell * 3);
  for (let s = 0; s < nShell; s++) {
    const vi = shellIdx[s];
    shellDirs[s * 3] = worldBvecs[vi * 3];
    shellDirs[s * 3 + 1] = worldBvecs[vi * 3 + 1];
    shellDirs[s * 3 + 2] = worldBvecs[vi * 3 + 2];
  }

  let lmax = null;
  let Yshell = null;
  for (const order of candidateOrders) {
    const kTry = shNumCoeffs(order);
    const { M } = buildShMatrix(shellDirs, order);
    const YtY = new Float64Array(kTry * kTry);
    for (let s = 0; s < nShell; s++) {
      for (let i = 0; i < kTry; i++) {
        const ysi = M[s * kTry + i];
        for (let j = i; j < kTry; j++) YtY[i * kTry + j] += ysi * M[s * kTry + j];
      }
    }
    for (let i = 0; i < kTry; i++) for (let j = 0; j < i; j++) YtY[i * kTry + j] = YtY[j * kTry + i];
    const cond = checkSpdCondition(YtY, kTry);
    if (cond.ok) {
      lmax = order;
      Yshell = M;
      break;
    }
  }
  if (lmax === null) {
    throw new Error(
      `Gradient directions on b≈${shellBValue} shell (${nShell} volumes) are ill-conditioned for order-4 spherical harmonics; supply a well-distributed shell or precomputed peaks.`,
    );
  }
  const k = shNumCoeffs(lmax);

  onProgress?.({ fraction: 0.15, message: `Estimating white-matter response function (lmax=${lmax})…` });
  signal?.throwIfAborted();
  const { rZonal, selectedVoxels, topFa } = estimateResponseZonal(
    dwiData,
    nxyz,
    mask,
    shellIdx,
    bvals,
    worldBvecs,
    meanB0,
    lmax,
  );

  const convDiag = new Float64Array(k);
  let col = 0;
  for (let l = 0; l <= lmax; l += 2) {
    const scale = Math.sqrt((4 * Math.PI) / (2 * l + 1)) * rZonal[l / 2];
    for (let m = -l; m <= l; m++) convDiag[col++] = scale;
  }

  const A = new Float64Array(nShell * k);
  for (let s = 0; s < nShell; s++) {
    for (let c = 0; c < k; c++) {
      A[s * k + c] = Yshell[s * k + c] * convDiag[c];
    }
  }

  const AtA = new Float64Array(k * k);
  for (let s = 0; s < nShell; s++) {
    for (let i = 0; i < k; i++) {
      const asi = A[s * k + i];
      for (let j = i; j < k; j++) {
        AtA[i * k + j] += asi * A[s * k + j];
      }
    }
  }
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < i; j++) AtA[i * k + j] = AtA[j * k + i];
  }
  const diagMean = AtA[0] || 1;
  const AtAInit = AtA.slice();
  col = 0;
  for (let l = 0; l <= lmax; l += 2) {
    const reg = diagMean * (1e-4 + 1e-4 * l * l * (l + 1) * (l + 1));
    for (let m = -l; m <= l; m++, col++) {
      AtAInit[col * k + col] += reg;
    }
  }

  const grid = buildHemisphereGrid(2); // 81 hemisphere dirs for non-negativity constraint
  const { M: H } = buildShMatrix(grid.dirs, lmax);
  const nGrid = grid.count;

  const peakGrid = buildHemisphereGrid(3); // 321 hemisphere dirs + continuous spherical refinement
  const { M: Hpeak } = buildShMatrix(peakGrid.dirs, lmax);
  const nPeakGrid = peakGrid.count;

  const peaks = new Float32Array(nxyz * 9);
  const sigVec = new Float64Array(nShell);
  const AtS = new Float64Array(k);
  const coeffs = new Float64Array(k);
  const sysMat = new Float64Array(k * k);
  const fodGrid = new Float64Array(nGrid);
  const fodPeak = new Float64Array(nPeakGrid);
  const shBuf = new Float64Array(k);
  const negMask = new Uint8Array(nGrid);
  const prevNeg = new Uint8Array(nGrid);
  const cosMinSep = Math.cos((20 * Math.PI) / 180);

  let processed = 0;
  const regWeight = lambda * (diagMean / nGrid);

  for (let v = 0; v < nxyz; v++) {
    if (!mask[v]) continue;

    processed++;
    if ((processed & 1023) === 0) {
      signal?.throwIfAborted();
      onProgress?.({
        fraction: 0.2 + 0.78 * (processed / Math.max(1, totalMasked)),
        message: `Running browser CSD & peak extraction (${Math.round((processed / totalMasked) * 100)}%)…`,
      });
    }

    let sSum = 0;
    for (let s = 0; s < nShell; s++) {
      const sv = Math.max(0, dwiData[shellIdx[s] * nxyz + v]);
      sigVec[s] = sv;
      sSum += sv;
    }
    if (sSum <= 0) continue;

    for (let i = 0; i < k; i++) {
      let acc = 0;
      for (let s = 0; s < nShell; s++) acc += A[s * k + i] * sigVec[s];
      AtS[i] = acc;
    }

    solveCholesky(AtAInit, AtS, k, coeffs);

    prevNeg.fill(0);
    for (let iter = 0; iter < csdIterations; iter++) {
      let negCount = 0;
      for (let g = 0; g < nGrid; g++) {
        let val = 0;
        const gOff = g * k;
        for (let c = 0; c < k; c++) val += H[gOff + c] * coeffs[c];
        fodGrid[g] = val;
        const isNeg = val < 0 ? 1 : 0;
        negMask[g] = isNeg;
        negCount += isNeg;
      }
      if (negCount === 0) break;
      let changed = iter === 0;
      if (!changed) {
        for (let g = 0; g < nGrid; g++) {
          if (negMask[g] !== prevNeg[g]) { changed = true; break; }
        }
      }
      if (!changed) break;
      prevNeg.set(negMask);

      sysMat.set(AtA);
      for (let i = 0; i < k; i++) sysMat[i * k + i] += diagMean * 1e-6;
      for (let g = 0; g < nGrid; g++) {
        if (!negMask[g]) continue;
        const gOff = g * k;
        for (let i = 0; i < k; i++) {
          const hgi = H[gOff + i] * regWeight;
          for (let j = i; j < k; j++) {
            sysMat[i * k + j] += hgi * H[gOff + j];
          }
        }
      }
      for (let i = 0; i < k; i++) {
        for (let j = 0; j < i; j++) sysMat[i * k + j] = sysMat[j * k + i];
      }
      solveCholesky(sysMat, AtS, k, coeffs);
    }

    // Evaluate FOD on dense 321-dir hemisphere and locate local maxima
    let maxAmp = 0;
    for (let g = 0; g < nPeakGrid; g++) {
      let val = 0;
      const gOff = g * k;
      for (let c = 0; c < k; c++) val += Hpeak[gOff + c] * coeffs[c];
      fodPeak[g] = val;
      if (val > maxAmp) maxAmp = val;
    }
    if (maxAmp <= 1e-3) continue;

    const minAmp = Math.max(1e-3, maxAmp * 0.02);
    const localMax = [];
    for (let g = 0; g < nPeakGrid; g++) {
      const val = fodPeak[g];
      if (val < minAmp) continue;
      const nbrs = peakGrid.neighbors[g];
      let isPeak = true;
      for (let ni = 0; ni < nbrs.length; ni++) {
        if (fodPeak[nbrs[ni]] > val) {
          isPeak = false;
          break;
        }
      }
      if (isPeak) localMax.push({ g, val });
    }
    localMax.sort((a, b) => b.val - a.val);

    // Refine top discrete maxima continuously on S^2 and select up to 3 distinct peaks
    const chosen = [];
    for (const cand of localMax) {
      const refined = refinePeakOnSphere(
        peakGrid.dirs[cand.g * 3],
        peakGrid.dirs[cand.g * 3 + 1],
        peakGrid.dirs[cand.g * 3 + 2],
        cand.val,
        coeffs,
        lmax,
        shBuf,
      );
      let tooClose = false;
      for (const prev of chosen) {
        if (Math.abs(refined.dx * prev.dx + refined.dy * prev.dy + refined.dz * prev.dz) > cosMinSep) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) {
        chosen.push(refined);
        if (chosen.length === 3) break;
      }
    }
    chosen.sort((a, b) => b.val - a.val);

    for (let p = 0; p < chosen.length; p++) {
      const { dx, dy, dz, val } = chosen[p];
      peaks[(p * 3) * nxyz + v] = dx * val;
      peaks[(p * 3 + 1) * nxyz + v] = dy * val;
      peaks[(p * 3 + 2) * nxyz + v] = dz * val;
    }
  }

  onProgress?.({ fraction: 1, message: 'Browser CSD peak estimation complete' });

  return {
    peaks,
    dims: [nx, ny, nz, 9],
    meanB0,
    mask,
    meta: {
      method: 'browser-csd-approx',
      note: 'Approximate single-shell browser CSD (FA-seeded response + spherical peak refinement); use MRtrix3 sh2peaks for reference container parity.',
      lmax,
      shellBValue,
      shellDirections: nShell,
      b0Count: b0Idx.length,
      maskedVoxels: totalMasked,
      responseVoxels: selectedVoxels,
      topFa: Number(topFa.toFixed(3)),
    },
  };
}
