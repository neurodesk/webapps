/**
 * Siddon (1985) exact 3D voxel-ray intersection Digitally Reconstructed Radiograph (DRR)
 * synthesizer for CBCT-to-Cephalogram projection (Kumar, Ludlow & Mol 2007).
 *
 * Coordinate convention: RAS world space in millimetres (+X = Right, +Y = Anterior, +Z = Superior).
 */

import { encodeGrayToPng } from './raster.js';

export const MAX_DRR_OUTPUT_DIM = 1024;
export const MIN_DRR_PIXEL_SPACING_MM = 0.2;
export const MAX_DRR_PIXEL_SPACING_MM = 2.0;

function mat3MulVec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

function mat3Transpose(m) {
  return [
    m[0], m[3], m[6],
    m[1], m[4], m[7],
    m[2], m[5], m[8],
  ];
}

function mat3Mul(a, b) {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

/**
 * Build a 3x3 rotation matrix R = Rx(pitch) * Ry(roll) * Rz(yaw) in RAS mm.
 * Applied right-to-left: yaw aligns midsagittal plane (around Z),
 * roll levels inter-porion axis (around Y), and pitch levels Frankfort Horizontal (around X)
 * without disturbing the leveled X axis.
 */
export function buildEulerRotation3(yawDeg = 0, pitchDeg = 0, rollDeg = 0) {
  const rz = (yawDeg * Math.PI) / 180;
  const rx = (pitchDeg * Math.PI) / 180;
  const ry = (rollDeg * Math.PI) / 180;
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);

  const mX = [
    1, 0, 0,
    0, cx, -sx,
    0, sx, cx,
  ];
  const mY = [
    cy, 0, sy,
    0, 1, 0,
    -sy, 0, cy,
  ];
  const mZ = [
    cz, -sz, 0,
    sz, cz, 0,
    0, 0, 1,
  ];
  return mat3Mul(mX, mat3Mul(mY, mZ));
}

function applyAffine4(m, p) {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

/**
 * Compute Frankfort Horizontal reorientation Euler angles (yaw, pitch, roll in degrees)
 * from anatomical RAS landmarks (Porion left/right, Orbitale left/right).
 * Rotating points by R(yaw, pitch, roll) aligns inter-Porion with +X (Right)
 * and brings the Porion–Orbitale line onto the horizontal plane (ΔZ = 0).
 */
export function computeFrankfortReorientation({
  porionRight,
  porionLeft,
  orbitaleRight,
  orbitaleLeft,
}) {
  if (!porionRight || !porionLeft || (!orbitaleRight && !orbitaleLeft)) {
    throw new Error('Provide bilateral Porion and at least one Orbitale landmark in RAS mm.');
  }
  const rl = [
    porionRight[0] - porionLeft[0],
    porionRight[1] - porionLeft[1],
    porionRight[2] - porionLeft[2],
  ];
  const rlLen = Math.hypot(rl[0], rl[1], rl[2]);
  if (rlLen < 1e-3) {
    throw new Error('Left and right Porion landmarks must be distinct.');
  }
  const poMid = [
    0.5 * (porionRight[0] + porionLeft[0]),
    0.5 * (porionRight[1] + porionLeft[1]),
    0.5 * (porionRight[2] + porionLeft[2]),
  ];
  const orMid = orbitaleRight && orbitaleLeft
    ? [
      0.5 * (orbitaleRight[0] + orbitaleLeft[0]),
      0.5 * (orbitaleRight[1] + orbitaleLeft[1]),
      0.5 * (orbitaleRight[2] + orbitaleLeft[2]),
    ]
    : (orbitaleRight || orbitaleLeft);

  // Yaw aligns inter-Porion vector in XY plane with +X (right)
  const yawDeg = (-Math.atan2(rl[1], rl[0]) * 180) / Math.PI;
  const rYaw = buildEulerRotation3(yawDeg, 0, 0);
  const rlYaw = mat3MulVec(rYaw, rl);
  // Roll levels inter-Porion Z difference (Ry: z' = -x*sin(ry) + z*cos(ry) = 0 -> tan(ry) = z/x)
  const rollDeg = (Math.atan2(rlYaw[2], rlYaw[0]) * 180) / Math.PI;
  const rYawRoll = buildEulerRotation3(yawDeg, 0, rollDeg);

  const fhVec = [
    orMid[0] - poMid[0],
    orMid[1] - poMid[1],
    orMid[2] - poMid[2],
  ];
  const fhRot = mat3MulVec(rYawRoll, fhVec);
  // Pitch levels anterior-posterior FH slope (Rx: z' = y*sin(rx) + z*cos(rx) = 0 -> tan(rx) = -z/y)
  const pitchDeg = (-Math.atan2(fhRot[2], fhRot[1]) * 180) / Math.PI;

  return {
    yawDeg: Number(yawDeg.toFixed(3)),
    pitchDeg: Number(pitchDeg.toFixed(3)),
    rollDeg: Number(rollDeg.toFixed(3)),
  };
}

function validateVolumeForDrr(volume) {
  if (!volume || !volume.data || !Array.isArray(volume.dims) || volume.dims.length !== 3) {
    throw new RangeError('Valid 3D NIfTI volume with 3 dims and voxel data is required.');
  }
  const [nx, ny, nz] = volume.dims;
  if (
    !Number.isInteger(nx) || nx <= 0 ||
    !Number.isInteger(ny) || ny <= 0 ||
    !Number.isInteger(nz) || nz <= 0
  ) {
    throw new RangeError('Volume dims must be three positive integers.');
  }
  if (volume.data.length < nx * ny * nz) {
    throw new RangeError('Volume data length is smaller than nx * ny * nz.');
  }
  if (!volume.invAffine || volume.invAffine.length < 12) {
    throw new RangeError('Volume must provide a valid 4x4 invAffine matrix.');
  }
  for (let i = 0; i < 12; i++) {
    if (!Number.isFinite(volume.invAffine[i])) {
      throw new RangeError('Volume invAffine contains non-finite values.');
    }
  }
  if (volume.affine) {
    if (volume.affine.length < 12) {
      throw new RangeError('Volume affine must have at least 12 finite entries.');
    }
    for (let i = 0; i < 12; i++) {
      if (!Number.isFinite(volume.affine[i])) {
        throw new RangeError('Volume affine contains non-finite values.');
      }
    }
  }
}

/**
 * Exact Siddon (1985) 3D DDA voxel-ray intersection integral.
 * Integrates linear attenuation proxy mu(v) = max(0, (hu - airBaselineHu) / 1000)
 * along the line segment p1World -> p2World in RAS mm.
 *
 * Voxel centers sit at integer indices [0..nx-1], so voxel i spans [i - 0.5, i + 0.5].
 */
export function castSiddonRay(volume, p1World, p2World, options = {}) {
  if (!volume || !volume.data || !Array.isArray(volume.dims) || volume.dims.length !== 3 || !volume.invAffine) {
    throw new RangeError('castSiddonRay requires a valid volume with dims, data, and invAffine.');
  }
  const {
    airBaselineHu = -1000,
    mode = 'ray-sum',
    slabBoundsVoxelX = null,
  } = options;
  if (!Number.isFinite(airBaselineHu)) {
    throw new RangeError('airBaselineHu must be a finite number.');
  }
  if (
    !p1World || !p2World ||
    !Number.isFinite(p1World[0]) || !Number.isFinite(p1World[1]) || !Number.isFinite(p1World[2]) ||
    !Number.isFinite(p2World[0]) || !Number.isFinite(p2World[1]) || !Number.isFinite(p2World[2])
  ) {
    throw new RangeError('Ray endpoints p1World and p2World must have finite 3D coordinates.');
  }
  const [nx, ny, nz] = volume.dims;
  if (
    !Number.isInteger(nx) || nx <= 0 ||
    !Number.isInteger(ny) || ny <= 0 ||
    !Number.isInteger(nz) || nz <= 0 ||
    volume.data.length < nx * ny * nz
  ) {
    throw new RangeError('Volume dims must be positive integers matching voxel data length.');
  }
  const inv = volume.invAffine;
  const data = volume.data;

  const x1 = inv[0] * p1World[0] + inv[1] * p1World[1] + inv[2] * p1World[2] + inv[3];
  const y1 = inv[4] * p1World[0] + inv[5] * p1World[1] + inv[6] * p1World[2] + inv[7];
  const z1 = inv[8] * p1World[0] + inv[9] * p1World[1] + inv[10] * p1World[2] + inv[11];

  const x2 = inv[0] * p2World[0] + inv[1] * p2World[1] + inv[2] * p2World[2] + inv[3];
  const y2 = inv[4] * p2World[0] + inv[5] * p2World[1] + inv[6] * p2World[2] + inv[7];
  const z2 = inv[8] * p2World[0] + inv[9] * p2World[1] + inv[10] * p2World[2] + inv[11];

  if (
    !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1) ||
    !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(z2)
  ) {
    throw new RangeError('Volume invAffine produced non-finite voxel coordinates.');
  }

  const dx = x2 - x1;
  const dy = y2 - y1;
  const dz = z2 - z1;

  const minBoundX = slabBoundsVoxelX ? Math.max(-0.5, slabBoundsVoxelX[0]) : -0.5;
  const maxBoundX = slabBoundsVoxelX ? Math.min(nx - 0.5, slabBoundsVoxelX[1]) : nx - 0.5;
  const minBoundY = -0.5;
  const maxBoundY = ny - 0.5;
  const minBoundZ = -0.5;
  const maxBoundZ = nz - 0.5;

  if (maxBoundX <= minBoundX) return 0;

  let alphaMin = 0;
  let alphaMax = 1;

  const clipAxis = (o, d, bMin, bMax) => {
    if (Math.abs(d) < 1e-12) {
      return o >= bMin && o <= bMax;
    }
    let t0 = (bMin - o) / d;
    let t1 = (bMax - o) / d;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > alphaMin) alphaMin = t0;
    if (t1 < alphaMax) alphaMax = t1;
    return alphaMin < alphaMax;
  };

  if (
    !clipAxis(x1, dx, minBoundX, maxBoundX) ||
    !clipAxis(y1, dy, minBoundY, maxBoundY) ||
    !clipAxis(z1, dz, minBoundZ, maxBoundZ)
  ) {
    return 0;
  }

  const rayLenMm = Math.hypot(
    p2World[0] - p1World[0],
    p2World[1] - p1World[1],
    p2World[2] - p1World[2]
  );
  if (rayLenMm < 1e-9) return 0;

  // Entry point slightly nudged inside the box so floor(coord + 0.5) picks the entering voxel
  const eps = 1e-9;
  const startAlpha = Math.min(alphaMax, alphaMin + eps);
  let ix = Math.floor(x1 + startAlpha * dx + 0.5);
  let iy = Math.floor(y1 + startAlpha * dy + 0.5);
  let iz = Math.floor(z1 + startAlpha * dz + 0.5);
  ix = Math.max(0, Math.min(nx - 1, ix));
  iy = Math.max(0, Math.min(ny - 1, iy));
  iz = Math.max(0, Math.min(nz - 1, iz));

  const stepX = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
  const stepY = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
  const stepZ = dz > 0 ? 1 : (dz < 0 ? -1 : 0);

  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity;

  let tNextX = stepX > 0
    ? ((ix + 0.5) - x1) / dx
    : (stepX < 0 ? ((ix - 0.5) - x1) / dx : Infinity);
  let tNextY = stepY > 0
    ? ((iy + 0.5) - y1) / dy
    : (stepY < 0 ? ((iy - 0.5) - y1) / dy : Infinity);
  let tNextZ = stepZ > 0
    ? ((iz + 0.5) - z1) / dz
    : (stepZ < 0 ? ((iz - 0.5) - z1) / dz : Infinity);

  const nxny = nx * ny;
  let alpha = alphaMin;
  let sum = 0;
  let maxVal = 0;
  const maxSteps = nx + ny + nz + 8;

  for (let step = 0; step < maxSteps && alpha < alphaMax - 1e-10; step++) {
    const nextAlpha = Math.min(alphaMax, tNextX, tNextY, tNextZ);
    const segAlpha = nextAlpha - alpha;
    if (segAlpha > 0 && ix >= 0 && ix < nx && iy >= 0 && iy < ny && iz >= 0 && iz < nz) {
      const hu = data[iz * nxny + iy * nx + ix];
      const mu = hu > airBaselineHu ? (hu - airBaselineHu) * 0.001 : 0;
      if (mode === 'mip') {
        if (mu > maxVal) maxVal = mu;
      } else {
        sum += mu * segAlpha;
      }
    }
    alpha = nextAlpha;
    if (tNextX <= tNextY && tNextX <= tNextZ) {
      ix += stepX;
      tNextX += tDeltaX;
    } else if (tNextY <= tNextZ) {
      iy += stepY;
      tNextY += tDeltaY;
    } else {
      iz += stepZ;
      tNextZ += tDeltaZ;
    }
  }

  if (mode === 'mip') return maxVal;
  if (mode === 'avg') {
    const span = alphaMax - alphaMin;
    return span > 1e-9 ? sum / span : 0;
  }
  return sum * rayLenMm;
}

/**
 * Compute world-space bounding box and center of a volume after optional Euler reorientation.
 */
function computeVolumeWorldBounds(volume) {
  const [nx, ny, nz] = volume.dims;
  const m = volume.affine;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const xi of [-0.5, nx - 0.5]) {
    for (const yi of [-0.5, ny - 0.5]) {
      for (const zi of [-0.5, nz - 0.5]) {
        const p = applyAffine4(m, [xi, yi, zi]);
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
        if (p[2] < minZ) minZ = p[2];
        if (p[2] > maxZ) maxZ = p[2];
      }
    }
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [0.5 * (minX + maxX), 0.5 * (minY + maxY), 0.5 * (minZ + maxZ)],
    extent: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

/**
 * Synthesize a lateral, half-skull lateral, or PA cephalogram from a 3D CBCT volume
 * using Siddon (1985) exact ray-sum projection and Kumar, Ludlow & Mol (2007) geometry.
 */
export function synthesizeCbctCephalogram(volume, options = {}) {
  if (!volume || !volume.data || !volume.dims || !volume.affine || !volume.invAffine) {
    throw new Error('Valid 3D NIfTI volume is required for DRR synthesis.');
  }
  validateVolumeForDrr(volume);

  const view = options.view || 'lateral-right';
  if (!['lateral-right', 'lateral-left', 'pa', 'half-right', 'half-left'].includes(view)) {
    throw new Error(`Unsupported cephalogram view "${view}".`);
  }
  const geometry = options.geometry || 'perspective';
  if (geometry !== 'perspective' && geometry !== 'orthogonal') {
    throw new Error(`Unsupported projection geometry "${geometry}".`);
  }
  const mode = options.mode || 'ray-sum';
  if (!['ray-sum', 'mip', 'avg'].includes(mode)) {
    throw new Error(`Unsupported projection mode "${mode}".`);
  }

  const sourceToMidplaneMm = Number(options.sourceToMidplaneMm ?? 1524);
  const midplaneToDetectorMm = Number(options.midplaneToDetectorMm ?? 152);
  if (geometry === 'perspective') {
    if (!Number.isFinite(sourceToMidplaneMm) || sourceToMidplaneMm < 400 || sourceToMidplaneMm > 5000) {
      throw new Error('Source-to-midplane distance must be between 400 and 5000 mm.');
    }
    if (!Number.isFinite(midplaneToDetectorMm) || midplaneToDetectorMm < 0 || midplaneToDetectorMm > 1000) {
      throw new Error('Midplane-to-detector distance must be between 0 and 1000 mm.');
    }
  }

  const yawDeg = Number(options.yawDeg ?? 0);
  const pitchDeg = Number(options.pitchDeg ?? 0);
  const rollDeg = Number(options.rollDeg ?? 0);
  for (const [label, angle] of [['yawDeg', yawDeg], ['pitchDeg', pitchDeg], ['rollDeg', rollDeg]]) {
    if (!Number.isFinite(angle) || Math.abs(angle) > 45) {
      throw new Error(`${label} must be between -45 and +45 degrees.`);
    }
  }

  const airBaselineHu = Number(options.airBaselineHu ?? -1000);
  const slabOverlapMm = Math.max(0, Math.min(40, Number(options.slabOverlapMm ?? 4)));
  const gamma = Math.max(0.25, Math.min(3.0, Number(options.gamma ?? 1.0)));
  const invertPolarity = Boolean(options.invertPolarity ?? false);
  const windowLowPct = Math.max(0, Math.min(40, Number(options.windowLowPct ?? 1)));
  const windowHighPct = Math.max(60, Math.min(100, Number(options.windowHighPct ?? 99.5)));

  const bounds = computeVolumeWorldBounds(volume);
  const center = bounds.center;
  const marginMm = 12;

  const magnificationFactor = geometry === 'perspective'
    ? (sourceToMidplaneMm + midplaneToDetectorMm) / sourceToMidplaneMm
    : 1.0;

  // Choose detector basis (rightAxis, downAxis, rayDir) in reoriented patient RAS space:
  // - lateral-right / half-right / half-left: patient faces right (+Y = image right, +Z = image up -> down = -Z)
  //   beam travels Left (-X) -> Right (+X) so Right side is closer to detector (classic right lateral ceph).
  // - lateral-left: patient faces left (-Y = image right, +Z = image up), beam travels Right (+X) -> Left (-X).
  // - pa: radiographic PA convention (viewer's left = patient Right (+X), so image right = patient Left (-X),
  //   +Z = image up), beam travels Posterior (-Y) -> Anterior (+Y).
  let uAxis;
  let vDownAxis;
  let rayDir;

  if (view === 'pa') {
    uAxis = [-1, 0, 0];
    vDownAxis = [0, 0, -1];
    rayDir = [0, 1, 0];
  } else if (view === 'lateral-left') {
    uAxis = [0, -1, 0];
    vDownAxis = [0, 0, -1];
    rayDir = [-1, 0, 0];
  } else {
    // lateral-right, half-right, half-left
    uAxis = [0, 1, 0];
    vDownAxis = [0, 0, -1];
    rayDir = [1, 0, 0];
  }

  // Rotation R maps original volume world points -> reoriented patient RAS space.
  // Therefore R^T maps a ray in reoriented patient RAS space back into the volume's native world space!
  const rot = buildEulerRotation3(yawDeg, pitchDeg, rollDeg);
  const invRot = mat3Transpose(rot);

  // Transform all 8 voxel-boundary corners into reoriented patient RAS space so detector coverage
  // and ray traversal bounds reflect Euler reorientation (and perspective corner magnification).
  const [nx, ny, nz] = volume.dims;
  let maxAbsU = 0;
  let maxAbsV = 0;
  let minS = Infinity;
  let maxS = -Infinity;
  const reorientedCornersRel = [];
  for (const xi of [-0.5, nx - 0.5]) {
    for (const yi of [-0.5, ny - 0.5]) {
      for (const zi of [-0.5, nz - 0.5]) {
        const pNative = applyAffine4(volume.affine, [xi, yi, zi]);
        const relNative = [
          pNative[0] - center[0],
          pNative[1] - center[1],
          pNative[2] - center[2],
        ];
        const relReoriented = mat3MulVec(rot, relNative);
        const u = relReoriented[0] * uAxis[0] + relReoriented[1] * uAxis[1] + relReoriented[2] * uAxis[2];
        const v = relReoriented[0] * vDownAxis[0] + relReoriented[1] * vDownAxis[1] + relReoriented[2] * vDownAxis[2];
        const s = relReoriented[0] * rayDir[0] + relReoriented[1] * rayDir[1] + relReoriented[2] * rayDir[2];
        if (Math.abs(u) > maxAbsU) maxAbsU = Math.abs(u);
        if (Math.abs(v) > maxAbsV) maxAbsV = Math.abs(v);
        if (s < minS) minS = s;
        if (s > maxS) maxS = s;
        reorientedCornersRel.push({ u, v, s });
      }
    }
  }
  const maxDepthSpan = Math.max(Math.abs(minS), Math.abs(maxS)) + 1;

  let fovWidthMm;
  let fovHeightMm;
  let perspectiveFarT = 1;
  if (geometry === 'perspective') {
    const minDepthFromSource = sourceToMidplaneMm + minS;
    if (minDepthFromSource <= 1) {
      throw new Error(
        `Source-to-midplane distance (${sourceToMidplaneMm} mm) places the X-ray source inside the rotated volume (requires > ${(-minS + 1).toFixed(1)} mm).`,
      );
    }
    const sidMm = sourceToMidplaneMm + midplaneToDetectorMm;
    let maxAbsUDet = 0;
    let maxAbsVDet = 0;
    for (const corner of reorientedCornersRel) {
      const dSrc = sourceToMidplaneMm + corner.s;
      const projScale = sidMm / dSrc;
      const uDet = Math.abs(corner.u * projScale);
      const vDet = Math.abs(corner.v * projScale);
      if (uDet > maxAbsUDet) maxAbsUDet = uDet;
      if (vDet > maxAbsVDet) maxAbsVDet = vDet;
    }
    fovWidthMm = 2 * (maxAbsUDet + marginMm * magnificationFactor);
    fovHeightMm = 2 * (maxAbsVDet + marginMm * magnificationFactor);
    // Treat the detector as a virtual projection plane: if midplaneToDetectorMm places it
    // inside the rotated volume (e.g. 0 mm virtual midplane detector), extend ray integration
    // along the exact perspective ray beyond pDet through the full rotated volume.
    const farS = Math.max(midplaneToDetectorMm, maxS + 1);
    perspectiveFarT = (sourceToMidplaneMm + farS) / sidMm;
  } else {
    fovWidthMm = 2 * (maxAbsU + marginMm);
    fovHeightMm = 2 * (maxAbsV + marginMm);
  }

  let detectorMmPerPx = Number(options.detectorMmPerPx ?? 0.6);
  if (!Number.isFinite(detectorMmPerPx) || detectorMmPerPx < MIN_DRR_PIXEL_SPACING_MM || detectorMmPerPx > MAX_DRR_PIXEL_SPACING_MM) {
    throw new Error(`detectorMmPerPx must be between ${MIN_DRR_PIXEL_SPACING_MM} and ${MAX_DRR_PIXEL_SPACING_MM} mm.`);
  }

  let width = Math.max(32, Math.round(fovWidthMm / detectorMmPerPx));
  let height = Math.max(32, Math.round(fovHeightMm / detectorMmPerPx));
  if (width > MAX_DRR_OUTPUT_DIM || height > MAX_DRR_OUTPUT_DIM) {
    const scaleDown = Math.max(width / MAX_DRR_OUTPUT_DIM, height / MAX_DRR_OUTPUT_DIM);
    detectorMmPerPx *= scaleDown;
    width = Math.max(32, Math.round(fovWidthMm / detectorMmPerPx));
    height = Math.max(32, Math.round(fovHeightMm / detectorMmPerPx));
  }

  const midplaneMmPerPx = detectorMmPerPx / magnificationFactor;

  const toNativeWorld = (pReoriented) => {
    const rel = [
      pReoriented[0] - center[0],
      pReoriented[1] - center[1],
      pReoriented[2] - center[2],
    ];
    const r = mat3MulVec(invRot, rel);
    return [r[0] + center[0], r[1] + center[1], r[2] + center[2]];
  };

  // Optional half-skull slab bounds along rayDir in reoriented space work identically for ANY oblique CBCT affine.
  let slabMinAlongRay = -maxDepthSpan;
  let slabMaxAlongRay = maxDepthSpan;
  let slabRangeMm = null;
  if (view === 'half-right') {
    // Keep right half (x >= centerX - slabOverlapMm) along rayDir = +X
    slabMinAlongRay = -slabOverlapMm;
    slabMaxAlongRay = maxDepthSpan;
    slabRangeMm = { axis: 'X (R-L)', side: 'right', minOffsetFromMidplaneMm: -slabOverlapMm };
  } else if (view === 'half-left') {
    // Keep left half (x <= centerX + slabOverlapMm) along rayDir = +X
    slabMinAlongRay = -maxDepthSpan;
    slabMaxAlongRay = slabOverlapMm;
    slabRangeMm = { axis: 'X (R-L)', side: 'left', maxOffsetFromMidplaneMm: slabOverlapMm };
  }

  const rawIntegral = new Float32Array(width * height);
  const halfW = (width - 1) * 0.5;
  const halfH = (height - 1) * 0.5;

  const sourceReoriented = [
    center[0] - rayDir[0] * sourceToMidplaneMm,
    center[1] - rayDir[1] * sourceToMidplaneMm,
    center[2] - rayDir[2] * sourceToMidplaneMm,
  ];
  const detectorCenter = [
    center[0] + rayDir[0] * (geometry === 'perspective' ? midplaneToDetectorMm : maxDepthSpan),
    center[1] + rayDir[1] * (geometry === 'perspective' ? midplaneToDetectorMm : maxDepthSpan),
    center[2] + rayDir[2] * (geometry === 'perspective' ? midplaneToDetectorMm : maxDepthSpan),
  ];

  for (let row = 0; row < height; row++) {
    const dv = (row - halfH) * detectorMmPerPx;
    for (let col = 0; col < width; col++) {
      const du = (col - halfW) * detectorMmPerPx;
      const pDet = [
        detectorCenter[0] + uAxis[0] * du + vDownAxis[0] * dv,
        detectorCenter[1] + uAxis[1] * du + vDownAxis[1] * dv,
        detectorCenter[2] + uAxis[2] * du + vDownAxis[2] * dv,
      ];

      let pStartReoriented;
      let pEndReoriented;
      if (geometry === 'perspective') {
        const dRay = [
          pDet[0] - sourceReoriented[0],
          pDet[1] - sourceReoriented[1],
          pDet[2] - sourceReoriented[2],
        ];
        pStartReoriented = sourceReoriented;
        pEndReoriented = perspectiveFarT > 1
          ? [
            sourceReoriented[0] + dRay[0] * perspectiveFarT,
            sourceReoriented[1] + dRay[1] * perspectiveFarT,
            sourceReoriented[2] + dRay[2] * perspectiveFarT,
          ]
          : pDet;
        // Clip ray segment to half-skull slab if requested
        if (slabRangeMm) {
          const s0 = (sourceReoriented[0] - center[0]) * rayDir[0] +
            (sourceReoriented[1] - center[1]) * rayDir[1] +
            (sourceReoriented[2] - center[2]) * rayDir[2];
          const sd = dRay[0] * rayDir[0] + dRay[1] * rayDir[1] + dRay[2] * rayDir[2];
          if (Math.abs(sd) < 1e-9) {
            rawIntegral[row * width + col] = 0;
            continue;
          }
          let tA = (slabMinAlongRay - s0) / sd;
          let tB = (slabMaxAlongRay - s0) / sd;
          if (tA > tB) {
            const tmp = tA;
            tA = tB;
            tB = tmp;
          }
          tA = Math.max(0, tA);
          tB = Math.min(perspectiveFarT, tB);
          if (tB <= tA) {
            rawIntegral[row * width + col] = 0;
            continue;
          }
          pStartReoriented = [
            sourceReoriented[0] + dRay[0] * tA,
            sourceReoriented[1] + dRay[1] * tA,
            sourceReoriented[2] + dRay[2] * tA,
          ];
          pEndReoriented = [
            sourceReoriented[0] + dRay[0] * tB,
            sourceReoriented[1] + dRay[1] * tB,
            sourceReoriented[2] + dRay[2] * tB,
          ];
        }
      } else {
        const sStart = slabRangeMm ? slabMinAlongRay : -maxDepthSpan;
        const sEnd = slabRangeMm ? slabMaxAlongRay : maxDepthSpan;
        const base = [
          center[0] + uAxis[0] * du + vDownAxis[0] * dv,
          center[1] + uAxis[1] * du + vDownAxis[1] * dv,
          center[2] + uAxis[2] * du + vDownAxis[2] * dv,
        ];
        pStartReoriented = [
          base[0] + rayDir[0] * sStart,
          base[1] + rayDir[1] * sStart,
          base[2] + rayDir[2] * sStart,
        ];
        pEndReoriented = [
          base[0] + rayDir[0] * sEnd,
          base[1] + rayDir[1] * sEnd,
          base[2] + rayDir[2] * sEnd,
        ];
      }

      const p1Native = toNativeWorld(pStartReoriented);
      const p2Native = toNativeWorld(pEndReoriented);
      rawIntegral[row * width + col] = castSiddonRay(volume, p1Native, p2Native, {
        airBaselineHu,
        mode,
      });
    }
  }

  // Compute robust percentile display window on non-zero pixels (or full array if uniform)
  const nonZero = [];
  for (let i = 0; i < rawIntegral.length; i++) {
    if (rawIntegral[i] > 1e-6) nonZero.push(rawIntegral[i]);
  }
  const samplePool = nonZero.length >= 16 ? nonZero : Array.from(rawIntegral);
  samplePool.sort((a, b) => a - b);
  const loIdx = Math.min(samplePool.length - 1, Math.floor((windowLowPct / 100) * (samplePool.length - 1)));
  const hiIdx = Math.min(samplePool.length - 1, Math.ceil((windowHighPct / 100) * (samplePool.length - 1)));
  const winMin = samplePool[loIdx] ?? 0;
  const winMax = Math.max(winMin + 1e-6, samplePool[hiIdx] ?? 1);

  const gray = new Uint8ClampedArray(width * height);
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rawIntegral.length; i++) {
    let norm = (rawIntegral[i] - winMin) / (winMax - winMin);
    norm = Math.max(0, Math.min(1, norm));
    if (gamma !== 1) norm = Math.pow(norm, 1 / gamma);
    if (invertPolarity) norm = 1 - norm;
    const v = Math.round(norm * 255);
    gray[i] = v;
    const o = i * 4;
    rgba[o] = v;
    rgba[o + 1] = v;
    rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }

  const pngBytes = encodeGrayToPng(gray, width, height);

  return {
    width,
    height,
    rawIntegral,
    gray,
    rgba,
    pngBytes,
    view,
    geometry,
    mode,
    detectorMmPerPx: Number(detectorMmPerPx.toFixed(6)),
    midplaneMmPerPx: Number(midplaneMmPerPx.toFixed(6)),
    magnificationFactor: Number(magnificationFactor.toFixed(6)),
    sourceToMidplaneMm: geometry === 'perspective' ? sourceToMidplaneMm : null,
    midplaneToDetectorMm: geometry === 'perspective' ? midplaneToDetectorMm : null,
    reorientationDeg: { yaw: yawDeg, pitch: pitchDeg, roll: rollDeg },
    slabRangeMm,
    windowRange: { min: Number(winMin.toFixed(4)), max: Number(winMax.toFixed(4)) },
    invertPolarity,
    gamma,
    orientationLabels: view === 'pa'
      ? { left: 'R (Patient Right)', right: 'L (Patient Left)', top: 'S', bottom: 'I' }
      : (view === 'lateral-left'
        ? { left: 'A (Facing Left)', right: 'P', top: 'S', bottom: 'I' }
        : { left: 'P', right: 'A (Facing Right)', top: 'S', bottom: 'I' }),
  };
}
