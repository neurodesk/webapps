// Exact 3D Euler Characteristic (26-connected foreground / 6-connected background),
// Odgaard & Gundersen (1993) boundary edge correction, and BoneJ-compatible Conn.D.

/**
 * Build the exact 256-entry local Euler characteristic table for 26-connected foreground /
 * 6-connected background (Toriwaki & Yonekura 2002; BoneJ Connectivity).
 *
 * For each 2x2x2 octant configuration `c` in 0..255 with 6-connected complement `b = (~c) & 255`,
 * the local contribution equals `v6/8 - e6/4 + f6/2 - c6`, where `v6, e6, f6, c6` are the
 * vertices, axis edges, faces, and cubes of `b` inside the octant. Summing over all zero-padded
 * 2x2x2 octants recovers the exact Euler characteristic of the closed-cube complex of `F`.
 */
function buildEuler26Lut8() {
  // Returns integer 8 * Delta_26(c) for every 2x2x2 configuration c in 0..255
  const lut = new Int8Array(256);
  const edges6 = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  const faces6 = [
    [0, 1, 2, 3], [4, 5, 6, 7],
    [0, 1, 4, 5], [2, 3, 6, 7],
    [0, 2, 4, 6], [1, 3, 5, 7],
  ];

  for (let c = 0; c < 256; c++) {
    const b = (~c) & 255;
    let v6 = 0;
    for (let k = 0; k < 8; k++) if ((b >> k) & 1) v6++;
    let e6 = 0;
    for (let k = 0; k < 12; k++) {
      if (((b >> edges6[k][0]) & 1) && ((b >> edges6[k][1]) & 1)) e6++;
    }
    let f6 = 0;
    for (let k = 0; k < 6; k++) {
      const f = faces6[k];
      if (((b >> f[0]) & 1) && ((b >> f[1]) & 1) && ((b >> f[2]) & 1) && ((b >> f[3]) & 1)) f6++;
    }
    const c6 = b === 255 ? 1 : 0;
    // Exact 8 * (v6/8 - e6/4 + f6/2 - c6)
    lut[c] = v6 - 2 * e6 + 4 * f6 - 8 * c6;
  }
  return lut;
}

/**
 * Exact 2D 8-connected Euler characteristic LUT for 2x2 squares (4 * Delta_8(c)),
 * computed from the 4-connected complement `b = (~c) & 15`: `4 * Delta_8(c) = -(v4 - 2*e4 + 4*f4)`.
 */
function buildEuler2d8Lut4() {
  const lut = new Int8Array(16);
  const edges4 = [
    [0, 1], [2, 3], [0, 2], [1, 3],
  ];
  for (let c = 0; c < 16; c++) {
    const b = (~c) & 15;
    let v4 = 0;
    for (let k = 0; k < 4; k++) if ((b >> k) & 1) v4++;
    let e4 = 0;
    for (let k = 0; k < 4; k++) {
      if (((b >> edges4[k][0]) & 1) && ((b >> edges4[k][1]) & 1)) e4++;
    }
    const f4 = b === 15 ? 1 : 0;
    lut[c] = -(v4 - 2 * e4 + 4 * f4);
  }
  return lut;
}

const EULER_3D_26_LUT8 = buildEuler26Lut8();
const EULER_2D_8_LUT4 = buildEuler2d8Lut4();

/**
 * Compute exact 3D raw Euler characteristic (26-fg / 6-bg) of binary volume `fg` (zero-padded).
 */
export function computeRawEuler26(fg, dims) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  let sum8 = 0;
  for (let z = -1; z < nz; z++) {
    const z0Ok = z >= 0;
    const z1Ok = z + 1 < nz;
    const z0Off = z * xy;
    const z1Off = (z + 1) * xy;
    for (let y = -1; y < ny; y++) {
      const y0Ok = y >= 0;
      const y1Ok = y + 1 < ny;
      const y0 = y * nx;
      const y1 = (y + 1) * nx;
      for (let x = -1; x < nx; x++) {
        const x0Ok = x >= 0;
        const x1Ok = x + 1 < nx;
        const c =
          (x0Ok && y0Ok && z0Ok && fg[z0Off + y0 + x] ? 1 : 0) |
          ((x1Ok && y0Ok && z0Ok && fg[z0Off + y0 + x + 1] ? 1 : 0) << 1) |
          ((x0Ok && y1Ok && z0Ok && fg[z0Off + y1 + x] ? 1 : 0) << 2) |
          ((x1Ok && y1Ok && z0Ok && fg[z0Off + y1 + x + 1] ? 1 : 0) << 3) |
          ((x0Ok && y0Ok && z1Ok && fg[z1Off + y0 + x] ? 1 : 0) << 4) |
          ((x1Ok && y0Ok && z1Ok && fg[z1Off + y0 + x + 1] ? 1 : 0) << 5) |
          ((x0Ok && y1Ok && z1Ok && fg[z1Off + y1 + x] ? 1 : 0) << 6) |
          ((x1Ok && y1Ok && z1Ok && fg[z1Off + y1 + x + 1] ? 1 : 0) << 7);
        if (c !== 0) sum8 += EULER_3D_26_LUT8[c];
      }
    }
  }
  return sum8 / 8;
}

/**
 * Compute exact 2D 8-connected Euler characteristic of a 2D slice extracted via accessor `get(u, v)`.
 */
function computeFaceEuler8(nu, nv, get) {
  let sum4 = 0;
  for (let v = -1; v < nv; v++) {
    const v0Ok = v >= 0;
    const v1Ok = v + 1 < nv;
    for (let u = -1; u < nu; u++) {
      const u0Ok = u >= 0;
      const u1Ok = u + 1 < nu;
      const c =
        (u0Ok && v0Ok ? get(u, v) : 0) |
        ((u1Ok && v0Ok ? get(u + 1, v) : 0) << 1) |
        ((u0Ok && v1Ok ? get(u, v + 1) : 0) << 2) |
        ((u1Ok && v1Ok ? get(u + 1, v + 1) : 0) << 3);
      if (c !== 0) sum4 += EULER_2D_8_LUT4[c];
    }
  }
  return sum4 / 4;
}

/**
 * Exact 1D Euler characteristic (number of contiguous foreground runs) along a boundary edge.
 */
function computeEdgeEuler1d(n, get) {
  let runs = 0;
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const cur = get(i);
    if (cur && !prev) runs++;
    prev = cur;
  }
  return runs;
}

/**
 * Count exact 26-connected foreground components (beta0) and 6-connected interior cavities (beta2).
 */
export function countComponentsAndCavities(fg, dims) {
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const xy = nx * ny;
  const visited = new Uint8Array(N);
  const queue = new Int32Array(N);

  // 1. Foreground 26-connected components (beta0)
  let beta0 = 0;
  for (let i = 0; i < N; i++) {
    if (!fg[i] || visited[i]) continue;
    beta0++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    while (head < tail) {
      const idx = queue[head++];
      const z = Math.floor(idx / xy);
      const rem = idx - z * xy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      for (let dz = -1; dz <= 1; dz++) {
        const zz = z + dz;
        if (zz < 0 || zz >= nz) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= ny) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const xx = x + dx;
            if (xx < 0 || xx >= nx) continue;
            const nIdx = zz * xy + yy * nx + xx;
            if (fg[nIdx] && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue[tail++] = nIdx;
            }
          }
        }
      }
    }
  }

  // 2. Background 6-connected interior cavities (beta2: components that do NOT touch any outer face)
  let beta2 = 0;
  for (let i = 0; i < N; i++) {
    if (fg[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    let touchesBorder = false;
    while (head < tail) {
      const idx = queue[head++];
      const z = Math.floor(idx / xy);
      const rem = idx - z * xy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      if (x === 0 || x === nx - 1 || y === 0 || y === ny - 1 || z === 0 || z === nz - 1) {
        touchesBorder = true;
      }
      if (x > 0 && !fg[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; queue[tail++] = idx - 1; }
      if (x + 1 < nx && !fg[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; queue[tail++] = idx + 1; }
      if (y > 0 && !fg[idx - nx] && !visited[idx - nx]) { visited[idx - nx] = 1; queue[tail++] = idx - nx; }
      if (y + 1 < ny && !fg[idx + nx] && !visited[idx + nx]) { visited[idx + nx] = 1; queue[tail++] = idx + nx; }
      if (z > 0 && !fg[idx - xy] && !visited[idx - xy]) { visited[idx - xy] = 1; queue[tail++] = idx - xy; }
      if (z + 1 < nz && !fg[idx + xy] && !visited[idx + xy]) { visited[idx + xy] = 1; queue[tail++] = idx + xy; }
    }
    if (!touchesBorder) beta2++;
  }

  return { beta0, beta2 };
}

/**
 * Compute exact 3D Euler characteristic, Odgaard & Gundersen (1993) rectangular-box edge correction,
 * Betti numbers (beta0, beta1, beta2), and BoneJ-compatible Conn.D = (1 - chi_edge) / TV.
 */
export function computeConnectivity(fgRaw, dims, totalVolumeMm3, { isRectangularBox = true } = {}) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const fgInVoi = new Uint8Array(fgRaw.length);
  for (let i = 0; i < fgRaw.length; i++) {
    if (fgRaw[i]) fgInVoi[i] = 1;
  }
  const chiRaw = computeRawEuler26(fgInVoi, dims);
  const { beta0, beta2 } = countComponentsAndCavities(fgInVoi, dims);
  // Exact Euler-Poincaré identity for closed finite 3D object: chi = beta0 - beta1 + beta2
  const beta1Raw = beta0 + beta2 - chiRaw;

  let chiFaces = null;
  let chiEdges = null;
  let chiCorners = null;
  let chiEdgeCorrected = null;
  let connDBoneJ = null;
  let connDOdgaard = null;

  if (isRectangularBox) {
    // 6 faces (8-connected 2D Euler characteristic on each closed boundary voxel layer)
    const fZ0 = computeFaceEuler8(nx, ny, (x, y) => fgInVoi[y * nx + x]);
    const fZ1 = computeFaceEuler8(nx, ny, (x, y) => fgInVoi[(nz - 1) * xy + y * nx + x]);
    const fY0 = computeFaceEuler8(nx, nz, (x, z) => fgInVoi[z * xy + x]);
    const fY1 = computeFaceEuler8(nx, nz, (x, z) => fgInVoi[z * xy + (ny - 1) * nx + x]);
    const fX0 = computeFaceEuler8(ny, nz, (y, z) => fgInVoi[z * xy + y * nx]);
    const fX1 = computeFaceEuler8(ny, nz, (y, z) => fgInVoi[z * xy + y * nx + (nx - 1)]);
    chiFaces = fZ0 + fZ1 + fY0 + fY1 + fX0 + fX1;

    // 12 edges (1D run counts along each closed boundary edge)
    const eX00 = computeEdgeEuler1d(nx, (x) => fgInVoi[x]);
    const eX10 = computeEdgeEuler1d(nx, (x) => fgInVoi[(ny - 1) * nx + x]);
    const eX01 = computeEdgeEuler1d(nx, (x) => fgInVoi[(nz - 1) * xy + x]);
    const eX11 = computeEdgeEuler1d(nx, (x) => fgInVoi[(nz - 1) * xy + (ny - 1) * nx + x]);
    const eY00 = computeEdgeEuler1d(ny, (y) => fgInVoi[y * nx]);
    const eY10 = computeEdgeEuler1d(ny, (y) => fgInVoi[y * nx + (nx - 1)]);
    const eY01 = computeEdgeEuler1d(ny, (y) => fgInVoi[(nz - 1) * xy + y * nx]);
    const eY11 = computeEdgeEuler1d(ny, (y) => fgInVoi[(nz - 1) * xy + y * nx + (nx - 1)]);
    const eZ00 = computeEdgeEuler1d(nz, (z) => fgInVoi[z * xy]);
    const eZ10 = computeEdgeEuler1d(nz, (z) => fgInVoi[z * xy + (nx - 1)]);
    const eZ01 = computeEdgeEuler1d(nz, (z) => fgInVoi[z * xy + (ny - 1) * nx]);
    const eZ11 = computeEdgeEuler1d(nz, (z) => fgInVoi[z * xy + (ny - 1) * nx + (nx - 1)]);
    chiEdges = eX00 + eX10 + eX01 + eX11 + eY00 + eY10 + eY01 + eY11 + eZ00 + eZ10 + eZ01 + eZ11;

    // 8 corners
    chiCorners =
      fgInVoi[0] +
      fgInVoi[nx - 1] +
      fgInVoi[(ny - 1) * nx] +
      fgInVoi[(ny - 1) * nx + (nx - 1)] +
      fgInVoi[(nz - 1) * xy] +
      fgInVoi[(nz - 1) * xy + (nx - 1)] +
      fgInVoi[(nz - 1) * xy + (ny - 1) * nx] +
      fgInVoi[(nz - 1) * xy + (ny - 1) * nx + (nx - 1)];

    // Odgaard & Gundersen (1993) Eq. 4 exact inclusion-exclusion edge correction
    chiEdgeCorrected = chiRaw - 0.5 * chiFaces + 0.25 * chiEdges - 0.125 * chiCorners;
    if (totalVolumeMm3 > 0) {
      connDBoneJ = (1 - chiEdgeCorrected) / totalVolumeMm3;
      connDOdgaard = -chiEdgeCorrected / totalVolumeMm3;
    }
  }

  return {
    chiRaw,
    chiEdgeCorrected,
    chiFaces,
    chiEdges,
    chiCorners,
    beta0,
    beta1Raw,
    beta2,
    connDBoneJ,
    connDOdgaard,
    isRectangularBox,
  };
}
