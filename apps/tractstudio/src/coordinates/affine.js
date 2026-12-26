// 4x4 affine transformations, axis orientations, TrackVis <-> RAS+ mm conversions,
// and explicit spatial alignment checks between tractograms and MRI volumes.
//
// Internal canonical coordinate space: RAS+ millimetres (voxel-center origin).
// Every 4x4 matrix is stored as a row-major 4x4 nested array [[r00..r03], ...]
// matching `@neurodesk/webapp-components/file-io/nifti-volume` and NiBabel.

export function identity4() {
  return [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
}

export function clone4(m) {
  return [
    [m[0][0], m[0][1], m[0][2], m[0][3]],
    [m[1][0], m[1][1], m[1][2], m[1][3]],
    [m[2][0], m[2][1], m[2][2], m[2][3]],
    [m[3][0], m[3][1], m[3][2], m[3][3]],
  ];
}

export function isIdentity4(m, eps = 1e-6) {
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const target = r === c ? 1 : 0;
      if (Math.abs(m[r][c] - target) > eps) return false;
    }
  }
  return true;
}

export function multiply4(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r][c] =
        a[r][0] * b[0][c] +
        a[r][1] * b[1][c] +
        a[r][2] * b[2][c] +
        a[r][3] * b[3][c];
    }
  }
  return out;
}

export function invert3(m) {
  const [
    [a, b, c],
    [d, e, f],
    [g, h, i],
  ] = m;
  const c00 = e * i - f * h;
  const c01 = -(d * i - f * g);
  const c02 = d * h - e * g;
  const det = a * c00 + b * c01 + c * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-14) {
    throw new Error("Singular 3x3 matrix cannot be inverted.");
  }
  const invDet = 1 / det;
  return [
    [c00 * invDet, -(b * i - c * h) * invDet, (b * f - c * e) * invDet],
    [c01 * invDet, (a * i - c * g) * invDet, -(a * f - c * d) * invDet],
    [c02 * invDet, -(a * h - b * g) * invDet, (a * e - b * d) * invDet],
  ];
}

export function invert4(m) {
  // Fast exact inversion for affine 4x4 matrices (last row [0, 0, 0, 1]),
  // falling back to Gauss-Jordan if general projective matrix.
  if (
    Math.abs(m[3][0]) < 1e-12 &&
    Math.abs(m[3][1]) < 1e-12 &&
    Math.abs(m[3][2]) < 1e-12 &&
    Math.abs(m[3][3] - 1) < 1e-12
  ) {
    const rInv = invert3([
      [m[0][0], m[0][1], m[0][2]],
      [m[1][0], m[1][1], m[1][2]],
      [m[2][0], m[2][1], m[2][2]],
    ]);
    const tx = m[0][3];
    const ty = m[1][3];
    const tz = m[2][3];
    return [
      [rInv[0][0], rInv[0][1], rInv[0][2], -(rInv[0][0] * tx + rInv[0][1] * ty + rInv[0][2] * tz)],
      [rInv[1][0], rInv[1][1], rInv[1][2], -(rInv[1][0] * tx + rInv[1][1] * ty + rInv[1][2] * tz)],
      [rInv[2][0], rInv[2][1], rInv[2][2], -(rInv[2][0] * tx + rInv[2][1] * ty + rInv[2][2] * tz)],
      [0, 0, 0, 1],
    ];
  }
  const aug = m.map((row, r) => [
    row[0], row[1], row[2], row[3],
    r === 0 ? 1 : 0, r === 1 ? 1 : 0, r === 2 ? 1 : 0, r === 3 ? 1 : 0,
  ]);
  for (let col = 0; col < 4; col += 1) {
    let pivot = col;
    let best = Math.abs(aug[col][col]);
    for (let r = col + 1; r < 4; r += 1) {
      const val = Math.abs(aug[r][col]);
      if (val > best) {
        best = val;
        pivot = r;
      }
    }
    if (best < 1e-14) throw new Error("Singular 4x4 matrix cannot be inverted.");
    if (pivot !== col) [aug[col], aug[pivot]] = [aug[pivot], aug[col]];
    const diag = aug[col][col];
    for (let c = 0; c < 8; c += 1) aug[col][c] /= diag;
    for (let r = 0; r < 4; r += 1) {
      if (r === col) continue;
      const factor = aug[r][col];
      for (let c = 0; c < 8; c += 1) aug[r][c] -= factor * aug[col][c];
    }
  }
  return aug.map((row) => row.slice(4));
}

export function transformPoint(m, x, y, z) {
  return [
    m[0][0] * x + m[0][1] * y + m[0][2] * z + m[0][3],
    m[1][0] * x + m[1][1] * y + m[1][2] * z + m[1][3],
    m[2][0] * x + m[2][1] * y + m[2][2] * z + m[2][3],
  ];
}

export function transformVertices(m, src, dst = new Float32Array(src.length)) {
  const m00 = m[0][0], m01 = m[0][1], m02 = m[0][2], m03 = m[0][3];
  const m10 = m[1][0], m11 = m[1][1], m12 = m[1][2], m13 = m[1][3];
  const m20 = m[2][0], m21 = m[2][1], m22 = m[2][2], m23 = m[2][3];
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i];
    const y = src[i + 1];
    const z = src[i + 2];
    dst[i] = m00 * x + m01 * y + m02 * z + m03;
    dst[i + 1] = m10 * x + m11 * y + m12 * z + m13;
    dst[i + 2] = m20 * x + m21 * y + m22 * z + m23;
  }
  return dst;
}

export function lpsToRasMatrix() {
  return [
    [-1, 0, 0, 0],
    [0, -1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
}

export function translationMatrix(tx, ty, tz) {
  return [
    [1, 0, 0, tx],
    [0, 1, 0, ty],
    [0, 0, 1, tz],
    [0, 0, 0, 1],
  ];
}

// Compute the closest orthogonal matrix R to a 3x3 invertible matrix A (polar factor U V^T)
// via Higham's quadratically convergent Newton iteration: R_{k+1} = 0.5 * (R_k + R_k^{-T}).
function polarFactor3(a) {
  let r = [
    [a[0][0], a[0][1], a[0][2]],
    [a[1][0], a[1][1], a[1][2]],
    [a[2][0], a[2][1], a[2][2]],
  ];
  for (let iter = 0; iter < 24; iter += 1) {
    const rInv = invert3(r);
    let maxDiff = 0;
    const next = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (let row = 0; row < 3; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        const val = 0.5 * (r[row][col] + rInv[col][row]);
        next[row][col] = val;
        const diff = Math.abs(val - r[row][col]);
        if (diff > maxDiff) maxDiff = diff;
      }
    }
    r = next;
    if (maxDiff < 1e-12) break;
  }
  return r;
}

// Matches nibabel.orientations.io_orientation for full-rank 4x4 affines.
export function ioOrientation(affine) {
  const rs = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let col = 0; col < 3; col += 1) {
    let norm = Math.hypot(affine[0][col], affine[1][col], affine[2][col]);
    if (norm === 0) norm = 1;
    rs[0][col] = affine[0][col] / norm;
    rs[1][col] = affine[1][col] / norm;
    rs[2][col] = affine[2][col] / norm;
  }
  const r = polarFactor3(rs);
  const work = r.map((row) => [...row]);
  const ornt = [
    [0, 1],
    [1, 1],
    [2, 1],
  ];
  for (let inAx = 0; inAx < 3; inAx += 1) {
    let outAx = 0;
    let best = -1;
    for (let row = 0; row < 3; row += 1) {
      const mag = Math.abs(work[row][inAx]);
      if (mag > best) {
        best = mag;
        outAx = row;
      }
    }
    ornt[inAx] = [outAx, work[outAx][inAx] < 0 ? -1 : 1];
    work[outAx][0] = 0;
    work[outAx][1] = 0;
    work[outAx][2] = 0;
  }
  return ornt;
}

const AXCODE_LABELS = [
  ["L", "R"],
  ["P", "A"],
  ["I", "S"],
];

export function aff2axcodes(affine) {
  const ornt = ioOrientation(affine);
  return ornt.map(([ax, dir]) => AXCODE_LABELS[ax][dir > 0 ? 1 : 0]).join("");
}

export function axcodes2ornt(codes) {
  const str = String(codes ?? "").trim().toUpperCase();
  if (str.length !== 3) {
    throw new Error(`Invalid axis orientation code "${codes}". Expected 3 characters (e.g. RAS, LPS).`);
  }
  const seen = new Set();
  const ornt = [];
  for (let i = 0; i < 3; i += 1) {
    const ch = str[i];
    let matched = null;
    for (let ax = 0; ax < 3; ax += 1) {
      if (AXCODE_LABELS[ax][0] === ch) matched = [ax, -1];
      else if (AXCODE_LABELS[ax][1] === ch) matched = [ax, 1];
    }
    if (!matched || seen.has(matched[0])) {
      throw new Error(`Invalid axis orientation code "${codes}".`);
    }
    seen.add(matched[0]);
    ornt.push(matched);
  }
  return ornt;
}

// Matches nibabel.orientations.ornt_transform(start_ornt, end_ornt).
export function orntTransform(startOrnt, endOrnt) {
  const result = [
    [0, 1],
    [1, 1],
    [2, 1],
  ];
  for (let endIdx = 0; endIdx < 3; endIdx += 1) {
    const [endAxis, endFlip] = endOrnt[endIdx];
    for (let startIdx = 0; startIdx < 3; startIdx += 1) {
      const [startAxis, startFlip] = startOrnt[startIdx];
      if (startAxis === endAxis) {
        result[startIdx] = [endIdx, startFlip === endFlip ? 1 : -1];
        break;
      }
    }
  }
  return result;
}

// Matches nibabel.orientations.inv_ornt_aff(ornt, shape).
export function invOrntAff(ornt, shape) {
  const undoReorder = identity4();
  undoReorder[0][0] = 0;
  undoReorder[1][1] = 0;
  undoReorder[2][2] = 0;
  for (let i = 0; i < 3; i += 1) {
    const outAx = ornt[i][0];
    undoReorder[i][outAx] = 1;
  }
  const undoFlip = identity4();
  for (let i = 0; i < 3; i += 1) {
    const dir = ornt[i][1];
    if (dir < 0) {
      undoFlip[i][i] = -1;
      undoFlip[i][3] = shape[i] - 1;
    }
  }
  return multiply4(undoFlip, undoReorder);
}

/**
 * Exact NiBabel TrackVis voxel-mm (voxel-corner) to RAS+ mm (voxel-center) affine.
 * Matches nibabel.streamlines.trk.get_affine_trackvis_to_rasmm.
 */
export function getAffineTrackvisToRasmm({ dim, voxelSize, voxelOrder, voxToRas }) {
  const sx = voxelSize[0] || 1;
  const sy = voxelSize[1] || 1;
  const sz = voxelSize[2] || 1;
  // 1. voxelmm -> voxel
  let affine = [
    [1 / sx, 0, 0, 0],
    [0, 1 / sy, 0, 0],
    [0, 0, 1 / sz, 0],
    [0, 0, 0, 1],
  ];
  // 2. voxel corner (TrackVis) -> voxel center (NIfTI/RASmm)
  const offset = [
    [1, 0, 0, -0.5],
    [0, 1, 0, -0.5],
    [0, 0, 1, -0.5],
    [0, 0, 0, 1],
  ];
  affine = multiply4(offset, affine);

  // 3. Reorient voxel axes from TRK header voxel_order to vox_to_ras orientation.
  const affineOrnt = ioOrientation(voxToRas);
  const headerOrnt = axcodes2ornt(voxelOrder || "LPS");
  const ornt = orntTransform(headerOrnt, affineOrnt);
  const m = invOrntAff(ornt, dim);
  affine = multiply4(m, affine);

  // 4. voxel -> RAS+ mm
  return multiply4(voxToRas, affine);
}

export function getAffineRasmmToTrackvis(header) {
  return invert4(getAffineTrackvisToRasmm(header));
}

export function computePointsBounds(vertices) {
  if (!vertices || vertices.length < 3) {
    return { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], size: [0, 0, 0] };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const x = vertices[i];
    const y = vertices[i + 1];
    const z = vertices[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

export function computeVolumeBounds(dims, affine) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const xs = [-0.5, dims[0] - 0.5];
  const ys = [-0.5, dims[1] - 0.5];
  const zs = [-0.5, dims[2] - 0.5];
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const [wx, wy, wz] = transformPoint(affine, x, y, z);
        if (wx < minX) minX = wx;
        if (wy < minY) minY = wy;
        if (wz < minZ) minZ = wz;
        if (wx > maxX) maxX = wx;
        if (wy > maxY) maxY = wy;
        if (wz > maxZ) maxZ = wz;
      }
    }
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

/**
 * Evaluate spatial overlap between a tractogram and an MRI volume in RAS+ mm.
 * Never registers or alters coordinates; reports explicit overlap fraction & warnings.
 */
export function assessSpatialAlignment(tractBounds, volumeBounds) {
  const overlapMin = [
    Math.max(tractBounds.min[0], volumeBounds.min[0]),
    Math.max(tractBounds.min[1], volumeBounds.min[1]),
    Math.max(tractBounds.min[2], volumeBounds.min[2]),
  ];
  const overlapMax = [
    Math.min(tractBounds.max[0], volumeBounds.max[0]),
    Math.min(tractBounds.max[1], volumeBounds.max[1]),
    Math.min(tractBounds.max[2], volumeBounds.max[2]),
  ];
  const overlapSize = [
    Math.max(0, overlapMax[0] - overlapMin[0]),
    Math.max(0, overlapMax[1] - overlapMin[1]),
    Math.max(0, overlapMax[2] - overlapMin[2]),
  ];
  const tractVol =
    Math.max(1e-6, tractBounds.size[0]) *
    Math.max(1e-6, tractBounds.size[1]) *
    Math.max(1e-6, tractBounds.size[2]);
  const overlapVol = overlapSize[0] * overlapSize[1] * overlapSize[2];
  const fractionInsideVolume = Math.min(1, overlapVol / tractVol);
  const centerDelta = [
    tractBounds.center[0] - volumeBounds.center[0],
    tractBounds.center[1] - volumeBounds.center[1],
    tractBounds.center[2] - volumeBounds.center[2],
  ];
  const centerDistanceMm = Math.hypot(centerDelta[0], centerDelta[1], centerDelta[2]);

  let status = "aligned";
  let warning = null;
  if (overlapVol <= 0) {
    status = "disjoint";
    warning =
      "Tractogram and MRI bounding boxes do not overlap in RAS+ mm. Verify coordinate conventions (RAS vs LPS, native vs template space) or apply an explicit transform.";
  } else if (fractionInsideVolume < 0.5) {
    status = "partial";
    warning =
      `Only ${(fractionInsideVolume * 100).toFixed(0)}% of the tractogram bounding box lies inside the MRI field of view. Verify affine/orientation alignment.`;
  }
  return {
    status,
    warning,
    fractionInsideVolume,
    centerDelta,
    centerDistanceMm,
    tractBounds,
    volumeBounds,
  };
}

/** True when affine is a finite non-singular 4x4 grid matrix and dims are three positive numbers. */
export function isValidReferenceGrid(affine, dims) {
  if (!Array.isArray(dims) || dims.length < 3) return false;
  if (!dims.slice(0, 3).every((d) => Number.isFinite(d) && d > 0)) return false;
  if (
    !Array.isArray(affine) ||
    affine.length !== 4 ||
    !affine.every((row) => Array.isArray(row) && row.length === 4 && row.every(Number.isFinite))
  ) {
    return false;
  }
  for (let c = 0; c < 3; c += 1) {
    if (Math.hypot(affine[0][c], affine[1][c], affine[2][c]) <= 1e-8) return false;
  }
  const det =
    affine[0][0] * (affine[1][1] * affine[2][2] - affine[1][2] * affine[2][1]) -
    affine[0][1] * (affine[1][0] * affine[2][2] - affine[1][2] * affine[2][0]) +
    affine[0][2] * (affine[1][0] * affine[2][1] - affine[1][1] * affine[2][0]);
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-10) return false;
  return true;
}
