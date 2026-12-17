// Exact Lorensen & Cline (1987) Marching Cubes bone surface area (BS) in physical mm^2.
// Uses replicate-padded outer faces on unmasked segmentation and weights each cell by its
// in-VOI corner fraction so VOI cut faces are never counted as artificial bone surface.
import MC_TRI_TABLE from './data/marching_cubes.json' with { type: 'json' };

const CUBE_OFFSETS = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
  [1, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [0, 1, 1],
  [1, 1, 1],
];

const MC_EDGE_MID_OFFSETS = [
  [0, 1], [1, 3], [2, 3], [0, 2],
  [4, 5], [5, 7], [6, 7], [4, 6],
  [0, 4], [1, 5], [3, 7], [2, 6],
].map(([a, b]) => [
  0.5 * (CUBE_OFFSETS[a][0] + CUBE_OFFSETS[b][0]),
  0.5 * (CUBE_OFFSETS[a][1] + CUBE_OFFSETS[b][1]),
  0.5 * (CUBE_OFFSETS[a][2] + CUBE_OFFSETS[b][2]),
]);

/**
 * Precompute the exact physical triangle area (mm^2) for each of the 256 Marching Cubes cell states
 * given orthogonal physical spacings (dx, dy, dz) in mm.
 */
function buildCaseAreaTable(dx, dy, dz) {
  const areas = new Float64Array(256);
  for (let bits = 0; bits < 256; bits++) {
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
 * Compute Bone Surface Area (BS, mm^2) at isovalue 0.5 via Lorensen & Cline Marching Cubes.
 *
 * - Runs on the unmasked segmentation `seg` so irregular VOI boundaries never create cap faces.
 * - Replicate-pads the 6 outer grid faces by 1 voxel (so a slab spanning the full grid has exact area
 *   2*Lx*Ly over the full voxel-box TV rather than shrinking by ((n-1)/n)^2).
 * - Each cell [x..x+1, y..y+1, z..z+1] in the padded dual lattice (-0.5..nx-0.5) contributes its
 *   exact triangle area weighted by the fraction of its 8 corners belonging to `voiMask`
 *   (or 1.0 when `voiMask` is omitted; an all-bone cylinder VOI yields exact BS = 0).
 * - When `preMaskedVoi` is true (zero-padded exterior outside `voiMask`), boundary-straddling cells
 *   (`inVoi < 8`) are excluded so artificial crop faces are not counted as bone surface area.
 */
export function computeBoneSurfaceAreaMm2(seg, dims, spacingMm, voiMask = null, { preMaskedVoi = false } = {}) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const caseArea = buildCaseAreaTable(spacingMm.dx, spacingMm.dy, spacingMm.dz);

  // Dual lattice spans ix in [-1 .. nx-1], iy in [-1 .. ny-1], iz in [-1 .. nz-1] with replicate clamping.
  // Outer boundary half-cells replicate the adjacent face layer and carry a 0.5 weight per clamped axis.
  let bsMm2 = 0;

  for (let iz = -1; iz < nz; iz++) {
    const z0 = iz < 0 ? 0 : iz;
    const z1 = iz + 1 >= nz ? nz - 1 : iz + 1;
    const wz = iz < 0 || iz === nz - 1 ? 0.5 : 1.0;
    const z0Off = z0 * xy;
    const z1Off = z1 * xy;

    for (let iy = -1; iy < ny; iy++) {
      const y0 = iy < 0 ? 0 : iy;
      const y1 = iy + 1 >= ny ? ny - 1 : iy + 1;
      const wyz = wz * (iy < 0 || iy === ny - 1 ? 0.5 : 1.0);
      const y0z0 = z0Off + y0 * nx;
      const y1z0 = z0Off + y1 * nx;
      const y0z1 = z1Off + y0 * nx;
      const y1z1 = z1Off + y1 * nx;

      for (let ix = -1; ix < nx; ix++) {
        const x0 = ix < 0 ? 0 : ix;
        const x1 = ix + 1 >= nx ? nx - 1 : ix + 1;
        const c000 = seg[y0z0 + x0] ? 1 : 0;
        const c100 = seg[y0z0 + x1] ? 1 : 0;
        const c010 = seg[y1z0 + x0] ? 1 : 0;
        const c110 = seg[y1z0 + x1] ? 1 : 0;
        const c001 = seg[y0z1 + x0] ? 1 : 0;
        const c101 = seg[y0z1 + x1] ? 1 : 0;
        const c011 = seg[y1z1 + x0] ? 1 : 0;
        const c111 = seg[y1z1 + x1] ? 1 : 0;

        const bits =
          c000 |
          (c100 << 1) |
          (c010 << 2) |
          (c110 << 3) |
          (c001 << 4) |
          (c101 << 5) |
          (c011 << 6) |
          (c111 << 7);
        if (bits === 0 || bits === 255) continue;

        const wxyz = wyz * (ix < 0 || ix === nx - 1 ? 0.5 : 1.0);
        if (!voiMask) {
          bsMm2 += wxyz * caseArea[bits];
        } else {
          const inVoi =
            (voiMask[y0z0 + x0] ? 1 : 0) +
            (voiMask[y0z0 + x1] ? 1 : 0) +
            (voiMask[y1z0 + x0] ? 1 : 0) +
            (voiMask[y1z0 + x1] ? 1 : 0) +
            (voiMask[y0z1 + x0] ? 1 : 0) +
            (voiMask[y0z1 + x1] ? 1 : 0) +
            (voiMask[y1z1 + x0] ? 1 : 0) +
            (voiMask[y1z1 + x1] ? 1 : 0);
          if (preMaskedVoi) {
            if (inVoi === 8) bsMm2 += wxyz * caseArea[bits];
          } else if (inVoi > 0) {
            bsMm2 += wxyz * (inVoi / 8) * caseArea[bits];
          }
        }
      }
    }
  }

  return bsMm2;
}
