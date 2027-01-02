// Pure NIfTI-1/NIfTI-2 affine, quaternion, spatial unit, and canonical RAS orientation math.
// Zero DOM, zero external dependencies.

export const SPATIAL_UNIT_MM = Object.freeze({
  0: 1,
  1: 1000,
  2: 1,
  3: 0.001,
});

export function spatialUnitScaleMm(xyztUnits = 2) {
  const code = (xyztUnits ?? 2) & 0x07;
  return SPATIAL_UNIT_MM[code] ?? 1;
}

const FLOAT32_EPS = 2 ** -23; // 1.1920928955078125e-7 (np.finfo(np.float32).eps)
export const NIFTI1_QUATERNION_THRESHOLD = -3 * FLOAT32_EPS;
export const NIFTI2_QUATERNION_THRESHOLD = -3 * Number.EPSILON;

const VELTKAMP_SPLIT = 2 ** 27 + 1;

function twoProd(a, b) {
  const p = a * b;
  const ca = VELTKAMP_SPLIT * a;
  const aHi = ca - (ca - a);
  const aLo = a - aHi;
  const cb = VELTKAMP_SPLIT * b;
  const bHi = cb - (cb - b);
  const bLo = b - bHi;
  const err = ((aHi * bHi - p) + aHi * bLo + aLo * bHi) + aLo * bLo;
  return [p, err];
}

function twoSum(a, b) {
  const s = a + b;
  const v = s - a;
  const err = (a - (s - v)) + (b - v);
  return [s, err];
}

/**
 * Compute 1.0 - (b*b + c*c + d*d) using exact Shewchuk/Dekker error-free
 * transformations so near-180 deg NIfTI-2 boundaries match NiBabel's MAX_FLOAT
 * (longdouble) fillpositive calculation without float64 cancellation error.
 */
function exactQuaternionW2(b, c, d) {
  if (!Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) {
    return Number.NaN;
  }
  if (Math.abs(b) > 2 || Math.abs(c) > 2 || Math.abs(d) > 2) {
    return 1.0 - (b * b + c * c + d * d);
  }
  const terms = [1.0];
  for (const x of [b, c, d]) {
    if (x === 0) continue;
    const [p, err] = twoProd(x, x);
    terms.push(-p, -err);
  }
  let expansion = [0];
  for (const term of terms) {
    let q = term;
    const next = [];
    for (let i = 0; i < expansion.length; i += 1) {
      const [hi, lo] = twoSum(q, expansion[i]);
      if (lo !== 0) next.push(lo);
      q = hi;
    }
    if (q !== 0 || next.length === 0) next.push(q);
    expansion = next;
  }
  return expansion.reduce((acc, v) => acc + v, 0);
}

function isFlat16(affine) {
  return affine && typeof affine.length === 'number' && affine.length === 16 && typeof affine[0] === 'number';
}

function getEntry(affine, r, c) {
  return isFlat16(affine) ? affine[r * 4 + c] : affine[r][c];
}

/** Determinant of the 3x3 linear block of a 4x4 (row-of-arrays or flat-16) affine. */
export function affineDeterminant3(affine) {
  if (isFlat16(affine)) {
    const a = affine[0];
    const b = affine[1];
    const c = affine[2];
    const d = affine[4];
    const e = affine[5];
    const f = affine[6];
    const g = affine[8];
    const h = affine[9];
    const i = affine[10];
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  }
  const [[a, b, c], [d, e, f], [g, h, i]] = affine;
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

/** Extract physical voxel spacing from the column norms of a 4x4 affine. */
export function spacingFromAffine(affine) {
  if (isFlat16(affine)) {
    return [
      Math.hypot(affine[0], affine[4], affine[8]),
      Math.hypot(affine[1], affine[5], affine[9]),
      Math.hypot(affine[2], affine[6], affine[10]),
    ];
  }
  return [
    Math.hypot(affine[0][0], affine[1][0], affine[2][0]),
    Math.hypot(affine[0][1], affine[1][1], affine[2][1]),
    Math.hypot(affine[0][2], affine[1][2], affine[2][2]),
  ];
}

/** Exact physical voxel volume in mm^3 from the spatial 3x3 affine determinant, honouring xyzt_units. */
export function computeVoxelVolumeMm3(affine, xyztUnits = 2) {
  const scale = spatialUnitScaleMm(xyztUnits);
  const det = Math.abs(affineDeterminant3(affine));
  if (!Number.isFinite(det) || det <= 0) {
    throw new Error('Invalid NIfTI affine: spatial determinant must be finite and non-zero.');
  }
  return det * scale * scale * scale;
}

/** Invert a 4x4 row-of-arrays affine matrix (bottom row [0, 0, 0, 1]). Returns null if singular when `throwOnSingular` is false. */
export function invertAffine4x4(m, { throwOnSingular = true, eps = 1e-12 } = {}) {
  const a00 = m[0][0];
  const a01 = m[0][1];
  const a02 = m[0][2];
  const tx = m[0][3];
  const a10 = m[1][0];
  const a11 = m[1][1];
  const a12 = m[1][2];
  const ty = m[1][3];
  const a20 = m[2][0];
  const a21 = m[2][1];
  const a22 = m[2][2];
  const tz = m[2][3];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < eps) {
    if (!throwOnSingular) return null;
    throw new Error('Singular NIfTI affine matrix cannot be inverted.');
  }
  const invDet = 1 / det;
  const r00 = c00 * invDet;
  const r01 = c10 * invDet;
  const r02 = c20 * invDet;
  const r10 = c01 * invDet;
  const r11 = c11 * invDet;
  const r12 = c21 * invDet;
  const r20 = c02 * invDet;
  const r21 = c12 * invDet;
  const r22 = c22 * invDet;

  return [
    [r00, r01, r02, -(r00 * tx + r01 * ty + r02 * tz)],
    [r10, r11, r12, -(r10 * tx + r11 * ty + r12 * tz)],
    [r20, r21, r22, -(r20 * tx + r21 * ty + r22 * tz)],
    [0, 0, 0, 1],
  ];
}

/** Invert a flat 16-element row-major affine matrix. */
export function invertFlatAffine4x4(m, { throwOnSingular = true, eps = 1e-12 } = {}) {
  const rows = [
    [m[0], m[1], m[2], m[3]],
    [m[4], m[5], m[6], m[7]],
    [m[8], m[9], m[10], m[11]],
    [0, 0, 0, 1],
  ];
  const inv = invertAffine4x4(rows, { throwOnSingular, eps });
  if (!inv) return null;
  return [
    inv[0][0], inv[0][1], inv[0][2], inv[0][3],
    inv[1][0], inv[1][1], inv[1][2], inv[1][3],
    inv[2][0], inv[2][1], inv[2][2], inv[2][3],
    0, 0, 0, 1,
  ];
}

/** Multiply two 4x4 row-of-arrays affine matrices. */
export function multiplyAffine4x4(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r][c] =
        a[r][0] * b[0][c]
        + a[r][1] * b[1][c]
        + a[r][2] * b[2][c]
        + a[r][3] * (c === 3 ? 1 : 0);
    }
  }
  return out;
}

/** Multiply two flat 16-element row-major 4x4 matrices. */
export function multiplyFlatAffine4x4(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r * 4 + c] =
        a[r * 4 + 0] * b[0 * 4 + c]
        + a[r * 4 + 1] * b[1 * 4 + c]
        + a[r * 4 + 2] * b[2 * 4 + c]
        + a[r * 4 + 3] * b[3 * 4 + c];
    }
  }
  return out;
}

/** Transform a 3D voxel point (x, y, z) through a 4x4 row-of-arrays affine. */
export function applyAffinePoint(affine, x, y, z) {
  return [
    affine[0][0] * x + affine[0][1] * y + affine[0][2] * z + affine[0][3],
    affine[1][0] * x + affine[1][1] * y + affine[1][2] * z + affine[1][3],
    affine[2][0] * x + affine[2][1] * y + affine[2][2] * z + affine[2][3],
  ];
}

/**
 * Whether the 3x3 linear part of an affine has positive finite column norms and
 * pairwise orthonormal direction columns within `tol` (matching ITK 5.3+ NiftiImageIO).
 */
export function isOrthonormalAffine(affine, tol = 1e-4) {
  const norms = spacingFromAffine(affine);
  if (norms.some((n) => !Number.isFinite(n) || n <= 0)) return false;
  const cols = [0, 1, 2].map((c) => [
    getEntry(affine, 0, c) / norms[c],
    getEntry(affine, 1, c) / norms[c],
    getEntry(affine, 2, c) / norms[c],
  ]);
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const dot = cols[i][0] * cols[j][0] + cols[i][1] * cols[j][1] + cols[i][2] * cols[j][2];
      if (!Number.isFinite(dot) || Math.abs(dot - (i === j ? 1 : 0)) > tol) return false;
    }
  }
  return true;
}

/** Maximum off-diagonal cosine magnitude between column vectors of a 3x3 or 4x4 affine. */
export function maxAffineShearCosine(affine) {
  if (!affine || (!isFlat16(affine) && affine.length < 3)) return 0;
  const norms = spacingFromAffine(affine);
  let maxCos = 0;
  for (let i = 0; i < 3; i += 1) {
    for (let j = i + 1; j < 3; j += 1) {
      if (norms[i] <= 0 || norms[j] <= 0) continue;
      const dot =
        getEntry(affine, 0, i) * getEntry(affine, 0, j)
        + getEntry(affine, 1, i) * getEntry(affine, 1, j)
        + getEntry(affine, 2, i) * getEntry(affine, 2, j);
      const cos = Math.abs(dot) / (norms[i] * norms[j]);
      if (cos > maxCos) maxCos = cos;
    }
  }
  return maxCos;
}

/**
 * Compute NiBabel-exact qform 4x4 affine from header fields, matching
 * nibabel 5.3.3 Nifti1Header / Nifti2Header fillpositive + quat2mat.
 */
export function computeQformAffine({
  pixdim0,
  pixDims,
  quaternB,
  quaternC,
  quaternD,
  qoffsetX,
  qoffsetY,
  qoffsetZ,
  version = 1,
}) {
  const qfac = pixdim0 < 0 ? -1 : 1;
  const b = quaternB;
  const c = quaternC;
  const d = quaternD;
  const w2Thresh = Math.abs(
    version === 2 ? NIFTI2_QUATERNION_THRESHOLD : NIFTI1_QUATERNION_THRESHOLD,
  );
  const w2 = exactQuaternionW2(b, c, d);
  if (!Number.isFinite(w2)) {
    throw new Error('Invalid NIfTI quaternion in qform.');
  }
  let a;
  if (Math.abs(w2) < w2Thresh) {
    a = 0;
  } else if (w2 < 0) {
    throw new Error('Invalid NIfTI quaternion in qform.');
  } else {
    a = Math.sqrt(w2);
  }

  // Exact nibabel.quaternions.quat2mat([a, b, c, d]) without mutating (b, c, d).
  const nq = a * a + b * b + c * c + d * d;
  let r00 = 1;
  let r01 = 0;
  let r02 = 0;
  let r10 = 0;
  let r11 = 1;
  let r12 = 0;
  let r20 = 0;
  let r21 = 0;
  let r22 = 1;
  if (nq >= Number.EPSILON) {
    const s = 2.0 / nq;
    const x = b * s;
    const y = c * s;
    const zVal = d * s;
    const ax = a * x;
    const ay = a * y;
    const az = a * zVal;
    const bx = b * x;
    const by = b * y;
    const bz = b * zVal;
    const cy = c * y;
    const cz = c * zVal;
    const dzVal = d * zVal;
    r00 = 1.0 - (cy + dzVal);
    r01 = by - az;
    r02 = bz + ay;
    r10 = by + az;
    r11 = 1.0 - (bx + dzVal);
    r12 = cz - ax;
    r20 = bz - ay;
    r21 = cz + ax;
    r22 = 1.0 - (bx + cy);
  }

  const dx = pixDims[0];
  const dy = pixDims[1];
  const dz = pixDims[2] * qfac;
  const z = (v) => (v === 0 ? 0 : v);
  return [
    [z(r00 * dx), z(r01 * dy), z(r02 * dz), z(qoffsetX)],
    [z(r10 * dx), z(r11 * dy), z(r12 * dz), z(qoffsetY)],
    [z(r20 * dx), z(r21 * dy), z(r22 * dz), z(qoffsetZ)],
    [0, 0, 0, 1],
  ];
}

/** Convenience wrapper accepting `(quatern, qoffset, pixdim)` arrays (pixdim[0..3]). */
export function quaternionToAffine(quatern, qoffset, pixdim, version = 1) {
  return computeQformAffine({
    pixdim0: pixdim[0],
    pixDims: [pixdim[1], pixdim[2], pixdim[3]],
    quaternB: quatern[0],
    quaternC: quatern[1],
    quaternD: quatern[2],
    qoffsetX: qoffset[0],
    qoffsetY: qoffset[1],
    qoffsetZ: qoffset[2],
    version,
  });
}

/**
 * Standard NIfTI-1 nifti_mat44_to_quatern decomposition for a 4x4 (row-of-arrays or flat-16) affine.
 * Pass `{ reorthogonalize: true }` to apply Gram-Schmidt orthogonalization in case of slight shear.
 */
export function affineToQuaternion(affine, { reorthogonalize = false } = {}) {
  let r11 = getEntry(affine, 0, 0);
  let r12 = getEntry(affine, 0, 1);
  let r13 = getEntry(affine, 0, 2);
  let r21 = getEntry(affine, 1, 0);
  let r22 = getEntry(affine, 1, 1);
  let r23 = getEntry(affine, 1, 2);
  let r31 = getEntry(affine, 2, 0);
  let r32 = getEntry(affine, 2, 1);
  let r33 = getEntry(affine, 2, 2);

  const dx = Math.hypot(r11, r21, r31) || 1;
  const dy = Math.hypot(r12, r22, r32) || 1;
  const dz = Math.hypot(r13, r23, r33) || 1;
  r11 /= dx;
  r21 /= dx;
  r31 /= dx;
  r12 /= dy;
  r22 /= dy;
  r32 /= dy;
  r13 /= dz;
  r23 /= dz;
  r33 /= dz;

  const det =
    r11 * (r22 * r33 - r23 * r32)
    - r12 * (r21 * r33 - r23 * r31)
    + r13 * (r21 * r32 - r22 * r31);
  const qfac = det >= 0 ? 1 : -1;
  if (qfac < 0) {
    r13 = -r13;
    r23 = -r23;
    r33 = -r33;
  }

  if (reorthogonalize) {
    const dot12 = r11 * r12 + r21 * r22 + r31 * r32;
    r12 -= dot12 * r11;
    r22 -= dot12 * r21;
    r32 -= dot12 * r31;
    const n2 = Math.hypot(r12, r22, r32) || 1;
    r12 /= n2;
    r22 /= n2;
    r32 /= n2;
    r13 = r21 * r32 - r31 * r22;
    r23 = r31 * r12 - r11 * r32;
    r33 = r11 * r22 - r21 * r12;
  }

  let a = r11 + r22 + r33 + 1;
  let b;
  let c;
  let d;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = 0.25 * (r32 - r23) / a;
    c = 0.25 * (r13 - r31) / a;
    d = 0.25 * (r21 - r12) / a;
  } else {
    const xd = 1 + r11 - (r22 + r33);
    const yd = 1 + r22 - (r11 + r33);
    const zd = 1 + r33 - (r11 + r22);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = 0.25 * (r12 + r21) / b;
      d = 0.25 * (r13 + r31) / b;
      a = 0.25 * (r32 - r23) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = 0.25 * (r12 + r21) / c;
      d = 0.25 * (r23 + r32) / c;
      a = 0.25 * (r13 - r31) / c;
    } else {
      d = 0.5 * Math.sqrt(Math.max(0, zd));
      b = 0.25 * (r13 + r31) / d;
      c = 0.25 * (r23 + r32) / d;
      a = 0.25 * (r21 - r12) / d;
    }
    if (a < 0) {
      b = -b;
      c = -c;
      d = -d;
    }
  }
  const qoffset = [getEntry(affine, 0, 3), getEntry(affine, 1, 3), getEntry(affine, 2, 3)];
  return {
    qfac,
    pixdim: [dx, dy, dz],
    zooms: [dx, dy, dz],
    quatern: [b, c, d],
    qoffset,
  };
}

/**
 * Compute NiBabel's fallback LAS-centered base affine when both sform_code and
 * qform_code are 0: diag(-abs(pixdim[1]), abs(pixdim[2]), abs(pixdim[3]))
 * centered at (dim - 1) / 2.
 */
export function computeFallbackAffine(dims, pixDims) {
  const dx = Math.abs(pixDims[0]) || 1;
  const dy = Math.abs(pixDims[1]) || 1;
  const dz = Math.abs(pixDims[2]) || 1;
  const cx = (dims[0] - 1) / 2;
  const cy = (dims[1] - 1) / 2;
  const cz = (dims[2] - 1) / 2;
  return [
    [-dx, 0, 0, dx * cx],
    [0, dy, 0, -dy * cy],
    [0, 0, dz, -dz * cz],
    [0, 0, 0, 1],
  ];
}

/** Maximum physical Euclidean distance across all 8 volume corners between two mm affines. */
export function maxCornerDiscrepancyMm(affineA, affineB, dims) {
  let maxDist = 0;
  for (let corner = 0; corner < 8; corner += 1) {
    const i = corner & 1 ? dims[0] - 1 : 0;
    const j = corner & 2 ? dims[1] - 1 : 0;
    const k = corner & 4 ? dims[2] - 1 : 0;
    const ax = affineA[0][0] * i + affineA[0][1] * j + affineA[0][2] * k + affineA[0][3];
    const ay = affineA[1][0] * i + affineA[1][1] * j + affineA[1][2] * k + affineA[1][3];
    const az = affineA[2][0] * i + affineA[2][1] * j + affineA[2][2] * k + affineA[2][3];
    const bx = affineB[0][0] * i + affineB[0][1] * j + affineB[0][2] * k + affineB[0][3];
    const by = affineB[1][0] * i + affineB[1][1] * j + affineB[1][2] * k + affineB[1][3];
    const bz = affineB[2][0] * i + affineB[2][1] * j + affineB[2][2] * k + affineB[2][3];
    const dist = Math.hypot(ax - bx, ay - by, az - bz);
    if (!Number.isFinite(dist)) return Infinity;
    if (dist > maxDist) maxDist = dist;
  }
  return maxDist;
}

/** Three-character anatomical orientation code (e.g. 'RAS', 'LPS') from a 4x4 affine. */
export function orientationCode(affine) {
  const pos = ['R', 'A', 'S'];
  const neg = ['L', 'P', 'I'];
  let code = '';
  for (let col = 0; col < 3; col += 1) {
    let bestRow = 0;
    let bestVal = Math.abs(getEntry(affine, 0, col));
    for (let row = 1; row < 3; row += 1) {
      const val = Math.abs(getEntry(affine, row, col));
      if (val > bestVal) {
        bestVal = val;
        bestRow = row;
      }
    }
    code += getEntry(affine, bestRow, col) >= 0 ? pos[bestRow] : neg[bestRow];
  }
  return code;
}

// Symmetric 3x3 Jacobi eigendecomposition: A = V * diag(d) * V^T (internal for polar decomposition).
function jacobiEigen3x3Sym(sym) {
  const A = sym.map((row) => [...row]);
  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let iter = 0; iter < 50; iter += 1) {
    let p = 0;
    let q = 1;
    let maxOff = Math.abs(A[0][1]);
    if (Math.abs(A[0][2]) > maxOff) {
      p = 0;
      q = 2;
      maxOff = Math.abs(A[0][2]);
    }
    if (Math.abs(A[1][2]) > maxOff) {
      p = 1;
      q = 2;
      maxOff = Math.abs(A[1][2]);
    }
    if (maxOff <= 1e-15) break;
    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;
    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = 0;
    A[q][p] = 0;
    for (let r = 0; r < 3; r += 1) {
      if (r !== p && r !== q) {
        const arp = A[r][p];
        const arq = A[r][q];
        A[r][p] = c * arp - s * arq;
        A[p][r] = A[r][p];
        A[r][q] = s * arp + c * arq;
        A[q][r] = A[r][q];
      }
      const vrp = V[r][p];
      const vrq = V[r][q];
      V[r][p] = c * vrp - s * vrq;
      V[r][q] = s * vrp + c * vrq;
    }
  }
  return { values: [A[0][0], A[1][1], A[2][2]], vectors: V };
}

/**
 * Finds the signed permutation aligning affine columns closest to canonical +R, +A, +S.
 * Exact port of nibabel.orientations.io_orientation (NiBabel >= 5.4): polar decomposition via SVD
 * followed by greedy axis assignment ordered strongest to weakest (stable on ties).
 */
export function canonicalOrientation(affine) {
  const zooms = spacingFromAffine(affine).map((s) => (s === 0 ? 1 : s));
  const RS = [0, 1, 2].map((row) => [0, 1, 2].map((col) => getEntry(affine, row, col) / zooms[col]));
  const G = [0, 1, 2].map((i) => [0, 1, 2].map((j) => RS[0][i] * RS[0][j] + RS[1][i] * RS[1][j] + RS[2][i] * RS[2][j]));
  const { values, vectors } = jacobiEigen3x3Sym(G);
  const singular = values.map((v) => Math.sqrt(Math.max(0, v)));
  const maxS = Math.max(...singular);
  const tol = maxS * 3 * Number.EPSILON;

  const R = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let k = 0; k < 3; k += 1) {
    if (singular[k] <= tol) continue;
    const invS = 1 / singular[k];
    const v0 = vectors[0][k];
    const v1 = vectors[1][k];
    const v2 = vectors[2][k];
    const p = [
      (RS[0][0] * v0 + RS[0][1] * v1 + RS[0][2] * v2) * invS,
      (RS[1][0] * v0 + RS[1][1] * v1 + RS[1][2] * v2) * invS,
      (RS[2][0] * v0 + RS[2][1] * v1 + RS[2][2] * v2) * invS,
    ];
    for (let r = 0; r < 3; r += 1) {
      R[r][0] += p[r] * v0;
      R[r][1] += p[r] * v1;
      R[r][2] += p[r] * v2;
    }
  }

  const colKey = [0, 1, 2].map((c) => Math.min(-(R[0][c] ** 2), -(R[1][c] ** 2), -(R[2][c] ** 2)));
  const inAxes = [0, 1, 2].sort((a, b) => (colKey[a] !== colKey[b] ? colKey[a] - colKey[b] : a - b));

  const invPerm = [0, 1, 2];
  const flip = [false, false, false];
  for (const inAx of inAxes) {
    let outAx = 0;
    let bestAbs = -1;
    for (let r = 0; r < 3; r += 1) {
      const a = Math.abs(R[r][inAx]);
      if (a > bestAbs) {
        bestAbs = a;
        outAx = r;
      }
    }
    if (bestAbs > 1e-8) {
      invPerm[outAx] = inAx;
      flip[outAx] = R[outAx][inAx] < 0;
      R[outAx][0] = 0;
      R[outAx][1] = 0;
      R[outAx][2] = 0;
    }
  }
  const identity = invPerm[0] === 0 && invPerm[1] === 1 && invPerm[2] === 2 && !flip[0] && !flip[1] && !flip[2];
  return { invPerm, flip, identity };
}

/**
 * Reorients a NIfTI volume (x fastest) into closest canonical RAS orientation,
 * matching nibabel.as_closest_canonical.
 */
export function asClosestCanonical(volume) {
  const { invPerm, flip, identity } = canonicalOrientation(volume.affine);
  if (identity) {
    return {
      volume: { data: volume.data, dims: [...volume.dims], affine: volume.affine.map((row) => [...row]) },
      orientation: { invPerm, flip, identity },
    };
  }
  const srcDims = volume.dims;
  const dstDims = [srcDims[invPerm[0]], srcDims[invPerm[1]], srcDims[invPerm[2]]];
  const [dx, dy, dz] = dstDims;
  const [sx, sy] = srcDims;
  const srcStrides = [1, sx, sx * sy];
  const out = new volume.data.constructor(volume.data.length);

  const axisStride = [srcStrides[invPerm[0]], srcStrides[invPerm[1]], srcStrides[invPerm[2]]];
  const axisStart = [
    flip[0] ? (dx - 1) * axisStride[0] : 0,
    flip[1] ? (dy - 1) * axisStride[1] : 0,
    flip[2] ? (dz - 1) * axisStride[2] : 0,
  ];
  const axisStep = [
    flip[0] ? -axisStride[0] : axisStride[0],
    flip[1] ? -axisStride[1] : axisStride[1],
    flip[2] ? -axisStride[2] : axisStride[2],
  ];

  let dstIdx = 0;
  for (let z = 0; z < dz; z += 1) {
    const baseZ = axisStart[2] + z * axisStep[2];
    for (let y = 0; y < dy; y += 1) {
      const baseZY = baseZ + axisStart[1] + y * axisStep[1];
      let srcIdx = baseZY + axisStart[0];
      const stepX = axisStep[0];
      for (let x = 0; x < dx; x += 1, dstIdx += 1, srcIdx += stepX) {
        out[dstIdx] = volume.data[srcIdx];
      }
    }
  }

  const affine = volume.affine.map((row) => [...row]);
  for (let r = 0; r < 3; r += 1) {
    let origin = volume.affine[r][3];
    for (let c = 0; c < 3; c += 1) {
      const origAxis = invPerm[c];
      const col = volume.affine[r][origAxis];
      if (flip[c]) {
        affine[r][c] = -col;
        origin += col * (dstDims[c] - 1);
      } else {
        affine[r][c] = col;
      }
    }
    affine[r][3] = origin;
  }

  return {
    volume: { data: out, dims: dstDims, affine },
    orientation: { invPerm, flip, identity },
  };
}

/**
 * Restores a canonical RAS volume back to the original input volume's voxel grid and orientation.
 */
export function undoCanonical(canonicalData, canonicalDims, origDims, orientation) {
  if (orientation.identity) return canonicalData;
  const { invPerm, flip } = orientation;
  const [dx, dy, dz] = canonicalDims;
  const [sx, sy] = origDims;
  const origStrides = [1, sx, sx * sy];
  const out = new canonicalData.constructor(canonicalData.length);

  const axisStride = [origStrides[invPerm[0]], origStrides[invPerm[1]], origStrides[invPerm[2]]];
  const axisStart = [
    flip[0] ? (dx - 1) * axisStride[0] : 0,
    flip[1] ? (dy - 1) * axisStride[1] : 0,
    flip[2] ? (dz - 1) * axisStride[2] : 0,
  ];
  const axisStep = [
    flip[0] ? -axisStride[0] : axisStride[0],
    flip[1] ? -axisStride[1] : axisStride[1],
    flip[2] ? -axisStride[2] : axisStride[2],
  ];

  let canIdx = 0;
  for (let z = 0; z < dz; z += 1) {
    const baseZ = axisStart[2] + z * axisStep[2];
    for (let y = 0; y < dy; y += 1) {
      const baseZY = baseZ + axisStart[1] + y * axisStep[1];
      let origIdx = baseZY + axisStart[0];
      const stepX = axisStep[0];
      for (let x = 0; x < dx; x += 1, canIdx += 1, origIdx += stepX) {
        out[origIdx] = canonicalData[canIdx];
      }
    }
  }
  return out;
}

const AXIS_ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/**
 * Which voxel axis runs along each of right, anterior and superior, and whether it
 * runs backwards (unit-direction matching).
 */
export function getOrientationTransform(affine) {
  const directions = [0, 1, 2].map((axis) => {
    const column = [getEntry(affine, 0, axis), getEntry(affine, 1, axis), getEntry(affine, 2, axis)];
    const length = Math.hypot(column[0], column[1], column[2]);
    return length > 0 ? column.map((value) => value / length) : column;
  });
  let perm = AXIS_ORDERS[0];
  let best = -1;
  for (const order of AXIS_ORDERS) {
    const agreement = Math.abs(directions[order[0]][0]) + Math.abs(directions[order[1]][1]) + Math.abs(directions[order[2]][2]);
    if (agreement > best + 1e-9) {
      best = agreement;
      perm = order;
    }
  }
  return { perm: [...perm], flip: perm.map((axis, world) => directions[axis][world] < 0) };
}

function assertDims3(dims) {
  if (!Array.isArray(dims) || dims.length !== 3 || dims.some((value) => !Number.isInteger(value) || value <= 0)) {
    throw new Error('dims must be [nx, ny, nz] positive integers');
  }
}

export function orientToRAS(data, dims, perm, flip, OutputCtor = data.constructor) {
  assertDims3(dims);
  const srcDims = [...dims];
  const dstDims = [srcDims[perm[0]], srcDims[perm[1]], srcDims[perm[2]]];
  const [dx, dy, dz] = dstDims;
  const result = new OutputCtor(dx * dy * dz);
  for (let z = 0; z < dz; z += 1) {
    for (let y = 0; y < dy; y += 1) {
      for (let x = 0; x < dx; x += 1) {
        const coords = [x, y, z];
        const src = [0, 0, 0];
        for (let axis = 0; axis < 3; axis += 1) {
          src[perm[axis]] = flip[axis] ? dstDims[axis] - 1 - coords[axis] : coords[axis];
        }
        result[x + y * dx + z * dx * dy] = data[src[0] + src[1] * dims[0] + src[2] * dims[0] * dims[1]];
      }
    }
  }
  return { data: result, dims: dstDims };
}

export function inverseOrient(data, dims, perm, flip, originalDims, OutputCtor = data.constructor) {
  assertDims3(dims);
  assertDims3(originalDims);
  const result = new OutputCtor(originalDims[0] * originalDims[1] * originalDims[2]);
  const [dx, dy, dz] = dims;
  for (let z = 0; z < dz; z += 1) {
    for (let y = 0; y < dy; y += 1) {
      for (let x = 0; x < dx; x += 1) {
        const coords = [x, y, z];
        const dst = [0, 0, 0];
        for (let axis = 0; axis < 3; axis += 1) {
          dst[perm[axis]] = flip[axis] ? dims[axis] - 1 - coords[axis] : coords[axis];
        }
        result[dst[0] + dst[1] * originalDims[0] + dst[2] * originalDims[0] * originalDims[1]] = data[x + y * dx + z * dx * dy];
      }
    }
  }
  return result;
}

function closeEnough(a, b) {
  return Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a));
}

/**
 * Check whether src and dst share the exact same physical voxel centres up to
 * an axis permutation and/or axis flip. Returns null when grids differ.
 */
export function matchAxisReorientation(srcDims, srcAffine, dstDims, dstAffine) {
  let exactIdentity = srcDims[0] === dstDims[0] && srcDims[1] === dstDims[1] && srcDims[2] === dstDims[2];
  if (exactIdentity) {
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        if (!closeEnough(srcAffine[r][c], dstAffine[r][c])) {
          exactIdentity = false;
          break;
        }
      }
      if (!exactIdentity) break;
    }
  }
  if (exactIdentity) {
    return { identity: true, perm: [0, 1, 2], sign: [1, 1, 1], description: '' };
  }

  const invSrc = invertAffine4x4(srcAffine, { throwOnSingular: false });
  if (!invSrc) return null;
  const m = multiplyAffine4x4(invSrc, dstAffine);

  const perm = [-1, -1, -1];
  const sign = [0, 0, 0];
  const usedRows = new Set();

  for (let col = 0; col < 3; col += 1) {
    let bestRow = -1;
    let bestAbs = 0;
    for (let row = 0; row < 3; row += 1) {
      const val = Math.abs(m[row][col]);
      if (val > bestAbs) {
        bestAbs = val;
        bestRow = row;
      }
    }
    if (bestRow < 0 || usedRows.has(bestRow) || Math.abs(bestAbs - 1) > 1e-3) return null;
    for (let row = 0; row < 3; row += 1) {
      if (row !== bestRow && Math.abs(m[row][col]) > 1e-3) return null;
    }
    usedRows.add(bestRow);
    perm[col] = bestRow;
    sign[col] = m[bestRow][col] > 0 ? 1 : -1;
    if (srcDims[bestRow] !== dstDims[col]) return null;
    const expectedOffset = sign[col] > 0 ? 0 : srcDims[bestRow] - 1;
    if (Math.abs(m[bestRow][3] - expectedOffset) > 0.02) return null;
  }

  for (const dx of [0, dstDims[0] - 1]) {
    for (const dy of [0, dstDims[1] - 1]) {
      for (const dz of [0, dstDims[2] - 1]) {
        const d = [dx, dy, dz];
        const s = [0, 0, 0];
        for (let c = 0; c < 3; c += 1) {
          const r = perm[c];
          s[r] = sign[c] > 0 ? d[c] : srcDims[r] - 1 - d[c];
        }
        const pa = applyAffinePoint(srcAffine, s[0], s[1], s[2]);
        const pb = applyAffinePoint(dstAffine, dx, dy, dz);
        if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]) > 0.05) {
          return null;
        }
      }
    }
  }

  const fromCode = orientationCode(srcAffine);
  const toCode = orientationCode(dstAffine);
  const description = fromCode !== toCode ? `${fromCode} to ${toCode}` : 'axis order';
  return { identity: false, perm, sign, description };
}
