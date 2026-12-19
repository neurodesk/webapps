export const LABEL_CONVENTIONS = {
  standard_lv: { myo: 1, lv: 2, rv: 3 },
  acdc: { rv: 1, myo: 2, lv: 3 },
  mnms: { lv: 1, myo: 2, rv: 3 },
};

export function resolveLabels(options = {}) {
  const convention = options.labelConvention ?? "standard_lv";
  if (convention !== "custom") {
    const preset = LABEL_CONVENTIONS[convention];
    if (!preset) {
      throw new Error(`Unsupported label convention "${convention}".`);
    }
    return { convention, ...preset };
  }
  const lv = Number(options.lvLabel);
  const myo = options.myoLabel === undefined || options.myoLabel === "" ? 0 : Number(options.myoLabel);
  const rv = options.rvLabel === undefined || options.rvLabel === "" ? 0 : Number(options.rvLabel);
  if (!Number.isInteger(lv) || lv <= 0 || lv > 65535) {
    throw new Error("Custom LV blood-pool label must be a positive integer (1–65535).");
  }
  if (!Number.isInteger(myo) || myo < 0 || myo > 65535) {
    throw new Error("Custom myocardium label must be an integer (0–65535).");
  }
  if (!Number.isInteger(rv) || rv < 0 || rv > 65535) {
    throw new Error("Custom RV blood-pool label must be an integer (0–65535).");
  }
  if ((myo > 0 && myo === lv) || (rv > 0 && (rv === lv || (myo > 0 && rv === myo)))) {
    throw new Error("Custom LV, myocardium, and RV labels must be distinct.");
  }
  return { convention: "custom", lv, myo, rv };
}

function dot3(u, v) {
  return u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
}

function cross3(u, v) {
  return [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
}

function norm3(u) {
  return Math.hypot(u[0], u[1], u[2]);
}

function scale3(u, s) {
  return [u[0] * s, u[1] * s, u[2] * s];
}

export function parseGeometry(affine) {
  if (!Array.isArray(affine) || affine.length < 3 || affine.some((row) => !Array.isArray(row) || row.length < 4)) {
    throw new Error("A valid 4x4 physical NIfTI affine matrix is required.");
  }
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      if (!Number.isFinite(affine[r][c])) {
        throw new Error("Affine matrix contains non-finite entries.");
      }
    }
  }
  const a0 = [affine[0][0], affine[1][0], affine[2][0]];
  const a1 = [affine[0][1], affine[1][1], affine[2][1]];
  const a2 = [affine[0][2], affine[1][2], affine[2][2]];
  const origin = [affine[0][3], affine[1][3], affine[2][3]];

  const dxNorm = norm3(a0);
  const dyNorm = norm3(a1);
  const dzNorm = norm3(a2);
  const cross01 = cross3(a0, a1);
  const pixelAreaMm2 = norm3(cross01);
  const detSigned = dot3(cross01, a2);
  const voxelVolumeMm3 = Math.abs(detSigned);

  if (dxNorm < 1e-9 || dyNorm < 1e-9 || dzNorm < 1e-9 || pixelAreaMm2 < 1e-12 || voxelVolumeMm3 < 1e-12) {
    throw new Error("Degenerate or singular NIfTI affine matrix.");
  }

  const sliceSpacingMm = voxelVolumeMm3 / pixelAreaMm2;
  const g00 = dot3(a0, a0);
  const g01 = dot3(a0, a1);
  const g11 = dot3(a1, a1);
  const inPlaneCosine = Math.abs(g01) / (dxNorm * dyNorm);

  // Orthonormal 2D slice-plane basis (e1 along a0, e2 perpendicular to e1 in span(a0, a1))
  const e1 = scale3(a0, 1 / dxNorm);
  const a1Proj = dot3(a1, e1);
  const a1Perp = [a1[0] - a1Proj * e1[0], a1[1] - a1Proj * e1[1], a1[2] - a1Proj * e1[2]];
  const a1PerpNorm = norm3(a1Perp);
  if (a1PerpNorm < 1e-9) {
    throw new Error("Collinear in-plane NIfTI affine axes.");
  }
  const e2 = scale3(a1Perp, 1 / a1PerpNorm);

  // A2x2 maps voxel offset (di, dj) -> physical orthonormal slice coordinates (u, v) in mm
  // u = dxNorm * di + a1Proj * dj
  // v = 0      * di + a1PerpNorm * dj
  const a2x2 = [
    [dxNorm, a1Proj],
    [0, a1PerpNorm],
  ];
  const invA2x2 = [
    [1 / dxNorm, -a1Proj / (dxNorm * a1PerpNorm)],
    [0, 1 / a1PerpNorm],
  ];

  // Detect strictly axis-aligned (diagonal/permutation) affine
  let maxOffDiagRatio = 0;
  for (let c = 0; c < 3; c++) {
    const col = [Math.abs(affine[0][c]), Math.abs(affine[1][c]), Math.abs(affine[2][c])];
    col.sort((x, y) => y - x);
    if (col[0] > 0) {
      maxOffDiagRatio = Math.max(maxOffDiagRatio, col[1] / col[0]);
    }
  }
  const isAxisAligned = maxOffDiagRatio < 1e-3;

  return {
    affine,
    a0,
    a1,
    a2,
    origin,
    dxNorm,
    dyNorm,
    dzNorm,
    pixelAreaMm2,
    sliceSpacingMm,
    voxelVolumeMm3,
    voxelVolumeMl: voxelVolumeMm3 / 1000,
    detSigned,
    detSign: detSigned >= 0 ? 1 : -1,
    inPlaneCosine,
    e1,
    e2,
    planeNormal: scale3(cross01, 1 / pixelAreaMm2),
    a2x2,
    invA2x2,
    minInPlaneSpacingMm: Math.min(dxNorm, dyNorm),
    maxInPlaneSpacingMm: Math.max(dxNorm, dyNorm),
    isAxisAligned,
  };
}

/**
 * Determinant-corrected 3D RAS unit normal pointing from Apex toward Base.
 * Verified invariant under arbitrary rotations, single-axis reflections (det < 0),
 * and reversed slice-stack ordering.
 */
export function computeApexToBaseNormal(geom, sliceOrderResolved) {
  const sz = sliceOrderResolved === "apex_to_base" ? 1 : -1;
  const sign = sz * geom.detSign;
  return scale3(geom.planeNormal, sign);
}
