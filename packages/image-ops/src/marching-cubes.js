// Canonical Lorensen & Cline (1987) Marching Cubes lookup table and surface/mesh primitives.
// Pure ES module, zero external dependencies.
import MC_TRI_TABLE from './data/marching_cubes.json' with { type: 'json' };

export { MC_TRI_TABLE };

export const CUBE_OFFSETS = Object.freeze([
  Object.freeze([0, 0, 0]),
  Object.freeze([1, 0, 0]),
  Object.freeze([0, 1, 0]),
  Object.freeze([1, 1, 0]),
  Object.freeze([0, 0, 1]),
  Object.freeze([1, 0, 1]),
  Object.freeze([0, 1, 1]),
  Object.freeze([1, 1, 1]),
]);

export const MC_EDGE_MID_OFFSETS = Object.freeze(
  [
    [0, 1], [1, 3], [2, 3], [0, 2],
    [4, 5], [5, 7], [6, 7], [4, 6],
    [0, 4], [1, 5], [3, 7], [2, 6],
  ].map(([a, b]) => Object.freeze([
    0.5 * (CUBE_OFFSETS[a][0] + CUBE_OFFSETS[b][0]),
    0.5 * (CUBE_OFFSETS[a][1] + CUBE_OFFSETS[b][1]),
    0.5 * (CUBE_OFFSETS[a][2] + CUBE_OFFSETS[b][2]),
  ])),
);

/**
 * Precompute the exact physical triangle area (mm^2) for each of the 256 Marching Cubes
 * cell configurations given orthogonal physical spacings `(dx, dy, dz)` in mm.
 */
export function buildCaseAreaTable(dx, dy, dz) {
  const areas = new Float64Array(256);
  for (let bits = 0; bits < 256; bits += 1) {
    const tris = MC_TRI_TABLE[bits];
    if (!tris || !tris.length) continue;
    let sum = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const p0 = MC_EDGE_MID_OFFSETS[tris[t]];
      const p1 = MC_EDGE_MID_OFFSETS[tris[t + 1]];
      const p2 = MC_EDGE_MID_OFFSETS[tris[t + 2]];
      const ax = (p1[0] - p0[0]) * dx;
      const ay = (p1[1] - p0[1]) * dy;
      const az = (p1[2] - p0[2]) * dz;
      const bx = (p2[0] - p0[0]) * dx;
      const by = (p2[1] - p0[1]) * dy;
      const bz = (p2[2] - p0[2]) * dz;
      const cx = ay * bz - az * by;
      const cy = az * bx - ax * bz;
      const cz = ax * by - ay * bx;
      sum += 0.5 * Math.hypot(cx, cy, cz);
    }
    areas[bits] = sum;
  }
  return areas;
}

/**
 * Compute physical surface area (mm^2) at isovalue 0.5 via Lorensen & Cline Marching Cubes
 * on a replicate-padded dual lattice, optionally weighted by VOI corner occupancy.
 */
export function computeSurfaceAreaMm2(seg, dims, spacingMm, voiMask = null, { preMaskedVoi = false } = {}) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const dx = Array.isArray(spacingMm) ? spacingMm[0] : spacingMm.dx;
  const dy = Array.isArray(spacingMm) ? spacingMm[1] : spacingMm.dy;
  const dz = Array.isArray(spacingMm) ? spacingMm[2] : spacingMm.dz;
  const caseArea = buildCaseAreaTable(dx, dy, dz);

  let areaMm2 = 0;
  for (let iz = -1; iz < nz; iz += 1) {
    const z0 = iz < 0 ? 0 : iz;
    const z1 = iz + 1 >= nz ? nz - 1 : iz + 1;
    const wz = iz < 0 || iz === nz - 1 ? 0.5 : 1.0;
    const z0Off = z0 * xy;
    const z1Off = z1 * xy;

    for (let iy = -1; iy < ny; iy += 1) {
      const y0 = iy < 0 ? 0 : iy;
      const y1 = iy + 1 >= ny ? ny - 1 : iy + 1;
      const wyz = wz * (iy < 0 || iy === ny - 1 ? 0.5 : 1.0);
      const y0z0 = z0Off + y0 * nx;
      const y1z0 = z0Off + y1 * nx;
      const y0z1 = z1Off + y0 * nx;
      const y1z1 = z1Off + y1 * nx;

      for (let ix = -1; ix < nx; ix += 1) {
        const x0 = ix < 0 ? 0 : ix;
        const x1 = ix + 1 >= nx ? nx - 1 : ix + 1;
        const bits =
          (seg[y0z0 + x0] ? 1 : 0)
          | ((seg[y0z0 + x1] ? 1 : 0) << 1)
          | ((seg[y1z0 + x0] ? 1 : 0) << 2)
          | ((seg[y1z0 + x1] ? 1 : 0) << 3)
          | ((seg[y0z1 + x0] ? 1 : 0) << 4)
          | ((seg[y0z1 + x1] ? 1 : 0) << 5)
          | ((seg[y1z1 + x0] ? 1 : 0) << 6)
          | ((seg[y1z1 + x1] ? 1 : 0) << 7);
        if (bits === 0 || bits === 255) continue;

        const wxyz = wyz * (ix < 0 || ix === nx - 1 ? 0.5 : 1.0);
        if (!voiMask) {
          areaMm2 += wxyz * caseArea[bits];
        } else {
          const inVoi =
            (voiMask[y0z0 + x0] ? 1 : 0)
            + (voiMask[y0z0 + x1] ? 1 : 0)
            + (voiMask[y1z0 + x0] ? 1 : 0)
            + (voiMask[y1z0 + x1] ? 1 : 0)
            + (voiMask[y0z1 + x0] ? 1 : 0)
            + (voiMask[y0z1 + x1] ? 1 : 0)
            + (voiMask[y1z1 + x0] ? 1 : 0)
            + (voiMask[y1z1 + x1] ? 1 : 0);
          if (preMaskedVoi) {
            if (inVoi === 8) areaMm2 += wxyz * caseArea[bits];
          } else if (inVoi > 0) {
            areaMm2 += wxyz * (inVoi / 8) * caseArea[bits];
          }
        }
      }
    }
  }
  return areaMm2;
}

/**
 * Extract physical-space IBSI Marching Cubes mesh volume, surface area, sphericity,
 * vertices, and triangles on a component's 1-voxel zero-padded bounding box.
 */
export function computeIbsiMeshMetrics(voxels, bbox, affine, originMm) {
  const [minX, minY, minZ, maxX, maxY, maxZ] = bbox;
  const gx = maxX - minX + 2;
  const gy = maxY - minY + 2;
  const gz = maxZ - minZ + 2;
  const grid = new Uint8Array(gx * gy * gz);
  const gSlice = gx * gy;
  for (let i = 0; i < voxels.length; i += 1) {
    const [x, y, z] = voxels[i];
    grid[(x - minX + 1) + gx * (y - minY + 1) + gSlice * (z - minZ + 1)] = 1;
  }

  let areaMm2 = 0;
  let signedVol6 = 0;
  const vertMap = new Map();
  const trianglesMm = [];

  for (let iz = 0; iz < gz - 1; iz += 1) {
    const zBase = iz * gSlice;
    const vz0 = minZ - 1 + iz;
    for (let iy = 0; iy < gy - 1; iy += 1) {
      const yBase = zBase + iy * gx;
      const vy0 = minY - 1 + iy;
      for (let ix = 0; ix < gx - 1; ix += 1) {
        const base = yBase + ix;
        const bits =
          grid[base]
          | (grid[base + 1] << 1)
          | (grid[base + gx] << 2)
          | (grid[base + gx + 1] << 3)
          | (grid[base + gSlice] << 4)
          | (grid[base + gSlice + 1] << 5)
          | (grid[base + gSlice + gx] << 6)
          | (grid[base + gSlice + gx + 1] << 7);
        const tris = MC_TRI_TABLE[bits];
        if (!tris.length) continue;

        const vx0 = minX - 1 + ix;
        const edgeVertex = (e) => {
          const m = MC_EDGE_MID_OFFSETS[e];
          const hx = 2 * vx0 + Math.round(2 * m[0]);
          const hy = 2 * vy0 + Math.round(2 * m[1]);
          const hz = 2 * vz0 + Math.round(2 * m[2]);
          const key = `${hx},${hy},${hz}`;
          let pt = vertMap.get(key);
          if (!pt) {
            const px = vx0 + m[0];
            const py = vy0 + m[1];
            const pz = vz0 + m[2];
            pt = [
              affine[0][0] * px + affine[0][1] * py + affine[0][2] * pz + affine[0][3],
              affine[1][0] * px + affine[1][1] * py + affine[1][2] * pz + affine[1][3],
              affine[2][0] * px + affine[2][1] * py + affine[2][2] * pz + affine[2][3],
            ];
            vertMap.set(key, pt);
          }
          return pt;
        };

        for (let t = 0; t < tris.length; t += 3) {
          const p0 = edgeVertex(tris[t]);
          const p1 = edgeVertex(tris[t + 1]);
          const p2 = edgeVertex(tris[t + 2]);
          const e1x = p1[0] - p0[0];
          const e1y = p1[1] - p0[1];
          const e1z = p1[2] - p0[2];
          const e2x = p2[0] - p0[0];
          const e2y = p2[1] - p0[1];
          const e2z = p2[2] - p0[2];
          const nx = e1y * e2z - e1z * e2y;
          const ny = e1z * e2x - e1x * e2z;
          const nz = e1x * e2y - e1y * e2x;
          const area2 = Math.hypot(nx, ny, nz);
          if (area2 > 1e-15) {
            areaMm2 += 0.5 * area2;
            trianglesMm.push([p0, p1, p2]);
          }

          const ax = p0[0] - originMm[0];
          const ay = p0[1] - originMm[1];
          const az = p0[2] - originMm[2];
          const bx = p1[0] - originMm[0];
          const by = p1[1] - originMm[1];
          const bz = p1[2] - originMm[2];
          const cx = p2[0] - originMm[0];
          const cy = p2[1] - originMm[1];
          const cz = p2[2] - originMm[2];
          signedVol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
        }
      }
    }
  }

  const meshVolumeMm3 = Math.abs(signedVol6) / 6;
  const rawSphericity = areaMm2 > 0
    ? (Math.cbrt(Math.PI) * Math.pow(6 * meshVolumeMm3, 2 / 3)) / areaMm2
    : 0;
  return {
    meshVolumeMm3,
    meshVolumeMl: meshVolumeMm3 * 1e-3,
    surfaceAreaMm2: areaMm2,
    sphericity: Math.min(1, Math.max(0, rawSphericity)),
    verticesMm: Array.from(vertMap.values()),
    trianglesMm,
  };
}
