// Exact anisotropic 3D Euclidean Distance Transform (Felzenszwalb & Huttenlocher 2012)
// and subvoxel-centered point-to-voxel-box inscribed sphere radius estimation.

const INF = 1e30;

/**
 * 1D squared Euclidean distance transform with physical step `step` (s^2 scaling).
 * Computes min_q (f[q] + (step * (p - q))^2) for p in [0, n - 1] in O(n) time.
 */
function edt1d(f, out, n, step, v, z) {
  const s2 = step * step;
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;

  for (let q = 1; q < n; q += 1) {
    const fq = f[q];
    if (fq >= INF) {
      continue;
    }
    let s;
    while (true) {
      const r = v[k];
      const fr = f[r];
      if (fr >= INF) {
        if (k === 0) {
          v[0] = q;
          z[0] = -INF;
          z[1] = INF;
          break;
        }
        k -= 1;
        continue;
      }
      s = ((fq + s2 * q * q) - (fr + s2 * r * r)) / (2 * s2 * (q - r));
      if (s <= z[k]) {
        k -= 1;
      } else {
        k += 1;
        v[k] = q;
        z[k] = s;
        z[k + 1] = INF;
        break;
      }
    }
  }

  if (f[v[0]] >= INF) {
    for (let p = 0; p < n; p += 1) {
      out[p] = INF;
    }
    return;
  }

  k = 0;
  for (let p = 0; p < n; p += 1) {
    while (z[k + 1] < p) {
      k += 1;
    }
    const r = v[k];
    const diff = (p - r) * step;
    out[p] = diff * diff + f[r];
  }
}

/**
 * Exact anisotropic 3D Euclidean Distance Transform (center-to-center, matching
 * scipy.ndimage.distance_transform_edt(mask, sampling=spacing)).
 *
 * Returns Float64Array of physical distances in mm (0 for background voxels).
 */
export function euclideanDistanceTransform3D(mask, dims, spacing = [1, 1, 1], { float32 = false } = {}) {
  const [nx, ny, nz] = dims;
  const [sx, sy, sz] = spacing;
  const slice = nx * ny;
  const total = slice * nz;
  const distSq = float32 ? new Float32Array(total) : new Float64Array(total);

  const maxDim = Math.max(nx, ny, nz);
  const f = new Float64Array(maxDim);
  const out = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  // Pass 1: along X
  for (let iz = 0; iz < nz; iz += 1) {
    const zBase = iz * slice;
    for (let iy = 0; iy < ny; iy += 1) {
      const row = zBase + iy * nx;
      let anyFg = false;
      for (let ix = 0; ix < nx; ix += 1) {
        if (mask[row + ix]) {
          anyFg = true;
          f[ix] = INF;
        } else {
          f[ix] = 0;
        }
      }
      if (!anyFg) {
        continue;
      }
      edt1d(f, out, nx, sx, v, z);
      for (let ix = 0; ix < nx; ix += 1) {
        distSq[row + ix] = out[ix];
      }
    }
  }

  // Pass 2: along Y
  for (let iz = 0; iz < nz; iz += 1) {
    const zBase = iz * slice;
    for (let ix = 0; ix < nx; ix += 1) {
      let anyNonZero = false;
      for (let iy = 0; iy < ny; iy += 1) {
        const val = distSq[zBase + iy * nx + ix];
        f[iy] = val;
        if (val > 0) {
          anyNonZero = true;
        }
      }
      if (!anyNonZero) {
        continue;
      }
      edt1d(f, out, ny, sy, v, z);
      for (let iy = 0; iy < ny; iy += 1) {
        distSq[zBase + iy * nx + ix] = out[iy];
      }
    }
  }

  // Pass 3: along Z
  for (let iy = 0; iy < ny; iy += 1) {
    const yBase = iy * nx;
    for (let ix = 0; ix < nx; ix += 1) {
      const col = yBase + ix;
      let anyNonZero = false;
      for (let iz = 0; iz < nz; iz += 1) {
        const val = distSq[iz * slice + col];
        f[iz] = val;
        if (val > 0) {
          anyNonZero = true;
        }
      }
      if (!anyNonZero) {
        continue;
      }
      edt1d(f, out, nz, sz, v, z);
      for (let iz = 0; iz < nz; iz += 1) {
        const val = out[iz];
        distSq[iz * slice + col] = val > 0 && val < INF ? Math.sqrt(val) : 0;
      }
    }
  }

  return distSq;
}

// 27 candidate subvoxel offsets in {-0.5, 0, +0.5}^3 (origin first).
const SUBVOXEL_OFFSETS = [];
SUBVOXEL_OFFSETS.push([0, 0, 0]);
for (const dz of [-0.5, 0, 0.5]) {
  for (const dy of [-0.5, 0, 0.5]) {
    for (const dx of [-0.5, 0, 0.5]) {
      if (dx !== 0 || dy !== 0 || dz !== 0) {
        SUBVOXEL_OFFSETS.push([dx, dy, dz]);
      }
    }
  }
}

/**
 * Distance from continuous voxel-space point (cx, cy, cz) to the inscribed ellipsoid
 * of background voxel (qx, qy, qz) along the ray c -> q.
 * Exact 0.5*s boundary along axes without the diagonal -sqrt(3)*0.5*s cube corner pinch.
 */
function voxelEllipsoidDistanceMm(cx, cy, cz, qx, qy, qz, sx, sy, sz) {
  const vx = cx - qx;
  const vy = cy - qy;
  const vz = cz - qz;
  const voxNorm = Math.hypot(vx, vy, vz);
  if (voxNorm <= 0.5) {
    return 0;
  }
  const physDist = Math.hypot(vx * sx, vy * sy, vz * sz);
  return physDist * (1 - 0.5 / voxNorm);
}

/**
 * Minimum physical clearance from a continuous voxel-space point (cx, cy, cz)
 * to background voxels (using a single consistent voxel-inscribed-ellipsoid metric
 * for both the initial axis-ray bound and the 3D scan) and to the 6 FOV boundary
 * slabs, returning `{ radiusMm, cropCensored }`.
 */
export function pointToBackgroundBoxDistance(
  mask,
  dims,
  spacing,
  cx,
  cy,
  cz,
  originalDims = null,
  cropOffset = [0, 0, 0],
) {
  const [nx, ny, nz] = dims;
  const [sx, sy, sz] = spacing;
  const slice = nx * ny;
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  const iz = Math.round(cz);

  if (ix < 0 || ix >= nx || iy < 0 || iy >= ny || iz < 0 || iz >= nz) {
    return { radiusMm: 0, cropCensored: true };
  }

  // Distance to the 6 original field-of-view boundary planes.
  let fovBound = INF;
  if (originalDims) {
    const [onx, ony, onz] = originalDims;
    const [ox, oy, oz] = cropOffset;
    const gx = cx + ox;
    const gy = cy + oy;
    const gz = cz + oz;
    const dFov = Math.min(
      (gx + 0.5) * sx,
      (onx - 0.5 - gx) * sx,
      (gy + 0.5) * sy,
      (ony - 0.5 - gy) * sy,
      (gz + 0.5) * sz,
      (onz - 0.5 - gz) * sz,
    );
    fovBound = Math.max(0, dFov);
  }

  // Tight initial upper bound by shooting 6 axis-aligned rays to the first background voxel
  // using the exact same ellipsoid distance metric as the 3D scan below.
  let bestDist = fovBound;
  let cropCensored = originalDims !== null;

  const castAxis = (dx, dy, dz, stepSize) => {
    let x = ix;
    let y = iy;
    let z = iz;
    while (true) {
      x += dx;
      y += dy;
      z += dz;
      if (x < 0 || x >= nx || y < 0 || y >= ny || z < 0 || z >= nz) {
        const edge = voxelEllipsoidDistanceMm(cx, cy, cz, x, y, z, sx, sy, sz);
        if (edge < bestDist) {
          bestDist = edge;
          cropCensored = false;
        }
        return;
      }
      if (!mask[z * slice + y * nx + x]) {
        const dist = voxelEllipsoidDistanceMm(cx, cy, cz, x, y, z, sx, sy, sz);
        if (dist < bestDist) {
          bestDist = dist;
          cropCensored = false;
        }
        return;
      }
      const lower =
        dx !== 0
          ? Math.max(Math.abs(cx - x) - 0.5, 0) * stepSize
          : dy !== 0
            ? Math.max(Math.abs(cy - y) - 0.5, 0) * stepSize
            : Math.max(Math.abs(cz - z) - 0.5, 0) * stepSize;
      if (lower >= bestDist) {
        return;
      }
    }
  };

  castAxis(-1, 0, 0, sx);
  castAxis(1, 0, 0, sx);
  castAxis(0, -1, 0, sy);
  castAxis(0, 1, 0, sy);
  castAxis(0, 0, -1, sz);
  castAxis(0, 0, 1, sz);

  let bestSq = bestDist * bestDist;
  const rx = Math.ceil(bestDist / sx + 0.5);
  const ry = Math.ceil(bestDist / sy + 0.5);
  const rz = Math.ceil(bestDist / sz + 0.5);

  const x0 = Math.max(0, Math.floor(cx - rx));
  const x1 = Math.min(nx - 1, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const y1 = Math.min(ny - 1, Math.ceil(cy + ry));
  const z0 = Math.max(0, Math.floor(cz - rz));
  const z1 = Math.min(nz - 1, Math.ceil(cz + rz));

  for (let qz = z0; qz <= z1; qz += 1) {
    const vz = cz - qz;
    const dz = vz * sz;
    const dzMin = Math.max(Math.abs(vz) - 0.5, 0) * sz;
    if (dzMin * dzMin >= bestSq) {
      continue;
    }
    const zBase = qz * slice;
    for (let qy = y0; qy <= y1; qy += 1) {
      const vy = cy - qy;
      const dy = vy * sy;
      const dyMin = Math.max(Math.abs(vy) - 0.5, 0) * sy;
      if (dzMin * dzMin + dyMin * dyMin >= bestSq) {
        continue;
      }
      const row = zBase + qy * nx;
      for (let qx = x0; qx <= x1; qx += 1) {
        if (mask[row + qx]) {
          continue;
        }
        const vx = cx - qx;
        const dx = vx * sx;
        const voxNorm = Math.hypot(vx, vy, vz);
        if (voxNorm <= 0.5) {
          bestSq = 0;
          cropCensored = false;
          continue;
        }
        const physDist = Math.hypot(dx, dy, dz);
        const r = physDist * (1 - 0.5 / voxNorm);
        const rSq = r * r;
        if (rSq < bestSq) {
          bestSq = rSq;
          cropCensored = false;
        }
      }
    }
  }

  const radiusMm = Math.sqrt(bestSq);
  // If the FOV boundary ties or strictly limits the inscribed sphere, mark cropCensored.
  const isFovBinding = originalDims !== null && fovBound <= radiusMm + 1e-9;
  return {
    radiusMm: Math.min(radiusMm, fovBound),
    cropCensored: cropCensored || isFovBinding,
  };
}

/**
 * Estimates the maximal inscribed sphere radius near centerline voxel (ix, iy, iz)
 * by evaluating subvoxel offsets projected onto the plane normal to the local tangent
 * and clamped inside the centerline voxel box [-0.5, 0.5]^3.
 *
 * Recovers exact boundary width on both 1-voxel tubes (0.5 * s radius) and
 * 2-voxel even-width tubes (1.0 * s radius when centered on the shared face).
 */
export function subvoxelInscribedRadius(
  mask,
  dims,
  spacing,
  ix,
  iy,
  iz,
  tangent = null,
  originalDims = null,
  cropOffset = [0, 0, 0],
) {
  const [sx, sy, sz] = spacing;
  let tx = 0;
  let ty = 0;
  let tz = 0;
  let hasTangent = false;
  if (tangent) {
    const norm = Math.hypot(tangent[0], tangent[1], tangent[2]);
    if (norm > 1e-9) {
      tx = tangent[0] / norm;
      ty = tangent[1] / norm;
      tz = tangent[2] / norm;
      hasTangent = true;
    }
  }

  let bestRadius = -1;
  let bestCensored = false;
  let bestCenter = [ix, iy, iz];

  for (let i = 0; i < SUBVOXEL_OFFSETS.length; i += 1) {
    let [dx, dy, dz] = SUBVOXEL_OFFSETS[i];
    if (hasTangent && (dx !== 0 || dy !== 0 || dz !== 0)) {
      // Project physical offset onto plane normal to tangent, then map back to voxel units.
      const px = dx * sx;
      const py = dy * sy;
      const pz = dz * sz;
      const proj = px * tx + py * ty + pz * tz;
      dx = (px - proj * tx) / sx;
      dy = (py - proj * ty) / sy;
      dz = (pz - proj * tz) / sz;
      const maxAbs = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
      if (maxAbs < 1e-6) {
        continue;
      }
      if (maxAbs > 0.5) {
        const s = 0.5 / maxAbs;
        dx *= s;
        dy *= s;
        dz *= s;
      }
    }
    const cx = ix + dx;
    const cy = iy + dy;
    const cz = iz + dz;
    const res = pointToBackgroundBoxDistance(
      mask,
      dims,
      spacing,
      cx,
      cy,
      cz,
      originalDims,
      cropOffset,
    );
    if (res.radiusMm > bestRadius + 1e-12) {
      bestRadius = res.radiusMm;
      bestCensored = res.cropCensored;
      bestCenter = [cx, cy, cz];
    }
  }

  return {
    radiusMm: Math.max(0, bestRadius),
    diameterMm: Math.max(0, 2 * bestRadius),
    cropCensored: bestCensored,
    centerVox: bestCenter,
  };
}

export function sampleMaskTrilinear(mask, dims, x, y, z) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const z0 = Math.floor(z);
  const fx = x - x0;
  const fy = y - y0;
  const fz = z - z0;
  const at = (ix, iy, iz) =>
    ix >= 0 && ix < nx && iy >= 0 && iy < ny && iz >= 0 && iz < nz
      ? mask[iz * slice + iy * nx + ix]
      : 0;
  const c00 = at(x0, y0, z0) * (1 - fx) + at(x0 + 1, y0, z0) * fx;
  const c10 = at(x0, y0 + 1, z0) * (1 - fx) + at(x0 + 1, y0 + 1, z0) * fx;
  const c01 = at(x0, y0, z0 + 1) * (1 - fx) + at(x0 + 1, y0, z0 + 1) * fx;
  const c11 = at(x0, y0 + 1, z0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1, z0 + 1) * fx;
  const c0 = c00 * (1 - fy) + c10 * fy;
  const c1 = c01 * (1 - fy) + c11 * fy;
  return c0 * (1 - fz) + c1 * fz;
}

// Preserve the browser's original [cos(angle), sin(angle)] pairs for angle =
// 2 * Math.PI * k / 16 (Node 22.23.5 x64). A one-bit difference in sin(9π/8)
// on ARM64 can flip a bisection decision and change the exported diameter map.
const RAY_DIRECTIONS = [
  [1, 0],
  [0.9238795325112867, 0.3826834323650898],
  [0.7071067811865476, 0.7071067811865475],
  [0.38268343236508984, 0.9238795325112867],
  [6.123233995736766e-17, 1],
  [-0.3826834323650897, 0.9238795325112867],
  [-0.7071067811865475, 0.7071067811865476],
  [-0.9238795325112867, 0.3826834323650899],
  [-1, 1.2246467991473532e-16],
  [-0.9238795325112868, -0.38268343236508967],
  [-0.7071067811865477, -0.7071067811865475],
  [-0.38268343236509034, -0.9238795325112865],
  [-1.8369701987210297e-16, -1],
  [0.38268343236509, -0.9238795325112866],
  [0.7071067811865474, -0.7071067811865477],
  [0.9238795325112865, -0.3826834323650904],
];
const CROSS_SECTION_RAYS = RAY_DIRECTIONS.length;

export const ISO_THRESHOLD = 0.5 - 1e-12;

/**
 * Casts a single ray from continuous voxel point (px, py, pz) along a unit physical
 * direction (dx, dy, dz) in mm and returns the exact distance (mm) to the first
 * trilinear < 0.5 crossing (or the FOV boundary if censored).
 *
 * Traverses unit trilinear cells [ix, ix+1] x [iy, iy+1] x [iz, iz+1] via 3D DDA and
 * splits each cell's trilinear cubic polynomial at its real extrema so every dip
 * below 0.5 is bracketed monotonically before bisection (using a 1e-12 roundoff
 * guard so rays grazing an exact 0.5 saddle or reaching a foreground FOV face do not
 * trigger spurious crossings).
 */
export function castMaskIsoRay(
  mask,
  dims,
  spacing,
  px,
  py,
  pz,
  dx,
  dy,
  dz,
  originalDims = null,
  cropOffset = [0, 0, 0],
) {
  const [nx, ny, nz] = dims;
  const [sx, sy, sz] = spacing;
  const slice = nx * ny;
  const maxRayMm = Math.hypot(nx * sx, ny * sy, nz * sz);

  if (sampleMaskTrilinear(mask, dims, px, py, pz) < ISO_THRESHOLD) {
    return { rMm: 0, fovHit: false };
  }

  let limit = maxRayMm;
  if (originalDims) {
    const [onx, ony, onz] = originalDims;
    const [ox, oy, oz] = cropOffset;
    const gx = px + ox;
    const gy = py + oy;
    const gz = pz + oz;
    if (dx > 1e-12) limit = Math.min(limit, ((onx - 0.5 - gx) * sx) / dx);
    else if (dx < -1e-12) limit = Math.min(limit, ((-0.5 - gx) * sx) / dx);
    if (dy > 1e-12) limit = Math.min(limit, ((ony - 0.5 - gy) * sy) / dy);
    else if (dy < -1e-12) limit = Math.min(limit, ((-0.5 - gy) * sy) / dy);
    if (dz > 1e-12) limit = Math.min(limit, ((onz - 0.5 - gz) * sz) / dz);
    else if (dz < -1e-12) limit = Math.min(limit, ((-0.5 - gz) * sz) / dz);
    limit = Math.max(0, limit);
  }
  if (limit <= 1e-12) {
    return { rMm: 0, fovHit: Boolean(originalDims) };
  }

  const invSx = dx / sx;
  const invSy = dy / sy;
  const invSz = dz / sz;

  const initAxis = (p, invS) => {
    if (invS > 1e-12) {
      const nextIdx = Math.floor(p) + 1;
      return { tMax: (nextIdx - p) / invS, tDelta: 1 / invS };
    }
    if (invS < -1e-12) {
      const fp = Math.floor(p);
      const nextIdx = fp === p ? fp - 1 : fp;
      return { tMax: (nextIdx - p) / invS, tDelta: -1 / invS };
    }
    return { tMax: INF, tDelta: INF };
  };

  const ax = initAxis(px, invSx);
  const ay = initAxis(py, invSy);
  const az = initAxis(pz, invSz);
  let tMaxX = ax.tMax;
  let tMaxY = ay.tMax;
  let tMaxZ = az.tMax;

  const corner = (ix, iy, iz) =>
    ix >= 0 && ix < nx && iy >= 0 && iy < ny && iz >= 0 && iz < nz
      ? mask[iz * slice + iy * nx + ix]
        ? 1
        : 0
      : 0;

  const maxCells = nx + ny + nz + 6;
  let r = 0;

  for (let cell = 0; cell < maxCells && r < limit - 1e-12; cell += 1) {
    const tExit = Math.min(tMaxX, tMaxY, tMaxZ, limit);
    const dt = tExit - r;
    if (dt > 1e-12) {
      const rMid = r + 0.5 * dt;
      const ix = Math.floor(px + rMid * invSx);
      const iy = Math.floor(py + rMid * invSy);
      const iz = Math.floor(pz + rMid * invSz);

      const c000 = corner(ix, iy, iz);
      const c100 = corner(ix + 1, iy, iz);
      const c010 = corner(ix, iy + 1, iz);
      const c110 = corner(ix + 1, iy + 1, iz);
      const c001 = corner(ix, iy, iz + 1);
      const c101 = corner(ix + 1, iy, iz + 1);
      const c011 = corner(ix, iy + 1, iz + 1);
      const c111 = corner(ix + 1, iy + 1, iz + 1);
      const cSum = c000 + c100 + c010 + c110 + c001 + c101 + c011 + c111;

      if (cSum === 0) {
        return { rMm: r, fovHit: false };
      }
      if (cSum < 8) {
        const u0 = px + r * invSx - ix;
        const v0 = py + r * invSy - iy;
        const w0 = pz + r * invSz - iz;
        const du = invSx * dt;
        const dv = invSy * dt;
        const dw = invSz * dt;

        const a0 = c000;
        const a1 = c100 - c000;
        const a2 = c010 - c000;
        const a3 = c001 - c000;
        const a4 = c110 - c100 - c010 + c000;
        const a5 = c101 - c100 - c001 + c000;
        const a6 = c011 - c010 - c001 + c000;
        const a7 = c111 - c110 - c101 - c011 + c100 + c010 + c001 - c000;

        // Trilinear value along tau in [0, 1]: g(tau) = A*tau^3 + B*tau^2 + C*tau + D.
        const A = a7 * du * dv * dw;
        const B =
          (a4 + a7 * w0) * du * dv +
          (a5 + a7 * v0) * du * dw +
          (a6 + a7 * u0) * dv * dw;
        const C =
          (a1 + a4 * v0 + a5 * w0 + a7 * v0 * w0) * du +
          (a2 + a4 * u0 + a6 * w0 + a7 * u0 * w0) * dv +
          (a3 + a5 * u0 + a6 * v0 + a7 * u0 * v0) * dw;
        const D =
          a0 +
          a1 * u0 +
          a2 * v0 +
          a3 * w0 +
          a4 * u0 * v0 +
          a5 * u0 * w0 +
          a6 * v0 * w0 +
          a7 * u0 * v0 * w0;

        if (D < ISO_THRESHOLD) {
          return { rMm: r, fovHit: false };
        }

        // Find real extrema of g(tau) in (0, 1) from g'(tau) = 3*A*tau^2 + 2*B*tau + C = 0.
        let r1 = -1;
        let r2 = -1;
        if (Math.abs(A) > 1e-12) {
          const disc = B * B - 3 * A * C;
          if (disc > 0) {
            const sqrtDisc = Math.sqrt(disc);
            const q = -B - (B >= 0 ? sqrtDisc : -sqrtDisc);
            if (Math.abs(q) > 1e-15) {
              const t1 = q / (3 * A);
              const t2 = C / q;
              if (t1 > 0 && t1 < 1) r1 = t1;
              if (t2 > 0 && t2 < 1) {
                if (r1 < 0) {
                  r1 = t2;
                } else if (t2 < r1) {
                  r2 = r1;
                  r1 = t2;
                } else {
                  r2 = t2;
                }
              }
            }
          }
        } else if (Math.abs(B) > 1e-12) {
          const t1 = -C / (2 * B);
          if (t1 > 0 && t1 < 1) r1 = t1;
        }

        // Monotonic sub-intervals between consecutive breakpoints [0, (r1), (r2), 1].
        let prevTau = 0;
        let nBps = 1;
        let bp1 = 1;
        let bp2 = 1;
        let bp3 = 1;
        if (r1 > 0) {
          bp1 = r1;
          if (r2 > 0) {
            bp2 = r2;
            bp3 = 1;
            nBps = 3;
          } else {
            bp2 = 1;
            nBps = 2;
          }
        }

        for (let b = 0; b < nBps; b += 1) {
          const curTau = b === 0 ? bp1 : b === 1 ? bp2 : bp3;
          const val = ((A * curTau + B) * curTau + C) * curTau + D;
          if (val < ISO_THRESHOLD) {
            let lo = prevTau;
            let hi = curTau;
            for (let it = 0; it < 16; it += 1) {
              const mid = 0.5 * (lo + hi);
              const fMid = ((A * mid + B) * mid + C) * mid + D;
              if (fMid >= 0.5) {
                lo = mid;
              } else {
                hi = mid;
              }
            }
            return { rMm: r + 0.5 * (lo + hi) * dt, fovHit: false };
          }
          prevTau = curTau;
        }
      }
    }
    r = tExit;
    if (tMaxX <= tExit + 1e-12) tMaxX += ax.tDelta;
    if (tMaxY <= tExit + 1e-12) tMaxY += ay.tDelta;
    if (tMaxZ <= tExit + 1e-12) tMaxZ += az.tDelta;
  }

  if (
    originalDims &&
    sampleMaskTrilinear(mask, dims, px + limit * invSx, py + limit * invSy, pz + limit * invSz) >= ISO_THRESHOLD
  ) {
    return { rMm: limit, fovHit: true };
  }
  return { rMm: limit, fovHit: false };
}

/**
 * Estimates local vessel cross-sectional diameter (mm) at a continuous centerline
 * point (cx, cy, cz) by casting evenly spaced rays in the plane orthogonal to the
 * physical tangent and locating the trilinear 0.5-isosurface crossing.
 *
 * Uses opposing-ray subvoxel recentering (clamped within 0.5 voxels) and takes the
 * median radial distance (robust against rays escaping into adjacent branches), with
 * a 1-voxel inscribed-width floor for single-voxel-wide tubes.
 */
export function crossSectionDiameter(
  mask,
  dims,
  spacing,
  cx,
  cy,
  cz,
  tangent,
  originalDims = null,
  cropOffset = [0, 0, 0],
) {
  const [sx, sy, sz] = spacing;
  const tNorm = tangent ? Math.hypot(tangent[0], tangent[1], tangent[2]) : 0;
  if (tNorm <= 1e-9) {
    return subvoxelInscribedRadius(
      mask,
      dims,
      spacing,
      Math.round(cx),
      Math.round(cy),
      Math.round(cz),
      null,
      originalDims,
      cropOffset,
    );
  }

  const tx = tangent[0] / tNorm;
  const ty = tangent[1] / tNorm;
  const tz = tangent[2] / tNorm;

  const refX = Math.abs(tx) < 0.9 ? 1 : 0;
  const refY = Math.abs(tx) < 0.9 ? 0 : 1;
  let ux = ty * 0 - tz * refY;
  let uy = tz * refX - tx * 0;
  let uz = tx * refY - ty * refX;
  const uNorm = Math.hypot(ux, uy, uz);
  ux /= uNorm;
  uy /= uNorm;
  uz /= uNorm;
  const vx = ty * uz - tz * uy;
  const vy = tz * ux - tx * uz;
  const vz = tx * uy - ty * ux;

  const maxS = Math.max(sx, sy, sz);
  const castRay = (px, py, pz, dx, dy, dz) =>
    castMaskIsoRay(mask, dims, spacing, px, py, pz, dx, dy, dz, originalDims, cropOffset);

  // Opposing-ray subvoxel recentering in the normal plane, clamped within 0.5 voxels.
  let px = cx;
  let py = cy;
  let pz = cz;
  if (sampleMaskTrilinear(mask, dims, px, py, pz) >= ISO_THRESHOLD) {
    const half = CROSS_SECTION_RAYS >> 1;
    for (let iter = 0; iter < 2; iter += 1) {
      let sumU = 0;
      let sumV = 0;
      for (let k = 0; k < half; k += 1) {
        const [ca, sa] = RAY_DIRECTIONS[k];
        const dx = ca * ux + sa * vx;
        const dy = ca * uy + sa * vy;
        const dz = ca * uz + sa * vz;
        const rPos = castRay(px, py, pz, dx, dy, dz).rMm;
        const rNeg = castRay(px, py, pz, -dx, -dy, -dz).rMm;
        const shift = 0.5 * (rPos - rNeg);
        sumU += shift * ca;
        sumV += shift * sa;
      }
      const du = sumU / (half * 0.5);
      const dv = sumV / (half * 0.5);
      let dVoxX = (px + (du * ux + dv * vx) / sx) - cx;
      let dVoxY = (py + (du * uy + dv * vy) / sy) - cy;
      let dVoxZ = (pz + (du * uz + dv * vz) / sz) - cz;
      const maxAbs = Math.max(Math.abs(dVoxX), Math.abs(dVoxY), Math.abs(dVoxZ));
      if (maxAbs > 0.5) {
        const scale = 0.5 / maxAbs;
        dVoxX *= scale;
        dVoxY *= scale;
        dVoxZ *= scale;
      }
      const candX = cx + dVoxX;
      const candY = cy + dVoxY;
      const candZ = cz + dVoxZ;
      if (sampleMaskTrilinear(mask, dims, candX, candY, candZ) >= ISO_THRESHOLD) {
        px = candX;
        py = candY;
        pz = candZ;
      }
    }
  }

  const radii = new Float64Array(CROSS_SECTION_RAYS);
  let fovHitCount = 0;
  for (let k = 0; k < CROSS_SECTION_RAYS; k += 1) {
    const [ca, sa] = RAY_DIRECTIONS[k];
    const dx = ca * ux + sa * vx;
    const dy = ca * uy + sa * vy;
    const dz = ca * uz + sa * vz;
    const hit = castRay(px, py, pz, dx, dy, dz);
    radii[k] = hit.rMm;
    if (hit.fovHit) {
      fovHitCount += 1;
    }
  }

  radii.sort();
  const mid = CROSS_SECTION_RAYS >> 1;
  let radiusMm = 0.5 * (radii[mid - 1] + radii[mid]);
  let cropCensored = fovHitCount > 0;

  // On 1-voxel-wide vessels, trilinear interpolation rounds corners slightly inward
  // (~0.87x axis width); keep at least the exact single-point inscribed clearance.
  if (2 * radiusMm < 1.2 * maxS) {
    const inscribed = pointToBackgroundBoxDistance(
      mask,
      dims,
      spacing,
      px,
      py,
      pz,
      originalDims,
      cropOffset,
    );
    if (inscribed.radiusMm > radiusMm) {
      radiusMm = inscribed.radiusMm;
      cropCensored = cropCensored || inscribed.cropCensored;
    }
  }

  return {
    radiusMm: Math.max(0, radiusMm),
    diameterMm: Math.max(0, 2 * radiusMm),
    cropCensored,
    centerVox: [px, py, pz],
  };
}
