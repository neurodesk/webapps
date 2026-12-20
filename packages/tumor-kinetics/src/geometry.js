/**
 * Physical-space affine geometry helpers for longitudinal tumor analysis.
 *
 * All calculations operate on the full 4x4 (or 3x3 linear) RAS affine in mm so
 * anisotropic, oblique, permuted, flipped, and sheared grids are handled
 * without assuming diagonal voxel spacing or fixed axis order.
 */

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

/**
 * Normalize an affine provided as either a 4x4 nested array or flat 16-element
 * row-major array into 4 rows of 4 finite numbers.
 */
export function normalizeAffine(affine) {
  if (!affine) {
    throw new Error('Physical measurements require a coded 4x4 NIfTI affine in mm.');
  }
  let rows;
  if (Array.isArray(affine) && affine.length === 4 && Array.isArray(affine[0])) {
    rows = affine.map((r) => [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])]);
  } else if (
    (Array.isArray(affine) || ArrayBuffer.isView(affine)) &&
    affine.length === 16
  ) {
    rows = [
      [Number(affine[0]), Number(affine[1]), Number(affine[2]), Number(affine[3])],
      [Number(affine[4]), Number(affine[5]), Number(affine[6]), Number(affine[7])],
      [Number(affine[8]), Number(affine[9]), Number(affine[10]), Number(affine[11])],
      [Number(affine[12]), Number(affine[13]), Number(affine[14]), Number(affine[15])],
    ];
  } else {
    throw new Error('Affine must be a 4x4 nested array or 16-element row-major array.');
  }
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      if (!Number.isFinite(rows[r][c])) {
        throw new Error('Affine contains non-finite entries.');
      }
    }
  }
  return rows;
}

/**
 * Determinant of the upper-left 3x3 linear matrix of a 4x4 affine.
 */
export function det3(rows) {
  const a = rows[0];
  const b = rows[1];
  const c = rows[2];
  return (
    a[0] * (b[1] * c[2] - b[2] * c[1]) -
    a[1] * (b[0] * c[2] - b[2] * c[0]) +
    a[2] * (b[0] * c[1] - b[1] * c[0])
  );
}

/**
 * Map a continuous voxel coordinate (i, j, k) to physical RAS mm.
 */
export function voxelToWorld(rows, i, j, k) {
  return [
    rows[0][0] * i + rows[0][1] * j + rows[0][2] * k + rows[0][3],
    rows[1][0] * i + rows[1][1] * j + rows[1][2] * k + rows[1][3],
    rows[2][0] * i + rows[2][1] * j + rows[2][2] * k + rows[2][3],
  ];
}

/**
 * Inspect physical grid geometry:
 * - voxelVolumeMm3 = |det(A_3x3)|
 * - axialAxis selected by slice plane normal n_k = (a_i x a_j) / ||a_i x a_j||
 *   maximizing |n_k[2]| (World-Z / Superior-Inferior), breaking ties 2 > 1 > 0.
 * - sliceSeparationMm = |det(A_3x3)| / ||a_i x a_j|| (exact under shear).
 * - orthonormal in-plane basis (e0, e1) mapping in-plane indices (u, v) to mm.
 */
export function analyzeGridGeometry(shape, affine) {
  if (!Array.isArray(shape) || shape.length !== 3) {
    throw new Error('Spatial shape must be [nx, ny, nz].');
  }
  const [nx, ny, nz] = shape.map((v) => Math.trunc(Number(v)));
  if (!(nx > 0 && ny > 0 && nz > 0)) {
    throw new Error('Spatial dimensions must be positive integers.');
  }

  const rows = normalizeAffine(affine);
  const cols = [
    [rows[0][0], rows[1][0], rows[2][0]],
    [rows[0][1], rows[1][1], rows[2][1]],
    [rows[0][2], rows[1][2], rows[2][2]],
  ];
  const det = det3(rows);
  const voxelVolumeMm3 = Math.abs(det);
  if (!(voxelVolumeMm3 > 0)) {
    throw new Error('Affine 3x3 linear matrix is singular (zero voxel volume).');
  }

  const candidates = [
    { sliceAxis: 2, inPlane: [0, 1] },
    { sliceAxis: 1, inPlane: [0, 2] },
    { sliceAxis: 0, inPlane: [1, 2] },
  ].map(({ sliceAxis, inPlane }) => {
    const a0 = cols[inPlane[0]];
    const a1 = cols[inPlane[1]];
    const cr = cross3(a0, a1);
    const crNorm = norm3(cr);
    const normalZ = crNorm > 0 ? Math.abs(cr[2]) / crNorm : 0;
    const separationMm = crNorm > 0 ? voxelVolumeMm3 / crNorm : 0;
    return { sliceAxis, inPlane, crNorm, normalZ, separationMm };
  });

  // Sort by normalZ descending; break exact ties deterministically 2 > 1 > 0
  const sorted = [...candidates].sort((a, b) => {
    const diff = b.normalZ - a.normalZ;
    if (Math.abs(diff) > 1e-12) return diff;
    return b.sliceAxis - a.sliceAxis;
  });

  const best = sorted[0];
  const second = sorted[1];
  const obliqueTie = Math.abs(best.normalZ - second.normalZ) < 1e-6;

  const a0 = cols[best.inPlane[0]];
  const a1 = cols[best.inPlane[1]];
  const a0Norm = norm3(a0);
  const a1Norm = norm3(a1);
  const e0 = [a0[0] / a0Norm, a0[1] / a0Norm, a0[2] / a0Norm];
  const proj = dot3(a1, e0);
  const a1Perp = [
    a1[0] - proj * e0[0],
    a1[1] - proj * e0[1],
    a1[2] - proj * e0[2],
  ];
  const a1PerpNorm = norm3(a1Perp);
  const e1 = [
    a1Perp[0] / a1PerpNorm,
    a1Perp[1] / a1PerpNorm,
    a1Perp[2] / a1PerpNorm,
  ];

  // 2x2 mapping from in-plane voxel offsets (du, dv) -> physical 2D (x, y) in mm
  const m00 = dot3(a0, e0);
  const m01 = dot3(a1, e0);
  const m10 = dot3(a0, e1);
  const m11 = dot3(a1, e1);

  const columnSpacingsMm = [norm3(cols[0]), norm3(cols[1]), norm3(cols[2])];
  const inPlaneSpacingsMm = [a0Norm, a1Norm];
  const sliceSeparationMm = best.separationMm;
  const maxAxisSpacingMm = Math.max(sliceSeparationMm, a0Norm, a1Norm);
  const thickSliceWarning = sliceSeparationMm > 5.0 || maxAxisSpacingMm > 5.0;

  return {
    shape: [nx, ny, nz],
    affine: rows,
    det,
    voxelVolumeMm3,
    voxelVolumeMl: voxelVolumeMm3 / 1000,
    axialAxis: best.sliceAxis,
    inPlaneAxes: best.inPlane,
    axialNormalZ: best.normalZ,
    obliqueTie,
    sliceSeparationMm,
    inPlaneSpacingsMm,
    columnSpacingsMm,
    thickSliceWarning,
    planeBasis: { m00, m01, m10, m11 },
  };
}
