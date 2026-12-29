import {
  regionGrow3d,
  spacingFromAffine,
  voxelToWorld,
  worldToVoxel,
} from '@neurodesk/dental-core';
import { APP, validatePeriapicalOptions } from '../config.js';

function round(v, dp = 2) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/**
 * Estrela et al. (2008) CBCT Periapical Index (CBCTPAI) diameter score (0–5).
 * Cortical expansion (E) and destruction (D) modifiers are only applied when explicitly assessed.
 */
export function classifyCbctpai(maxDiameterMm, { expansion = null, destruction = null } = {}) {
  let score = 0;
  let description = 'Intact periapical bone structures';
  if (maxDiameterMm > 8.0) {
    score = 5;
    description = 'Diameter of periapical radiolucency > 8 mm';
  } else if (maxDiameterMm > 4.0) {
    score = 4;
    description = 'Diameter of periapical radiolucency > 4–8 mm';
  } else if (maxDiameterMm > 2.0) {
    score = 3;
    description = 'Diameter of periapical radiolucency > 2–4 mm';
  } else if (maxDiameterMm > 1.0) {
    score = 2;
    description = 'Diameter of periapical radiolucency > 1–2 mm';
  } else if (maxDiameterMm > 0.5) {
    score = 1;
    description = 'Diameter of periapical radiolucency > 0.5–1 mm';
  }
  const modifiers = [];
  if (expansion === true) modifiers.push('E');
  if (destruction === true) modifiers.push('D');
  const label = modifiers.length ? `${score}+${modifiers.join('+')}` : String(score);
  return { score, label, description, expansion, destruction };
}

/**
 * Tight-bounding-box 1-voxel geodesic morphological opening:
 * 6-connected erosion -> seed-connected core -> 26-connected dilation restricted strictly to original mask.
 * Preserves 100% of canal-free 3x3x3 and 4x4x4 cavities while detaching 1–2 voxel wide root canals,
 * and allocates scratch memory only for the tight lesion bounding box (never the full volume).
 */
function geodesicOpenMaskInBbox(mask, dims, bbox, seedVox) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const { x0, x1, y0, y1, z0, z1 } = bbox;
  const bx = x1 - x0 + 1;
  const by = y1 - y0 + 1;
  const bz = z1 - z0 + 1;
  const bxy = bx * by;
  const bTotal = bx * by * bz;

  const eroded = new Uint8Array(bTotal);
  const inOrig = (i, j, k) => (
    i >= 0 && i < nx && j >= 0 && j < ny && k >= 0 && k < nz
    && mask[i + j * nx + k * xy] === 1
  );

  for (let lk = 0; lk < bz; lk++) {
    const k = z0 + lk;
    for (let lj = 0; lj < by; lj++) {
      const j = y0 + lj;
      const lRow = lk * bxy + lj * bx;
      for (let li = 0; li < bx; li++) {
        const i = x0 + li;
        if (!inOrig(i, j, k)) continue;
        if (
          inOrig(i - 1, j, k) && inOrig(i + 1, j, k)
          && inOrig(i, j - 1, k) && inOrig(i, j + 1, k)
          && inOrig(i, j, k - 1) && inOrig(i, j, k + 1)
        ) {
          eroded[lRow + li] = 1;
        }
      }
    }
  }

  // Locate nearest eroded core voxel within 2 voxels of seed
  const lsi = Math.max(0, Math.min(bx - 1, Math.round(seedVox[0]) - x0));
  const lsj = Math.max(0, Math.min(by - 1, Math.round(seedVox[1]) - y0));
  const lsk = Math.max(0, Math.min(bz - 1, Math.round(seedVox[2]) - z0));
  let startIdx = -1;
  let bestD2 = Infinity;
  for (let dk = -2; dk <= 2; dk++) {
    for (let dj = -2; dj <= 2; dj++) {
      for (let di = -2; di <= 2; di++) {
        const li = lsi + di;
        const lj = lsj + dj;
        const lk = lsk + dk;
        if (li < 0 || li >= bx || lj < 0 || lj >= by || lk < 0 || lk >= bz) continue;
        const idx = li + lj * bx + lk * bxy;
        if (eroded[idx]) {
          const d2 = di * di + dj * dj + dk * dk;
          if (d2 < bestD2) {
            bestD2 = d2;
            startIdx = idx;
          }
        }
      }
    }
  }

  if (startIdx < 0) {
    return { mask, skippedThinLesion: true };
  }

  // Connected component of eroded core containing seed
  const core = new Uint8Array(bTotal);
  const queue = new Int32Array(bTotal);
  let head = 0;
  let tail = 0;
  core[startIdx] = 1;
  queue[tail++] = startIdx;
  while (head < tail) {
    const idx = queue[head++];
    const lk = Math.floor(idx / bxy);
    const rem = idx - lk * bxy;
    const lj = Math.floor(rem / bx);
    const li = rem - lj * bx;
    const nbrs = [
      li > 0 ? idx - 1 : -1,
      li + 1 < bx ? idx + 1 : -1,
      lj > 0 ? idx - bx : -1,
      lj + 1 < by ? idx + bx : -1,
      lk > 0 ? idx - bxy : -1,
      lk + 1 < bz ? idx + bxy : -1,
    ];
    for (const nIdx of nbrs) {
      if (nIdx >= 0 && eroded[nIdx] && !core[nIdx]) {
        core[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }

  // 26-connected 1-voxel dilation restricted strictly to original mask (preserves cube/box corners & edges)
  const opened = new Uint8Array(nx * ny * nz);
  for (let q = 0; q < tail; q++) {
    const idx = queue[q];
    const lk = Math.floor(idx / bxy);
    const rem = idx - lk * bxy;
    const lj = Math.floor(rem / bx);
    const li = rem - lj * bx;
    const ci = x0 + li;
    const cj = y0 + lj;
    const ck = z0 + lk;
    for (let dk = -1; dk <= 1; dk++) {
      const k = ck + dk;
      if (k < z0 || k > z1) continue;
      for (let dj = -1; dj <= 1; dj++) {
        const j = cj + dj;
        if (j < y0 || j > y1) continue;
        const row = k * xy + j * nx;
        for (let di = -1; di <= 1; di++) {
          const i = ci + di;
          if (i < x0 || i > x1) continue;
          const gIdx = row + i;
          if (mask[gIdx]) opened[gIdx] = 1;
        }
      }
    }
  }
  return { mask: opened, skippedThinLesion: false };
}

/**
 * Build exterior-connected air map inside an expanded ROI box to distinguish true volume-exterior
 * air from isolated internal air voxels.
 */
function buildExteriorAirMapInBox(vol, box, airThresholdHu = -850) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const x0 = Math.max(0, box.x0 - 2);
  const x1 = Math.min(nx - 1, box.x1 + 2);
  const y0 = Math.max(0, box.y0 - 2);
  const y1 = Math.min(ny - 1, box.y1 + 2);
  const z0 = Math.max(0, box.z0 - 2);
  const z1 = Math.min(nz - 1, box.z1 + 2);
  const bx = x1 - x0 + 1;
  const by = y1 - y0 + 1;
  const bz = z1 - z0 + 1;
  const bxy = bx * by;
  const extAir = new Uint8Array(bx * by * bz);
  const queue = new Int32Array(bx * by * bz);
  let head = 0;
  let tail = 0;

  const trySeed = (li, lj, lk) => {
    const lIdx = li + lj * bx + lk * bxy;
    if (extAir[lIdx]) return;
    const gIdx = (x0 + li) + (y0 + lj) * nx + (z0 + lk) * xy;
    if (vol.data[gIdx] <= airThresholdHu) {
      extAir[lIdx] = 1;
      queue[tail++] = lIdx;
    }
  };

  for (let lk = 0; lk < bz; lk++) {
    for (let lj = 0; lj < by; lj++) {
      for (let li = 0; li < bx; li++) {
        const onBoxFace = li === 0 || li === bx - 1 || lj === 0 || lj === by - 1 || lk === 0 || lk === bz - 1;
        if (onBoxFace) trySeed(li, lj, lk);
      }
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    const lk = Math.floor(idx / bxy);
    const rem = idx - lk * bxy;
    const lj = Math.floor(rem / bx);
    const li = rem - lj * bx;
    if (li > 0) trySeed(li - 1, lj, lk);
    if (li + 1 < bx) trySeed(li + 1, lj, lk);
    if (lj > 0) trySeed(li, lj - 1, lk);
    if (lj + 1 < by) trySeed(li, lj + 1, lk);
    if (lk > 0) trySeed(li, lj, lk - 1);
    if (lk + 1 < bz) trySeed(li, lj, lk + 1);
  }

  return {
    isExteriorAir(i, j, k) {
      if (i < x0 || i > x1 || j < y0 || j > y1 || k < z0 || k > z1) return false;
      return extAir[(i - x0) + (j - y0) * bx + (k - z0) * bxy] === 1;
    },
  };
}

// Deterministic 258-direction Fibonacci unit sphere for exact extremal boundary extraction on huge masks
const SPHERE_DIRS = (() => {
  const dirs = [];
  const n = 258;
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    dirs.push([Math.cos(theta) * r, y, Math.sin(theta) * r]);
  }
  return dirs;
})();

/**
 * Exact rotation-invariant 3D voxel-union Feret maximum diameter across affine parallelepiped voxels.
 * For any two boundary voxel centers (pa, pb) with d = pb - pa, the maximum corner-to-corner distance
 * between voxel a and voxel b is max_{s in {-1,+1}^3} ||d + s0*a0 + s1*a1 + s2*a2||.
 * Uses exact Fibonacci seeding + centroid-radius pruning + 3D spatial-cell branch-and-bound so the
 * result is 100% mathematically exact (zero directional approximation) for lesions of any voxel count.
 */
function computeExactVoxelUnionFeretMm(boundaryPts, affine) {
  const n = boundaryPts.length;
  if (n === 0) return 0;
  const a0 = [affine[0], affine[4], affine[8]];
  const a1 = [affine[1], affine[5], affine[9]];
  const a2 = [affine[2], affine[6], affine[10]];

  // Precompute all 8 affine diagonal shifts (±a0 ± a1 ± a2) and exact max shift norm
  const shifts = [];
  let maxShiftD2 = 0;
  for (const s0 of [-1, 1]) {
    for (const s1 of [-1, 1]) {
      for (const s2 of [-1, 1]) {
        const sx = s0 * a0[0] + s1 * a1[0] + s2 * a2[0];
        const sy = s0 * a0[1] + s1 * a1[1] + s2 * a2[1];
        const sz = s0 * a0[2] + s1 * a1[2] + s2 * a2[2];
        shifts.push([sx, sy, sz]);
        const d2 = sx * sx + sy * sy + sz * sz;
        if (d2 > maxShiftD2) maxShiftD2 = d2;
      }
    }
  }
  const maxShiftNorm = Math.sqrt(maxShiftD2);

  let maxD2 = maxShiftD2;
  let bestD = maxShiftNorm;

  const evalPair = (pa, pb) => {
    const dx = pb[0] - pa[0];
    const dy = pb[1] - pa[1];
    const dz = pb[2] - pa[2];
    const minCenterNeeded = bestD - maxShiftNorm;
    if (minCenterNeeded > 0 && dx * dx + dy * dy + dz * dz <= minCenterNeeded * minCenterNeeded - 1e-12) {
      return;
    }
    for (let s = 0; s < 8; s++) {
      const sh = shifts[s];
      const vx = dx + sh[0];
      const vy = dy + sh[1];
      const vz = dz + sh[2];
      const d2 = vx * vx + vy * vy + vz * vz;
      if (d2 > maxD2) {
        maxD2 = d2;
        bestD = Math.sqrt(maxD2);
      }
    }
  };

  if (n <= 400) {
    for (let i = 0; i < n; i++) {
      const pa = boundaryPts[i];
      for (let j = i + 1; j < n; j++) evalPair(pa, boundaryPts[j]);
    }
    return bestD;
  }

  // 1. Tight lower bound from 258-direction Fibonacci antipodes (never discards points—only seeds bestD)
  const seedSet = new Set();
  for (const dir of SPHERE_DIRS) {
    let bestIdx = 0;
    let bestProj = -Infinity;
    for (let i = 0; i < n; i++) {
      const p = boundaryPts[i];
      const proj = p[0] * dir[0] + p[1] * dir[1] + p[2] * dir[2];
      if (proj > bestProj) {
        bestProj = proj;
        bestIdx = i;
      }
    }
    seedSet.add(bestIdx);
  }
  const seeds = Array.from(seedSet, (idx) => boundaryPts[idx]);
  for (let i = 0; i < seeds.length; i++) {
    for (let j = i + 1; j < seeds.length; j++) evalPair(seeds[i], seeds[j]);
  }

  // 2. Exact triangle-inequality radial pruning around centroid: ||pa - pb|| <= ra + maxR
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < n; i++) {
    cx += boundaryPts[i][0];
    cy += boundaryPts[i][1];
    cz += boundaryPts[i][2];
  }
  cx /= n;
  cy /= n;
  cz /= n;

  const radii = new Float64Array(n);
  let maxR = 0;
  for (let i = 0; i < n; i++) {
    const p = boundaryPts[i];
    const r = Math.hypot(p[0] - cx, p[1] - cy, p[2] - cz);
    radii[i] = r;
    if (r > maxR) maxR = r;
  }

  const active = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    if (radii[i] + maxR + maxShiftNorm < bestD - 1e-12) continue;
    const p = boundaryPts[i];
    active.push(p);
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[2] > maxZ) maxZ = p[2];
  }

  if (active.length <= 400) {
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) evalPair(active[i], active[j]);
    }
    return bestD;
  }

  // 3. Exact 8x8x8 spatial-cell branch-and-bound: prune cell pairs whose exact AABB upper bound <= bestD
  const G = 8;
  const spanX = Math.max(1e-9, maxX - minX);
  const spanY = Math.max(1e-9, maxY - minY);
  const spanZ = Math.max(1e-9, maxZ - minZ);
  const cellMap = new Map();
  for (let i = 0; i < active.length; i++) {
    const p = active[i];
    const gx = Math.min(G - 1, Math.floor(((p[0] - minX) / spanX) * G));
    const gy = Math.min(G - 1, Math.floor(((p[1] - minY) / spanY) * G));
    const gz = Math.min(G - 1, Math.floor(((p[2] - minZ) / spanZ) * G));
    const key = gx + gy * G + gz * G * G;
    let cell = cellMap.get(key);
    if (!cell) {
      cell = {
        pts: [],
        minX: p[0],
        maxX: p[0],
        minY: p[1],
        maxY: p[1],
        minZ: p[2],
        maxZ: p[2],
      };
      cellMap.set(key, cell);
    } else {
      if (p[0] < cell.minX) cell.minX = p[0];
      if (p[0] > cell.maxX) cell.maxX = p[0];
      if (p[1] < cell.minY) cell.minY = p[1];
      if (p[1] > cell.maxY) cell.maxY = p[1];
      if (p[2] < cell.minZ) cell.minZ = p[2];
      if (p[2] > cell.maxZ) cell.maxZ = p[2];
    }
    cell.pts.push(p);
  }

  const cells = Array.from(cellMap.values());
  const nc = cells.length;
  for (let a = 0; a < nc; a++) {
    const ca = cells[a];
    for (let b = a; b < nc; b++) {
      const cb = cells[b];
      const dxMax = Math.max(Math.abs(ca.maxX - cb.minX), Math.abs(cb.maxX - ca.minX));
      const dyMax = Math.max(Math.abs(ca.maxY - cb.minY), Math.abs(cb.maxY - ca.minY));
      const dzMax = Math.max(Math.abs(ca.maxZ - cb.minZ), Math.abs(cb.maxZ - ca.minZ));
      if (Math.hypot(dxMax, dyMax, dzMax) + maxShiftNorm < bestD - 1e-12) continue;

      const ptsA = ca.pts;
      const ptsB = cb.pts;
      if (a === b) {
        for (let i = 0; i < ptsA.length; i++) {
          for (let j = i + 1; j < ptsA.length; j++) evalPair(ptsA[i], ptsA[j]);
        }
      } else {
        for (let i = 0; i < ptsA.length; i++) {
          const pa = ptsA[i];
          for (let j = 0; j < ptsB.length; j++) evalPair(pa, ptsB[j]);
        }
      }
    }
  }
  return bestD;
}

/**
 * Segment and quantify a single 3D periapical lesion in RAS mm coordinates.
 */
export function segmentPeriapicalLesion(vol, seedRasMm, options = {}) {
  const opts = validatePeriapicalOptions(options);
  if (!Array.isArray(seedRasMm) || seedRasMm.length !== 3 || !seedRasMm.every(Number.isFinite)) {
    throw new Error('Click inside the radiolucent periapical lesion on the MPR slice to place a seed first.');
  }

  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const spacing = spacingFromAffine(vol.affine);
  const seedVox = worldToVoxel(vol.invAffine, seedRasMm[0], seedRasMm[1], seedRasMm[2]);
  const si = Math.round(seedVox[0]);
  const sj = Math.round(seedVox[1]);
  const sk = Math.round(seedVox[2]);
  if (si < 0 || si >= nx || sj < 0 || sj >= ny || sk < 0 || sk >= nz) {
    throw new Error('Placed seed lies outside the CBCT volume bounds.');
  }

  // Exact 8-corner world-box voxel bounds so oblique affines never clip the leak-guard radius
  const r = opts.maxRadiusMm;
  let bx0 = nx - 1;
  let bx1 = 0;
  let by0 = ny - 1;
  let by1 = 0;
  let bz0 = nz - 1;
  let bz1 = 0;
  for (const dx of [-r, r]) {
    for (const dy of [-r, r]) {
      for (const dz of [-r, r]) {
        const c = worldToVoxel(vol.invAffine, seedRasMm[0] + dx, seedRasMm[1] + dy, seedRasMm[2] + dz);
        bx0 = Math.min(bx0, Math.floor(c[0]));
        bx1 = Math.max(bx1, Math.ceil(c[0]));
        by0 = Math.min(by0, Math.floor(c[1]));
        by1 = Math.max(by1, Math.ceil(c[1]));
        bz0 = Math.min(bz0, Math.floor(c[2]));
        bz1 = Math.max(bz1, Math.ceil(c[2]));
      }
    }
  }
  const boundsVox = {
    x0: Math.max(0, bx0),
    x1: Math.min(nx - 1, bx1),
    y0: Math.max(0, by0),
    y1: Math.min(ny - 1, by1),
    z0: Math.max(0, bz0),
    z1: Math.min(nz - 1, bz1),
  };

  const grown = regionGrow3d(vol, [si, sj, sk], {
    minVal: opts.lowerHu,
    maxVal: opts.upperHu,
    boundsVox,
    maxVoxels: 500_000,
  });

  const warnings = [];
  if (grown.voxelCount === 0) {
    return {
      mask: grown.mask,
      voxelCount: 0,
      volumeMm3: 0,
      maxDiameterMm: 0,
      extentsMm: { x: 0, y: 0, z: 0 },
      centroidRasMm: seedRasMm,
      meanHu: round(grown.seedIntensity, 1),
      seedOutsideRange: true,
      cbctpai: classifyCbctpai(0),
      cortical: {
        destruction: null,
        expansion: null,
        exteriorAirContactVoxels: 0,
        assessmentNote: 'Cortical expansion (E) and destruction (D) require visual cortical-plate review on MPR.',
      },
      warnings: [`Seed voxel intensity (${Math.round(grown.seedIntensity)} HU) is outside [${opts.lowerHu}, ${opts.upperHu}] HU.`],
    };
  }

  // Find tight bounding box of grown mask before opening
  let gx0 = boundsVox.x1;
  let gx1 = boundsVox.x0;
  let gy0 = boundsVox.y1;
  let gy1 = boundsVox.y0;
  let gz0 = boundsVox.z1;
  let gz1 = boundsVox.z0;
  for (let k = boundsVox.z0; k <= boundsVox.z1; k++) {
    for (let j = boundsVox.y0; j <= boundsVox.y1; j++) {
      const row = k * xy + j * nx;
      for (let i = boundsVox.x0; i <= boundsVox.x1; i++) {
        if (grown.mask[row + i]) {
          if (i < gx0) gx0 = i;
          if (i > gx1) gx1 = i;
          if (j < gy0) gy0 = j;
          if (j > gy1) gy1 = j;
          if (k < gz0) gz0 = k;
          if (k > gz1) gz1 = k;
        }
      }
    }
  }

  let mask = grown.mask;
  if (opts.detachCanal) {
    const opened = geodesicOpenMaskInBbox(grown.mask, vol.dims, {
      x0: gx0, x1: gx1, y0: gy0, y1: gy1, z0: gz0, z1: gz1,
    }, [si, sj, sk]);
    mask = opened.mask;
    if (opened.skippedThinLesion) {
      warnings.push('Canal detachment skipped: lesion is thinner than 3 voxels along at least one axis; inspect MPR for possible root-canal inclusion.');
    }
  }

  const extAir = buildExteriorAirMapInBox(vol, { x0: gx0, x1: gx1, y0: gy0, y1: gy1, z0: gz0, z1: gz1 }, -850);

  // Half-edge vectors of an affine voxel for exact world-corner bounding extents
  const m = vol.affine;
  const halfExX = 0.5 * (Math.abs(m[0]) + Math.abs(m[1]) + Math.abs(m[2]));
  const halfExY = 0.5 * (Math.abs(m[4]) + Math.abs(m[5]) + Math.abs(m[6]));
  const halfExZ = 0.5 * (Math.abs(m[8]) + Math.abs(m[9]) + Math.abs(m[10]));

  let voxelCount = 0;
  let huSum = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let touchedRoiBox = false;
  let exteriorAirContactVoxels = 0;
  const boundaryPts = [];

  for (let k = gz0; k <= gz1; k++) {
    for (let j = gy0; j <= gy1; j++) {
      const row = k * xy + j * nx;
      for (let i = gx0; i <= gx1; i++) {
        const idx = row + i;
        if (!mask[idx]) continue;
        voxelCount += 1;
        huSum += vol.data[idx];
        const w = voxelToWorld(vol.affine, i, j, k);
        cx += w[0];
        cy += w[1];
        cz += w[2];
        if (w[0] - halfExX < minX) minX = w[0] - halfExX;
        if (w[0] + halfExX > maxX) maxX = w[0] + halfExX;
        if (w[1] - halfExY < minY) minY = w[1] - halfExY;
        if (w[1] + halfExY > maxY) maxY = w[1] + halfExY;
        if (w[2] - halfExZ < minZ) minZ = w[2] - halfExZ;
        if (w[2] + halfExZ > maxZ) maxZ = w[2] + halfExZ;

        if (
          i === boundsVox.x0 || i === boundsVox.x1
          || j === boundsVox.y0 || j === boundsVox.y1
          || k === boundsVox.z0 || k === boundsVox.z1
        ) {
          touchedRoiBox = true;
        }

        const isBoundary = (
          i === 0 || i === nx - 1 || !mask[idx - 1] || !mask[idx + 1]
          || j === 0 || j === ny - 1 || !mask[idx - nx] || !mask[idx + nx]
          || k === 0 || k === nz - 1 || !mask[idx - xy] || !mask[idx + xy]
        );
        if (isBoundary) {
          boundaryPts.push(w);
          const touchesExtAir = (
            extAir.isExteriorAir(i - 1, j, k) || extAir.isExteriorAir(i + 1, j, k)
            || extAir.isExteriorAir(i, j - 1, k) || extAir.isExteriorAir(i, j + 1, k)
            || extAir.isExteriorAir(i, j, k - 1) || extAir.isExteriorAir(i, j, k + 1)
          );
          if (touchesExtAir) exteriorAirContactVoxels += 1;
        }
      }
    }
  }

  if (grown.touchedBoundary || touchedRoiBox || grown.truncatedByBudget) {
    warnings.push('Lesion segmentation reached the leak-guard or volume boundary; tighten HU threshold or inspect MPR for soft-tissue/cortical breach.');
  }
  if (exteriorAirContactVoxels >= 3) {
    warnings.push(
      `Lesion boundary contacts exterior-connected air (${exteriorAirContactVoxels} voxels) — visually inspect cortical plates on MPR for possible Estrela +D cortical destruction.`,
    );
  }

  const volumeMm3 = voxelCount * vol.voxelVolumeMm3;
  const extentX = voxelCount > 0 ? maxX - minX : 0;
  const extentY = voxelCount > 0 ? maxY - minY : 0;
  const extentZ = voxelCount > 0 ? maxZ - minZ : 0;

  const maxDiameterMm = computeExactVoxelUnionFeretMm(boundaryPts, vol.affine);
  // Estrela 0–5 diameter score; E and D modifiers remain null (not automatically certified)
  const cbctpai = classifyCbctpai(maxDiameterMm, { expansion: null, destruction: null });

  return {
    mask,
    voxelCount,
    volumeMm3: round(volumeMm3, 2),
    maxDiameterMm: round(maxDiameterMm, 2),
    extentsMm: {
      x: round(extentX, 2),
      y: round(extentY, 2),
      z: round(extentZ, 2),
    },
    spacingMm: spacing.map((s) => round(s, 3)),
    centroidRasMm: [
      round(cx / voxelCount, 2),
      round(cy / voxelCount, 2),
      round(cz / voxelCount, 2),
    ],
    meanHu: round(huSum / voxelCount, 1),
    seedOutsideRange: false,
    cbctpai,
    cortical: {
      destruction: null,
      expansion: null,
      exteriorAirContactVoxels,
      assessmentNote: 'Cortical expansion (E) and destruction (D) require visual cortical-plate review on MPR.',
    },
    warnings,
  };
}

/**
 * Analyze baseline T1 CBCT and optional follow-up T2 CBCT for Estrela CBCTPAI & longitudinal healing.
 * Follow-up T2 requires an independently confirmed t2SeedRasMm — T1 coordinates are NEVER silently reused.
 */
export function analyzePeriapicalCbct(t1Vol, seedRasMm, options = {}) {
  const opts = validatePeriapicalOptions(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const warnings = [...(t1Vol?.warnings || [])];
  if (options.t2Vol?.warnings?.length) {
    for (const w of options.t2Vol.warnings) {
      warnings.push(`Follow-up T2: ${w}`);
    }
  }

  if (onProgress) onProgress(20, 'Segmenting baseline (T1) periapical lesion...');
  const t1 = segmentPeriapicalLesion(t1Vol, seedRasMm, opts);

  let t2 = null;
  let comparison = null;
  if (options.t2Vol) {
    const t2Seed = options.t2SeedRasMm ?? null;
    if (!Array.isArray(t2Seed) || t2Seed.length !== 3 || !t2Seed.every(Number.isFinite)) {
      warnings.push(
        'Follow-up T2 CBCT loaded without an independently confirmed T2 seed; T1 scanner coordinates are not reused across unregistered scans. Switch to Follow-up T2 view and click the apex site to compare.',
      );
      comparison = {
        blocked: true,
        reason: 'Missing confirmed T2 seed',
        volumeDeltaMm3: null,
        healingReductionPct: null,
        diameterDeltaMm: null,
        cbctpaiDelta: null,
        healingCategory: 'Not compared — place a confirmed T2 seed on Follow-up T2',
      };
    } else {
      if (onProgress) onProgress(65, 'Segmenting follow-up (T2) periapical lesion...');
      t2 = segmentPeriapicalLesion(options.t2Vol, t2Seed, opts);
      if (t2.seedOutsideRange) {
        comparison = {
          blocked: true,
          reason: 'T2 seed outside radiolucent HU threshold',
          volumeDeltaMm3: null,
          healingReductionPct: null,
          diameterDeltaMm: null,
          cbctpaiDelta: null,
          healingCategory: 'Unconfirmed — T2 seed hit non-radiolucent tissue (verify T2 seed or confirm bone fill on MPR)',
        };
      } else {
        const volDelta = t2.volumeMm3 - t1.volumeMm3;
        const reductionPct = t1.volumeMm3 > 0 ? ((t1.volumeMm3 - t2.volumeMm3) / t1.volumeMm3) * 100 : null;
        const diamDelta = t2.maxDiameterMm - t1.maxDiameterMm;
        const scoreDelta = t2.cbctpai.score - t1.cbctpai.score;
        let healingCategory = 'Stable';
        if (reductionPct !== null && reductionPct >= 50) healingCategory = 'Significant healing (>=50% volume reduction)';
        else if (reductionPct !== null && reductionPct >= 15) healingCategory = 'Partial healing';
        else if (reductionPct !== null && reductionPct <= -15) healingCategory = 'Enlarging lesion';

        comparison = {
          blocked: false,
          volumeDeltaMm3: round(volDelta, 2),
          healingReductionPct: round(reductionPct, 1),
          diameterDeltaMm: round(diamDelta, 2),
          cbctpaiDelta: scoreDelta,
          healingCategory,
        };
      }
    }
  }

  if (onProgress) onProgress(100, 'Periapical CBCT analysis complete.');
  return {
    app: APP,
    options: opts,
    seedRasMm,
    t2SeedRasMm: options.t2SeedRasMm ?? null,
    t1,
    t2,
    comparison,
    warnings,
  };
}

export function buildPeriapicalReportJson(result, provenance = {}) {
  const stripMask = (entry) => {
    if (!entry) return null;
    const { mask: _m, ...rest } = entry;
    return rest;
  };
  return JSON.stringify(
    {
      app: result.app,
      generatedAt: new Date().toISOString(),
      disclaimer: 'Research and educational endodontic CBCTPAI volumetry only — not a cleared clinical diagnostic device.',
      provenance,
      options: result.options,
      seedRasMm: result.seedRasMm,
      t2SeedRasMm: result.t2SeedRasMm,
      baselineT1: stripMask(result.t1),
      followupT2: stripMask(result.t2),
      longitudinalComparison: result.comparison,
      warnings: result.warnings,
    },
    null,
    2,
  );
}

export function buildPeriapicalCsv(result) {
  const rows = [
    ['timepoint', 'metric', 'value', 'unit'],
    ['T1', 'cbctpai_score', result.t1.cbctpai.label, 'score'],
    ['T1', 'max_diameter_mm', result.t1.maxDiameterMm, 'mm'],
    ['T1', 'volume_mm3', result.t1.volumeMm3, 'mm^3'],
    ['T1', 'extent_x_mm', result.t1.extentsMm.x, 'mm'],
    ['T1', 'extent_y_mm', result.t1.extentsMm.y, 'mm'],
    ['T1', 'extent_z_mm', result.t1.extentsMm.z, 'mm'],
    ['T1', 'mean_hu', result.t1.meanHu ?? '', 'HU'],
    ['T1', 'exterior_air_contact_voxels', result.t1.cortical.exteriorAirContactVoxels, 'voxels'],
  ];
  if (result.t2 && result.comparison) {
    rows.push(
      ['T2', 'cbctpai_score', result.t2.cbctpai.label, 'score'],
      ['T2', 'max_diameter_mm', result.t2.maxDiameterMm, 'mm'],
      ['T2', 'volume_mm3', result.t2.volumeMm3, 'mm^3'],
      ['T2', 'mean_hu', result.t2.meanHu ?? '', 'HU'],
      ['T1_to_T2', 'volume_delta_mm3', result.comparison.volumeDeltaMm3 ?? '', 'mm^3'],
      ['T1_to_T2', 'healing_reduction_pct', result.comparison.healingReductionPct ?? '', '%'],
      ['T1_to_T2', 'diameter_delta_mm', result.comparison.diameterDeltaMm ?? '', 'mm'],
      ['T1_to_T2', 'cbctpai_delta', result.comparison.cbctpaiDelta ?? '', 'score'],
      ['T1_to_T2', 'healing_category', `"${result.comparison.healingCategory}"`, ''],
    );
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
