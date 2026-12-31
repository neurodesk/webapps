// Marching Cubes surface area, signed mesh volume, and 2D/3D Feret diameter calculator
// matching PyRadiomics cShape.calculate_coefficients (van Griethuysen et al. 2017):
// uses (Z, Y, X) cube corner ordering and 128-case midpoint-symmetric folding
// (cube_idx & 0x80 => cube_idx ^= 0xff with sign_correction = -1).

// Edge midpoints in (dz, dy, dx) order matching PyRadiomics cshape.c vertList[12][3]
const VERT_LIST_ZYX = [
  [0.0, 0.0, 0.5],
  [0.0, 0.5, 1.0],
  [0.0, 1.0, 0.5],
  [0.0, 0.5, 0.0],
  [1.0, 0.0, 0.5],
  [1.0, 0.5, 1.0],
  [1.0, 1.0, 0.5],
  [1.0, 0.5, 0.0],
  [0.5, 0.0, 0.0],
  [0.5, 0.0, 1.0],
  [0.5, 1.0, 1.0],
  [0.5, 1.0, 0.0],
];

// 128-entry Marching Cubes triangle lookup table matching PyRadiomics cshape.c triTable[128][16]
// (derived from Lorensen & Cline 1987 / Paul Bourke, folded across bit 7).
const TRI_TABLE_128 = [
  [-1],
  [0, 8, 3, -1],
  [1, 9, 0, -1],
  [1, 8, 3, 1, 9, 8, -1],
  [1, 2, 10, -1],
  [0, 8, 3, 1, 2, 10, -1],
  [9, 2, 10, 0, 2, 9, -1],
  [2, 8, 3, 2, 10, 8, 10, 9, 8, -1],
  [11, 2, 3, -1],
  [11, 2, 0, 0, 8, 11, -1],
  [1, 9, 0, 11, 2, 3, -1],
  [11, 2, 1, 1, 9, 11, 9, 8, 11, -1],
  [3, 10, 1, 11, 10, 3, -1],
  [10, 1, 0, 0, 8, 10, 8, 11, 10, -1],
  [9, 0, 3, 3, 11, 9, 11, 10, 9, -1],
  [9, 8, 10, 11, 10, 8, -1],
  [4, 7, 8, -1],
  [0, 4, 3, 4, 7, 3, -1],
  [1, 9, 0, 4, 7, 8, -1],
  [1, 9, 4, 1, 4, 7, 1, 7, 3, -1],
  [1, 2, 10, 4, 7, 8, -1],
  [3, 4, 7, 3, 0, 4, 1, 2, 10, -1],
  [9, 2, 10, 9, 0, 2, 4, 7, 8, -1],
  [2, 10, 9, 2, 9, 7, 2, 7, 3, 4, 7, 9, -1],
  [4, 7, 8, 11, 2, 3, -1],
  [11, 4, 7, 11, 2, 4, 2, 0, 4, -1],
  [1, 9, 0, 4, 7, 8, 11, 2, 3, -1],
  [4, 7, 11, 9, 4, 11, 11, 2, 9, 1, 9, 2, -1],
  [3, 10, 1, 11, 10, 3, 4, 7, 8, -1],
  [11, 10, 1, 1, 4, 11, 1, 0, 4, 4, 7, 11, -1],
  [4, 7, 8, 9, 0, 3, 3, 11, 9, 11, 10, 9, -1],
  [4, 7, 11, 4, 11, 9, 9, 11, 10, -1],
  [9, 5, 4, -1],
  [9, 5, 4, 0, 8, 3, -1],
  [0, 5, 4, 0, 1, 5, -1],
  [8, 5, 4, 8, 3, 5, 3, 1, 5, -1],
  [1, 2, 10, 9, 5, 4, -1],
  [0, 8, 3, 1, 2, 10, 9, 5, 4, -1],
  [2, 10, 5, 5, 4, 2, 2, 4, 0, -1],
  [2, 10, 5, 3, 2, 5, 3, 5, 4, 8, 3, 4, -1],
  [9, 5, 4, 11, 2, 3, -1],
  [11, 2, 0, 0, 8, 11, 9, 5, 4, -1],
  [0, 5, 4, 0, 1, 5, 11, 2, 3, -1],
  [2, 1, 5, 2, 5, 8, 11, 2, 8, 5, 4, 8, -1],
  [3, 10, 1, 11, 10, 3, 9, 5, 4, -1],
  [5, 4, 9, 10, 1, 0, 0, 8, 10, 8, 11, 10, -1],
  [5, 4, 0, 5, 0, 11, 10, 5, 11, 11, 0, 3, -1],
  [5, 4, 8, 10, 5, 8, 11, 10, 8, -1],
  [7, 8, 9, 5, 7, 9, -1],
  [3, 0, 9, 5, 3, 9, 3, 5, 7, -1],
  [7, 8, 0, 0, 1, 7, 7, 1, 5, -1],
  [1, 5, 7, 1, 7, 3, -1],
  [7, 8, 9, 5, 7, 9, 1, 2, 10, -1],
  [1, 2, 10, 3, 0, 9, 3, 9, 5, 3, 5, 7, -1],
  [0, 2, 8, 8, 2, 5, 8, 5, 7, 2, 10, 5, -1],
  [2, 10, 5, 2, 5, 3, 3, 5, 7, -1],
  [7, 8, 9, 5, 7, 9, 11, 2, 3, -1],
  [9, 5, 7, 9, 7, 2, 0, 9, 2, 7, 11, 2, -1],
  [11, 2, 3, 7, 8, 0, 0, 1, 7, 7, 1, 5, -1],
  [11, 2, 1, 1, 7, 11, 7, 1, 5, -1],
  [7, 8, 9, 5, 7, 9, 3, 10, 1, 11, 10, 3, -1],
  [5, 7, 0, 0, 9, 5, 7, 11, 0, 1, 0, 10, 11, 10, 0, -1],
  [11, 10, 0, 0, 3, 11, 10, 5, 0, 8, 0, 7, 5, 7, 0, -1],
  [10, 5, 11, 5, 7, 11, -1],
  [5, 10, 6, -1],
  [0, 8, 3, 5, 10, 6, -1],
  [1, 9, 0, 5, 10, 6, -1],
  [1, 8, 3, 1, 9, 8, 5, 10, 6, -1],
  [1, 6, 5, 1, 2, 6, -1],
  [1, 6, 5, 1, 2, 6, 0, 8, 3, -1],
  [9, 6, 5, 0, 6, 9, 0, 2, 6, -1],
  [5, 9, 8, 5, 8, 2, 5, 2, 6, 3, 2, 8, -1],
  [11, 2, 3, 5, 10, 6, -1],
  [11, 2, 0, 0, 8, 11, 5, 10, 6, -1],
  [1, 9, 0, 11, 2, 3, 5, 10, 6, -1],
  [5, 10, 6, 11, 2, 1, 1, 9, 11, 9, 8, 11, -1],
  [6, 3, 11, 6, 5, 3, 1, 3, 5, -1],
  [0, 8, 11, 0, 11, 5, 0, 5, 1, 5, 11, 6, -1],
  [3, 11, 6, 0, 3, 6, 0, 6, 5, 0, 5, 9, -1],
  [6, 5, 9, 6, 9, 11, 11, 9, 8, -1],
  [5, 10, 6, 4, 7, 8, -1],
  [0, 4, 3, 4, 7, 3, 5, 10, 6, -1],
  [1, 9, 0, 4, 7, 8, 5, 10, 6, -1],
  [5, 10, 6, 1, 9, 4, 1, 4, 7, 1, 7, 3, -1],
  [1, 6, 5, 1, 2, 6, 4, 7, 8, -1],
  [1, 6, 5, 1, 2, 6, 0, 4, 3, 4, 7, 3, -1],
  [4, 7, 8, 9, 6, 5, 0, 6, 9, 0, 2, 6, -1],
  [7, 3, 9, 4, 7, 9, 3, 2, 9, 5, 9, 6, 2, 6, 9, -1],
  [11, 2, 3, 4, 7, 8, 5, 10, 6, -1],
  [5, 10, 6, 11, 4, 7, 11, 2, 4, 2, 0, 4, -1],
  [1, 9, 0, 4, 7, 8, 11, 2, 3, 5, 10, 6, -1],
  [9, 2, 1, 9, 11, 2, 4, 11, 9, 7, 11, 4, 5, 10, 6, -1],
  [4, 7, 8, 6, 3, 11, 6, 5, 3, 1, 3, 5, -1],
  [5, 1, 11, 5, 11, 6, 1, 0, 11, 7, 11, 4, 0, 4, 11, -1],
  [0, 5, 9, 0, 6, 5, 0, 3, 6, 11, 6, 3, 4, 7, 8, -1],
  [6, 5, 9, 6, 9, 11, 4, 7, 9, 7, 11, 9, -1],
  [9, 10, 4, 4, 10, 6, -1],
  [9, 10, 4, 4, 10, 6, 0, 8, 3, -1],
  [10, 0, 1, 10, 6, 0, 4, 0, 6, -1],
  [8, 3, 1, 8, 1, 6, 4, 8, 6, 6, 1, 10, -1],
  [1, 4, 9, 1, 2, 4, 4, 2, 6, -1],
  [0, 8, 3, 1, 4, 9, 1, 2, 4, 4, 2, 6, -1],
  [0, 2, 4, 4, 2, 6, -1],
  [8, 3, 2, 8, 2, 4, 4, 2, 6, -1],
  [9, 10, 4, 4, 10, 6, 11, 2, 3, -1],
  [11, 2, 0, 0, 8, 11, 9, 10, 4, 4, 10, 6, -1],
  [11, 2, 3, 10, 0, 1, 10, 6, 0, 4, 0, 6, -1],
  [6, 4, 1, 1, 10, 6, 4, 8, 1, 2, 1, 11, 8, 11, 1, -1],
  [9, 6, 4, 9, 3, 6, 9, 1, 3, 11, 6, 3, -1],
  [8, 11, 1, 8, 1, 0, 11, 6, 1, 9, 1, 4, 6, 4, 1, -1],
  [3, 11, 6, 0, 3, 6, 4, 0, 6, -1],
  [6, 4, 8, 6, 8, 11, -1],
  [6, 7, 10, 7, 8, 10, 8, 9, 10, -1],
  [6, 7, 10, 0, 10, 7, 0, 9, 10, 0, 7, 3, -1],
  [6, 7, 10, 1, 10, 7, 1, 7, 8, 0, 1, 8, -1],
  [6, 7, 10, 1, 10, 7, 1, 7, 3, -1],
  [1, 2, 6, 1, 6, 8, 1, 8, 9, 6, 7, 8, -1],
  [2, 6, 9, 1, 2, 9, 6, 7, 9, 3, 0, 9, 7, 3, 9, -1],
  [0, 7, 8, 7, 0, 6, 6, 0, 2, -1],
  [2, 7, 3, 2, 6, 7, -1],
  [11, 2, 3, 6, 7, 10, 7, 8, 10, 8, 9, 10, -1],
  [2, 0, 7, 11, 2, 7, 0, 9, 7, 6, 7, 10, 9, 10, 7, -1],
  [6, 7, 10, 1, 10, 7, 1, 7, 8, 0, 1, 8, 11, 2, 3, -1],
  [11, 2, 1, 1, 7, 11, 10, 6, 1, 1, 6, 7, -1],
  [8, 9, 6, 6, 7, 8, 1, 6, 9, 11, 6, 3, 1, 3, 6, -1],
  [0, 9, 1, 6, 7, 11, -1],
  [0, 7, 8, 7, 0, 6, 0, 3, 11, 11, 6, 0, -1],
  [6, 7, 11, -1],
];

/**
 * Compute exact PyRadiomics cShape SurfaceArea, MeshVolume, and 2D/3D Feret diameters
 * on a 1-voxel zero-padded binary ROI mask.
 *
 * @param {Uint8Array} paddedMask Binary mask of shape [px, py, pz] (Fortran order x + y*px + z*px*py)
 * @param {[number, number, number]} paddedDims [px, py, pz]
 * @param {[number, number, number]} spacing [sx, sy, sz] in mm
 */
export function computeMeshMetrics(paddedMask, paddedDims, spacing) {
  const [px, py, pz] = paddedDims;
  const [sx, sy, sz] = spacing;
  const pxy = px * py;

  let surfaceArea = 0;
  let signedVolume6 = 0;

  // Store unique surface mesh vertices exactly as PyRadiomics cshape.c does:
  // after folding bit 7, corner 7 is always 0, so checking corners 6, 4, 3 records
  // edges 6, 7, 11 once per unique grid edge (no duplicates).
  const vertsX = [];
  const vertsY = [];
  const vertsZ = [];

  for (let z = 0; z < pz - 1; z += 1) {
    const z0 = z * pxy;
    const z1 = (z + 1) * pxy;
    for (let y = 0; y < py - 1; y += 1) {
      const y0 = y * px;
      const y1 = (y + 1) * px;
      for (let x = 0; x < px - 1; x += 1) {
        // PyRadiomics gridAngles in (z, y, x):
        // 0:(0,0,0) 1:(0,0,1) 2:(0,1,1) 3:(0,1,0) 4:(1,0,0) 5:(1,0,1) 6:(1,1,1) 7:(1,1,0)
        let idx = 0;
        if (paddedMask[z0 + y0 + x]) idx |= 1;
        if (paddedMask[z0 + y0 + x + 1]) idx |= 2;
        if (paddedMask[z0 + y1 + x + 1]) idx |= 4;
        if (paddedMask[z0 + y1 + x]) idx |= 8;
        if (paddedMask[z1 + y0 + x]) idx |= 16;
        if (paddedMask[z1 + y0 + x + 1]) idx |= 32;
        if (paddedMask[z1 + y1 + x + 1]) idx |= 64;
        if (paddedMask[z1 + y1 + x]) idx |= 128;

        let signCorrection = 1;
        if (idx & 0x80) {
          idx ^= 0xff;
          signCorrection = -1;
        }

        // Record unique vertices on edges 6 (corner 6), 7 (corner 4), and 11 (corner 3)
        if (idx & 64) {
          vertsZ.push((z + 1.0) * sz);
          vertsY.push((y + 1.0) * sy);
          vertsX.push((x + 0.5) * sx);
        }
        if (idx & 16) {
          vertsZ.push((z + 1.0) * sz);
          vertsY.push((y + 0.5) * sy);
          vertsX.push((x + 0.0) * sx);
        }
        if (idx & 8) {
          vertsZ.push((z + 0.5) * sz);
          vertsY.push((y + 1.0) * sy);
          vertsX.push((x + 0.0) * sx);
        }

        if (idx === 0) continue;
        const tris = TRI_TABLE_128[idx];
        for (let t = 0; tris[t] !== -1; t += 3) {
          const e0 = VERT_LIST_ZYX[tris[t]];
          const e1 = VERT_LIST_ZYX[tris[t + 1]];
          const e2 = VERT_LIST_ZYX[tris[t + 2]];

          // Coordinates in (z, y, x) order matching PyRadiomics cshape.c
          const az = (z + e0[0]) * sz;
          const ay = (y + e0[1]) * sy;
          const ax = (x + e0[2]) * sx;
          const bz = (z + e1[0]) * sz;
          const by = (y + e1[1]) * sy;
          const bx = (x + e1[2]) * sx;
          const cz = (z + e2[0]) * sz;
          const cy = (y + e2[1]) * sy;
          const cx = (x + e2[2]) * sx;

          // Signed tetrahedron 6*V = sign_correction * ((a x b) . c)
          const ab0 = ay * bx - by * ax;
          const ab1 = ax * bz - bx * az;
          const ab2 = az * by - bz * ay;
          signedVolume6 += signCorrection * (ab0 * cz + ab1 * cy + ab2 * cx);

          // Triangle surface area = 0.5 * |(a - c) x (b - c)|
          const ac0 = az - cz;
          const ac1 = ay - cy;
          const ac2 = ax - cx;
          const bc0 = bz - cz;
          const bc1 = by - cy;
          const bc2 = bx - cx;
          const nxv = ac1 * bc2 - bc1 * ac2;
          const nyv = ac2 * bc0 - bc2 * ac0;
          const nzv = ac0 * bc1 - bc0 * ac1;
          surfaceArea += 0.5 * Math.sqrt(nxv * nxv + nyv * nyv + nzv * nzv);
        }
      }
    }
  }

  const meshVolume = signedVolume6 / 6;

  // Compute exact 3D and 2D (Slice=XY, Column=XZ, Row=YZ) maximum pairwise distances
  const nVerts = vertsX.length;
  let max3DSq = 0;
  let maxSliceSq = 0;
  let maxColSq = 0;
  let maxRowSq = 0;

  const byZ = new Map();
  const byY = new Map();
  const byX = new Map();
  for (let i = 0; i < nVerts; i += 1) {
    const kz = vertsZ[i];
    const ky = vertsY[i];
    const kx = vertsX[i];
    let lz = byZ.get(kz); if (!lz) { lz = []; byZ.set(kz, lz); } lz.push(i);
    let ly = byY.get(ky); if (!ly) { ly = []; byY.set(ky, ly); } ly.push(i);
    let lx = byX.get(kx); if (!lx) { lx = []; byX.set(kx, lx); } lx.push(i);
  }

  for (const list of byZ.values()) {
    const m = list.length;
    for (let a = 0; a < m; a += 1) {
      const ia = list[a];
      const xa = vertsX[ia], ya = vertsY[ia];
      for (let b = a + 1; b < m; b += 1) {
        const ib = list[b];
        const dx = xa - vertsX[ib];
        const dy = ya - vertsY[ib];
        const d2 = dx * dx + dy * dy;
        if (d2 > maxSliceSq) maxSliceSq = d2;
      }
    }
  }
  for (const list of byY.values()) {
    const m = list.length;
    for (let a = 0; a < m; a += 1) {
      const ia = list[a];
      const xa = vertsX[ia], za = vertsZ[ia];
      for (let b = a + 1; b < m; b += 1) {
        const ib = list[b];
        const dx = xa - vertsX[ib];
        const dz = za - vertsZ[ib];
        const d2 = dx * dx + dz * dz;
        if (d2 > maxColSq) maxColSq = d2;
      }
    }
  }
  for (const list of byX.values()) {
    const m = list.length;
    for (let a = 0; a < m; a += 1) {
      const ia = list[a];
      const ya = vertsY[ia], za = vertsZ[ia];
      for (let b = a + 1; b < m; b += 1) {
        const ib = list[b];
        const dy = ya - vertsY[ib];
        const dz = za - vertsZ[ib];
        const d2 = dy * dy + dz * dz;
        if (d2 > maxRowSq) maxRowSq = d2;
      }
    }
  }

  if (nVerts <= 3500) {
    for (let a = 0; a < nVerts; a += 1) {
      const xa = vertsX[a], ya = vertsY[a], za = vertsZ[a];
      for (let b = a + 1; b < nVerts; b += 1) {
        const dx = xa - vertsX[b];
        const dy = ya - vertsY[b];
        const dz = za - vertsZ[b];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > max3DSq) max3DSq = d2;
      }
    }
  } else {
    const dirs = [];
    for (let dz = -1; dz <= 1; dz += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const n = Math.hypot(dx, dy, dz);
          dirs.push([dx / n, dy / n, dz / n]);
        }
      }
    }
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let k = 0; k < 36; k += 1) {
      const y = 1 - (k / 35) * 2;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = golden * k;
      dirs.push([Math.cos(theta) * r, y, Math.sin(theta) * r]);
    }
    const extremals = new Set();
    for (const [dx, dy, dz] of dirs) {
      let bestMax = -Infinity, maxI = 0;
      let bestMin = Infinity, minI = 0;
      for (let i = 0; i < nVerts; i += 1) {
        const p = vertsX[i] * dx + vertsY[i] * dy + vertsZ[i] * dz;
        if (p > bestMax) { bestMax = p; maxI = i; }
        if (p < bestMin) { bestMin = p; minI = i; }
      }
      extremals.add(maxI);
      extremals.add(minI);
    }
    const extList = Array.from(extremals);
    for (let a = 0; a < extList.length; a += 1) {
      const ia = extList[a];
      for (let b = a + 1; b < extList.length; b += 1) {
        const ib = extList[b];
        const dx = vertsX[ia] - vertsX[ib];
        const dy = vertsY[ia] - vertsY[ib];
        const dz = vertsZ[ia] - vertsZ[ib];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > max3DSq) max3DSq = d2;
      }
    }
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < nVerts; i += 1) { cx += vertsX[i]; cy += vertsY[i]; cz += vertsZ[i]; }
    cx /= nVerts; cy /= nVerts; cz /= nVerts;
    const radii = new Float64Array(nVerts);
    let maxR = 0;
    for (let i = 0; i < nVerts; i += 1) {
      const r = Math.hypot(vertsX[i] - cx, vertsY[i] - cy, vertsZ[i] - cz);
      radii[i] = r;
      if (r > maxR) maxR = r;
    }
    const curDiam = Math.sqrt(max3DSq);
    const keep = [];
    for (let i = 0; i < nVerts; i += 1) {
      if (radii[i] + maxR >= curDiam - 1e-9) keep.push(i);
    }
    for (let a = 0; a < keep.length; a += 1) {
      const ia = keep[a];
      const xa = vertsX[ia], ya = vertsY[ia], za = vertsZ[ia];
      for (let b = a + 1; b < keep.length; b += 1) {
        const ib = keep[b];
        const dx = xa - vertsX[ib];
        const dy = ya - vertsY[ib];
        const dz = za - vertsZ[ib];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > max3DSq) max3DSq = d2;
      }
    }
  }

  return {
    SurfaceArea: surfaceArea,
    MeshVolume: meshVolume,
    Maximum2DDiameterSlice: Math.sqrt(maxSliceSq),
    Maximum2DDiameterColumn: Math.sqrt(maxColSq),
    Maximum2DDiameterRow: Math.sqrt(maxRowSq),
    Maximum3DDiameter: Math.sqrt(max3DSq),
  };
}
