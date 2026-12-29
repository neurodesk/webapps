// 4x4 homogeneous RAS matrix helpers for Greedy rigid/affine transforms.
// Greedy convention: matrix M from register(fixed=F, moving=M_img) maps physical
// RAS points in F to physical RAS points in M_img: p_moving = M * p_fixed.

/** Parse Greedy's 4x4 whitespace-separated RAS matrix text. */
export function parseGreedyMatrix(text) {
  const rows = String(text)
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/).map(Number));
  if (rows.length !== 4 || rows.some((row) => row.length !== 4 || !row.every(Number.isFinite))) {
    throw new Error('Invalid Greedy 4x4 transform matrix.');
  }
  return rows;
}

/** Serialize a 4x4 numeric matrix back to Greedy's RAS matrix text. */
export function formatGreedyMatrix(m) {
  if (!Array.isArray(m) || m.length !== 4 || m.some((r) => !Array.isArray(r) || r.length !== 4 || !r.every(Number.isFinite))) {
    throw new Error('Matrix must be a finite 4x4 array.');
  }
  return `${m.map((row) => row.map((v) => (Object.is(v, -0) ? 0 : v)).join(' ')).join('\n')}\n`;
}

/** Standard 4x4 matrix multiplication A * B. */
export function multiplyMat4(A, B) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      out[r][c] = A[r][0] * B[0][c] + A[r][1] * B[1][c] + A[r][2] * B[2][c] + A[r][3] * B[3][c];
    }
  }
  return out;
}

/** Determinant of the upper-left 3x3 linear block. */
export function determinant3(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

/** Invert a 4x4 affine matrix whose last row is [0, 0, 0, 1]. */
export function invertAffineMat4(m) {
  const [[a, b, c, tx], [d, e, f, ty], [g, h, i, tz]] = m;
  const cofactors = [
    [e * i - f * h, c * h - b * i, b * f - c * e],
    [f * g - d * i, a * i - c * g, c * d - a * f],
    [d * h - e * g, b * g - a * h, a * e - b * d],
  ];
  const det = a * cofactors[0][0] + b * cofactors[1][0] + c * cofactors[2][0];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    throw new Error('Transform matrix is singular and cannot be inverted.');
  }
  const inv = cofactors.map((row) => row.map((v) => v / det));
  const invT = inv.map((row) => -(row[0] * tx + row[1] * ty + row[2] * tz));
  return [
    [inv[0][0], inv[0][1], inv[0][2], invT[0]],
    [inv[1][0], inv[1][1], inv[1][2], invT[1]],
    [inv[2][0], inv[2][1], inv[2][2], invT[2]],
    [0, 0, 0, 1],
  ];
}

/** Invert a Greedy RAS matrix string. */
export function invertGreedyMatrix(text) {
  return formatGreedyMatrix(invertAffineMat4(parseGreedyMatrix(text)));
}

/**
 * Compose center->moving and atlas->center into a single atlas->moving transform
 * so every secondary sequence is interpolated once onto SRI24:
 *   p_moving = M_center_to_moving * (M_atlas_to_center * p_atlas).
 */
export function composeAtlasToMoving(centerToMovingText, atlasToCenterText) {
  const mCenterToMoving = parseGreedyMatrix(centerToMovingText);
  const mAtlasToCenter = parseGreedyMatrix(atlasToCenterText);
  return formatGreedyMatrix(multiplyMat4(mCenterToMoving, mAtlasToCenter));
}

/** Rotation angle in degrees of a rigid 4x4 matrix. */
export function rigidRotationDegrees(textOrMat) {
  const m = typeof textOrMat === 'string' ? parseGreedyMatrix(textOrMat) : textOrMat;
  const trace = m[0][0] + m[1][1] + m[2][2];
  const cosTheta = Math.max(-1, Math.min(1, (trace - 1) / 2));
  return (Math.acos(cosTheta) * 180) / Math.PI;
}

/** Translation magnitude in mm of a 4x4 matrix. */
export function translationNormMm(textOrMat) {
  const m = typeof textOrMat === 'string' ? parseGreedyMatrix(textOrMat) : textOrMat;
  return Math.hypot(m[0][3], m[1][3], m[2][3]);
}

/** Apply a 4x4 affine to a 3D point [x, y, z]. */
export function applyAffinePoint(m, x, y, z) {
  return [
    m[0][0] * x + m[0][1] * y + m[0][2] * z + m[0][3],
    m[1][0] * x + m[1][1] * y + m[1][2] * z + m[1][3],
    m[2][0] * x + m[2][1] * y + m[2][2] * z + m[2][3],
  ];
}

/** Build a pure translation Greedy RAS matrix mapping p_fixed -> p_fixed + delta. */
export function translationGreedyMatrix(dx, dy, dz) {
  return formatGreedyMatrix([
    [1, 0, 0, dx],
    [0, 1, 0, dy],
    [0, 0, 1, dz],
    [0, 0, 0, 1],
  ]);
}

/**
 * Verify a rigid transform is finite and orientation-preserving (det(R) > 0, no L-R flip).
 */
export function assertProperRigidMatrix(text, label = 'registration') {
  const m = parseGreedyMatrix(text);
  const det = determinant3(m);
  if (!Number.isFinite(det) || Math.abs(det - 1) > 1e-2) {
    throw new Error(`Invalid ${label} rigid transform (det=${det}).`);
  }
  return m;
}
