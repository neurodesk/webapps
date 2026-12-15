// 3D dental mesh geometry algorithms:
// - Exact point-to-triangle closest point (Ericson Voronoi regions + feature classification)
// - AABB BVH acceleration with Bærentzen & Aanæs (2005) angle-weighted pseudo-normals & boundary topology
// - Möller–Trumbore raycasting returning exact barycentric coordinates
// - Exact 3D proper rigid registration via Horn (1987) unit-quaternion closed form (det(R) = +1)
// - Pre-aligned hybrid point-to-plane + Horn trimmed 3D ICP with exact SO(3) Rodrigues updates
// - Exact sub-triangle clipped signed surface-to-surface distance fields, contact/penetration area,
//   and bilateral/anterior-posterior balance with open-mesh boundary & max-distance filtering
// - Plane least-squares fit (PCA) and mesh cross-section plane slicing
//
// Pure DOM-free module; runs identically in Node tests and Web Workers.

import { buildMeshObject } from './mesh3d.js';

const EPS = 1e-12;

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function norm3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > EPS ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 1];
}

function mulMat3(a, b) {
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

function mulMat3Vec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

function det3(R) {
  return (
    R[0] * (R[4] * R[8] - R[5] * R[7]) -
    R[1] * (R[3] * R[8] - R[5] * R[6]) +
    R[2] * (R[3] * R[7] - R[4] * R[6])
  );
}

/**
 * Exact SO(3) rotation matrix exp([w]_x) via Rodrigues' formula (det === +1).
 */
function rodriguesMat3(wx, wy, wz) {
  const theta = Math.hypot(wx, wy, wz);
  if (theta < 1e-12) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const kx = wx / theta;
  const ky = wy / theta;
  const kz = wz / theta;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const v = 1 - c;
  return [
    c + kx * kx * v, kx * ky * v - kz * s, kx * kz * v + ky * s,
    ky * kx * v + kz * s, c + ky * ky * v, ky * kz * v - kx * s,
    kz * kx * v - ky * s, kz * ky * v + kx * s, c + kz * kz * v,
  ];
}

/**
 * Solve a small dense linear system A x = b (size n x n) via Gaussian elimination with partial pivoting.
 * Returns Float64Array solution or null if singular.
 */
function solveLinearSystem(A, b, n) {
  const M = new Float64Array(n * (n + 1));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) M[r * (n + 1) + c] = A[r * n + c];
    M[r * (n + 1) + n] = b[r];
  }
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col * (n + 1) + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * (n + 1) + col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-14) return null;
    if (pivotRow !== col) {
      for (let c = col; c <= n; c++) {
        const tmp = M[col * (n + 1) + c];
        M[col * (n + 1) + c] = M[pivotRow * (n + 1) + c];
        M[pivotRow * (n + 1) + c] = tmp;
      }
    }
    const diag = M[col * (n + 1) + col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r * (n + 1) + col] / diag;
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r * (n + 1) + c] -= factor * M[col * (n + 1) + c];
      }
    }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let sum = M[r * (n + 1) + n];
    for (let c = r + 1; c < n; c++) sum -= M[r * (n + 1) + c] * x[c];
    x[r] = sum / M[r * (n + 1) + r];
  }
  return x;
}

/**
 * Jacobi eigensolver for a real symmetric n×n matrix (stored flat row-major).
 * Uses a scale-relative stopping tolerance so well-conditioned matrices stop early.
 * Returns sorted eigenvalues/eigenvectors in descending eigenvalue order.
 */
export function jacobiSymmetricEigen(matrix, n) {
  const a = Float64Array.from(matrix);
  const v = new Float64Array(n * n);
  let scale = 0;
  for (let i = 0; i < n; i++) {
    v[i * n + i] = 1;
    for (let j = 0; j < n; j++) {
      const absVal = Math.abs(a[i * n + j]);
      if (absVal > scale) scale = absVal;
    }
  }
  const tol = Math.max(1e-15, 1e-12 * scale);

  for (let sweep = 0; sweep < 64; sweep++) {
    let maxOff = 0;
    let p = 0;
    let q = 1;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const val = Math.abs(a[i * n + j]);
        if (val > maxOff) {
          maxOff = val;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff <= tol) break;

    const app = a[p * n + p];
    const aqq = a[q * n + q];
    const apq = a[p * n + q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;

    a[p * n + p] = app - t * apq;
    a[q * n + q] = aqq + t * apq;
    a[p * n + q] = 0;
    a[q * n + p] = 0;

    for (let r = 0; r < n; r++) {
      if (r === p || r === q) continue;
      const arp = a[r * n + p];
      const arq = a[r * n + q];
      a[r * n + p] = c * arp - s * arq;
      a[p * n + r] = a[r * n + p];
      a[r * n + q] = s * arp + c * arq;
      a[q * n + r] = a[r * n + q];
    }
    for (let r = 0; r < n; r++) {
      const vrp = v[r * n + p];
      const vrq = v[r * n + q];
      v[r * n + p] = c * vrp - s * vrq;
      v[r * n + q] = s * vrp + c * vrq;
    }
  }

  const pairs = [];
  for (let i = 0; i < n; i++) {
    const vec = new Array(n);
    for (let r = 0; r < n; r++) vec[r] = v[r * n + i];
    pairs.push({ value: a[i * n + i], vector: vec });
  }
  pairs.sort((x, y) => y.value - x.value);
  return pairs;
}

/**
 * Exact closest point on triangle (a, b, c) to query point p (Ericson 2004, Section 5.1.5).
 * Returns { point: [x,y,z], distSq, bary: [u,v,w], feature: 'v0'|'v1'|'v2'|'e01'|'e12'|'e20'|'face' }.
 */
export function closestPointOnTriangle(p, a, b, c) {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const acx = c[0] - a[0];
  const acy = c[1] - a[1];
  const acz = c[2] - a[2];
  const apx = p[0] - a[0];
  const apy = p[1] - a[1];
  const apz = p[2] - a[2];

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    const dx = p[0] - a[0];
    const dy = p[1] - a[1];
    const dz = p[2] - a[2];
    return { point: [a[0], a[1], a[2]], distSq: dx * dx + dy * dy + dz * dz, bary: [1, 0, 0], feature: 'v0' };
  }

  const bpx = p[0] - b[0];
  const bpy = p[1] - b[1];
  const bpz = p[2] - b[2];
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    const dx = p[0] - b[0];
    const dy = p[1] - b[1];
    const dz = p[2] - b[2];
    return { point: [b[0], b[1], b[2]], distSq: dx * dx + dy * dy + dz * dz, bary: [0, 1, 0], feature: 'v1' };
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const qx = a[0] + v * abx;
    const qy = a[1] + v * aby;
    const qz = a[2] + v * abz;
    const dx = p[0] - qx;
    const dy = p[1] - qy;
    const dz = p[2] - qz;
    return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [1 - v, v, 0], feature: 'e01' };
  }

  const cpx = p[0] - c[0];
  const cpy = p[1] - c[1];
  const cpz = p[2] - c[2];
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    const dx = p[0] - c[0];
    const dy = p[1] - c[1];
    const dz = p[2] - c[2];
    return { point: [c[0], c[1], c[2]], distSq: dx * dx + dy * dy + dz * dz, bary: [0, 0, 1], feature: 'v2' };
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const qx = a[0] + w * acx;
    const qy = a[1] + w * acy;
    const qz = a[2] + w * acz;
    const dx = p[0] - qx;
    const dy = p[1] - qy;
    const dz = p[2] - qz;
    return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [1 - w, 0, w], feature: 'e20' };
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const qx = b[0] + w * (c[0] - b[0]);
    const qy = b[1] + w * (c[1] - b[1]);
    const qz = b[2] + w * (c[2] - b[2]);
    const dx = p[0] - qx;
    const dy = p[1] - qy;
    const dz = p[2] - qz;
    return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [0, 1 - w, w], feature: 'e12' };
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const qx = a[0] + abx * v + acx * w;
  const qy = a[1] + aby * v + acy * w;
  const qz = a[2] + abz * v + acz * w;
  const dx = p[0] - qx;
  const dy = p[1] - qy;
  const dz = p[2] - qz;
  return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [1 - v - w, v, w], feature: 'face' };
}

/**
 * Precompute Bærentzen & Aanæs (2005) angle-weighted vertex pseudo-normals,
 * interior edge pseudo-normals, and open-mesh boundary edge/vertex flags.
 */
function buildPseudoNormalTopology(mesh) {
  const { vertices, indices, faceNormals, vertexCount, triangleCount } = mesh;
  const vertexPseudoNormals = new Float32Array(vertexCount * 3);
  const boundaryVertices = new Uint8Array(vertexCount);
  const triBoundaryEdgeMask = new Uint8Array(triangleCount);
  const triEdgeNormals = new Float32Array(triangleCount * 9);

  // Undirected edge -> { count, nx, ny, nz, firstTri, firstLocalEdge }
  const edgeMap = new Map();

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];

    const ax = vertices[i0 * 3]; const ay = vertices[i0 * 3 + 1]; const az = vertices[i0 * 3 + 2];
    const bx = vertices[i1 * 3]; const by = vertices[i1 * 3 + 1]; const bz = vertices[i1 * 3 + 2];
    const cx = vertices[i2 * 3]; const cy = vertices[i2 * 3 + 1]; const cz = vertices[i2 * 3 + 2];

    const fnx = faceNormals[t * 3];
    const fny = faceNormals[t * 3 + 1];
    const fnz = faceNormals[t * 3 + 2];

    // Interior angles at i0, i1, i2 for Bærentzen & Aanæs angle-weighted vertex pseudo-normals
    const abx = bx - ax; const aby = by - ay; const abz = bz - az;
    const acx = cx - ax; const acy = cy - ay; const acz = cz - az;
    const bcx = cx - bx; const bcy = cy - by; const bcz = cz - bz;
    const lAB = Math.hypot(abx, aby, abz) || 1;
    const lAC = Math.hypot(acx, acy, acz) || 1;
    const lBC = Math.hypot(bcx, bcy, bcz) || 1;

    const ang0 = Math.acos(Math.max(-1, Math.min(1, (abx * acx + aby * acy + abz * acz) / (lAB * lAC))));
    const ang1 = Math.acos(Math.max(-1, Math.min(1, (-abx * bcx - aby * bcy - abz * bcz) / (lAB * lBC))));
    const ang2 = Math.max(0, Math.PI - ang0 - ang1);

    vertexPseudoNormals[i0 * 3] += fnx * ang0;
    vertexPseudoNormals[i0 * 3 + 1] += fny * ang0;
    vertexPseudoNormals[i0 * 3 + 2] += fnz * ang0;
    vertexPseudoNormals[i1 * 3] += fnx * ang1;
    vertexPseudoNormals[i1 * 3 + 1] += fny * ang1;
    vertexPseudoNormals[i1 * 3 + 2] += fnz * ang1;
    vertexPseudoNormals[i2 * 3] += fnx * ang2;
    vertexPseudoNormals[i2 * 3 + 1] += fny * ang2;
    vertexPseudoNormals[i2 * 3 + 2] += fnz * ang2;

    // Register 3 triangle edges: 0 = (i0,i1), 1 = (i1,i2), 2 = (i2,i0)
    const pairs = [[i0, i1], [i1, i2], [i2, i0]];
    for (let e = 0; e < 3; e++) {
      const u = pairs[e][0];
      const v = pairs[e][1];
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const key = lo * vertexCount + hi;
      let rec = edgeMap.get(key);
      if (!rec) {
        rec = { count: 1, nx: fnx, ny: fny, nz: fnz, lo, hi };
        edgeMap.set(key, rec);
      } else {
        rec.count++;
        rec.nx += fnx;
        rec.ny += fny;
        rec.nz += fnz;
      }
    }
  }

  for (let i = 0; i < vertexCount; i++) {
    const nx = vertexPseudoNormals[i * 3];
    const ny = vertexPseudoNormals[i * 3 + 1];
    const nz = vertexPseudoNormals[i * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > EPS) {
      vertexPseudoNormals[i * 3] = nx / len;
      vertexPseudoNormals[i * 3 + 1] = ny / len;
      vertexPseudoNormals[i * 3 + 2] = nz / len;
    } else {
      vertexPseudoNormals[i * 3] = 0;
      vertexPseudoNormals[i * 3 + 1] = 0;
      vertexPseudoNormals[i * 3 + 2] = 1;
    }
  }

  for (const rec of edgeMap.values()) {
    if (rec.count === 1) {
      boundaryVertices[rec.lo] = 1;
      boundaryVertices[rec.hi] = 1;
    }
    const len = Math.hypot(rec.nx, rec.ny, rec.nz);
    if (len > EPS) {
      rec.nx /= len;
      rec.ny /= len;
      rec.nz /= len;
    }
  }

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const pairs = [[i0, i1], [i1, i2], [i2, i0]];
    let mask = 0;
    for (let e = 0; e < 3; e++) {
      const u = pairs[e][0];
      const v = pairs[e][1];
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const rec = edgeMap.get(lo * vertexCount + hi);
      if (rec && rec.count === 1) {
        mask |= (1 << e);
      }
      const base = t * 9 + e * 3;
      if (rec && Math.hypot(rec.nx, rec.ny, rec.nz) > EPS) {
        triEdgeNormals[base] = rec.nx;
        triEdgeNormals[base + 1] = rec.ny;
        triEdgeNormals[base + 2] = rec.nz;
      } else {
        triEdgeNormals[base] = faceNormals[t * 3];
        triEdgeNormals[base + 1] = faceNormals[t * 3 + 1];
        triEdgeNormals[base + 2] = faceNormals[t * 3 + 2];
      }
    }
    triBoundaryEdgeMask[t] = mask;
  }

  return {
    vertexPseudoNormals,
    boundaryVertices,
    triBoundaryEdgeMask,
    triEdgeNormals,
  };
}

/**
 * Build an AABB BVH over a triangle mesh for fast exact closest-point queries & raycasting.
 */
export function buildMeshBvh(mesh, leafSize = 8) {
  const { vertices, indices, triangleCount } = mesh;
  const triOrder = new Uint32Array(triangleCount);
  const triBoxes = new Float32Array(triangleCount * 6);
  const centroids = new Float32Array(triangleCount * 3);

  for (let t = 0; t < triangleCount; t++) {
    triOrder[t] = t;
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const x0 = vertices[i0];
    const y0 = vertices[i0 + 1];
    const z0 = vertices[i0 + 2];
    const x1 = vertices[i1];
    const y1 = vertices[i1 + 1];
    const z1 = vertices[i1 + 2];
    const x2 = vertices[i2];
    const y2 = vertices[i2 + 1];
    const z2 = vertices[i2 + 2];

    triBoxes[t * 6] = Math.min(x0, x1, x2);
    triBoxes[t * 6 + 1] = Math.min(y0, y1, y2);
    triBoxes[t * 6 + 2] = Math.min(z0, z1, z2);
    triBoxes[t * 6 + 3] = Math.max(x0, x1, x2);
    triBoxes[t * 6 + 4] = Math.max(y0, y1, y2);
    triBoxes[t * 6 + 5] = Math.max(z0, z1, z2);

    centroids[t * 3] = (x0 + x1 + x2) / 3;
    centroids[t * 3 + 1] = (y0 + y1 + y2) / 3;
    centroids[t * 3 + 2] = (z0 + z1 + z2) / 3;
  }

  const nodes = [];

  function buildNode(start, count) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let k = start; k < start + count; k++) {
      const t = triOrder[k] * 6;
      if (triBoxes[t] < minX) minX = triBoxes[t];
      if (triBoxes[t + 1] < minY) minY = triBoxes[t + 1];
      if (triBoxes[t + 2] < minZ) minZ = triBoxes[t + 2];
      if (triBoxes[t + 3] > maxX) maxX = triBoxes[t + 3];
      if (triBoxes[t + 4] > maxY) maxY = triBoxes[t + 4];
      if (triBoxes[t + 5] > maxZ) maxZ = triBoxes[t + 5];
    }

    const nodeIndex = nodes.length;
    const node = { minX, minY, minZ, maxX, maxY, maxZ, start, count, left: -1, right: -1 };
    nodes.push(node);

    if (count <= leafSize) return nodeIndex;

    const ex = maxX - minX;
    const ey = maxY - minY;
    const ez = maxZ - minZ;
    const axis = ex >= ey && ex >= ez ? 0 : (ey >= ez ? 1 : 2);
    const midCoord = 0.5 * (
      axis === 0 ? minX + maxX : (axis === 1 ? minY + maxY : minZ + maxZ)
    );

    let i = start;
    let j = start + count - 1;
    while (i <= j) {
      if (centroids[triOrder[i] * 3 + axis] < midCoord) {
        i++;
      } else {
        const tmp = triOrder[i];
        triOrder[i] = triOrder[j];
        triOrder[j] = tmp;
        j--;
      }
    }

    let leftCount = i - start;
    if (leftCount === 0 || leftCount === count) {
      leftCount = Math.floor(count / 2);
    }

    node.left = buildNode(start, leftCount);
    node.right = buildNode(start + leftCount, count - leftCount);
    return nodeIndex;
  }

  buildNode(0, triangleCount);
  const topology = buildPseudoNormalTopology(mesh);
  return { mesh, nodes, triOrder, topology };
}

function pointBoxDistSq(p, node) {
  const dx = p[0] < node.minX ? node.minX - p[0] : (p[0] > node.maxX ? p[0] - node.maxX : 0);
  const dy = p[1] < node.minY ? node.minY - p[1] : (p[1] > node.maxY ? p[1] - node.maxY : 0);
  const dz = p[2] < node.minZ ? node.minZ - p[2] : (p[2] > node.maxZ ? p[2] - node.maxZ : 0);
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Exact closest point on `bvh.mesh` to 3D query point `p`, using Bærentzen & Aanæs (2005)
 * angle-weighted pseudo-normals (face / interior-edge / vertex) and open-border flagging.
 * Returns { point, normal, distance, signedDistance, triangleIndex, feature, isBoundary }.
 */
export function queryClosestPoint(bvh, p) {
  const { mesh, nodes, triOrder, topology } = bvh;
  const { vertices, indices, faceNormals } = mesh;
  let bestDistSq = Infinity;
  let bestPoint = [0, 0, 0];
  let bestFeature = 'face';
  let bestTri = 0;

  const stack = [0];
  while (stack.length > 0) {
    const idx = stack.pop();
    const node = nodes[idx];
    if (pointBoxDistSq(p, node) >= bestDistSq) continue;

    if (node.left === -1) {
      for (let k = node.start; k < node.start + node.count; k++) {
        const t = triOrder[k];
        const i0 = indices[t * 3] * 3;
        const i1 = indices[t * 3 + 1] * 3;
        const i2 = indices[t * 3 + 2] * 3;
        const a = [vertices[i0], vertices[i0 + 1], vertices[i0 + 2]];
        const b = [vertices[i1], vertices[i1 + 1], vertices[i1 + 2]];
        const c = [vertices[i2], vertices[i2 + 1], vertices[i2 + 2]];
        const res = closestPointOnTriangle(p, a, b, c);
        if (res.distSq < bestDistSq) {
          bestDistSq = res.distSq;
          bestPoint = res.point;
          bestFeature = res.feature;
          bestTri = t;
        }
      }
    } else {
      const dL = pointBoxDistSq(p, nodes[node.left]);
      const dR = pointBoxDistSq(p, nodes[node.right]);
      if (dL < dR) {
        if (dR < bestDistSq) stack.push(node.right);
        if (dL < bestDistSq) stack.push(node.left);
      } else {
        if (dL < bestDistSq) stack.push(node.left);
        if (dR < bestDistSq) stack.push(node.right);
      }
    }
  }

  let nx = faceNormals[bestTri * 3];
  let ny = faceNormals[bestTri * 3 + 1];
  let nz = faceNormals[bestTri * 3 + 2];
  let isBoundary = false;

  if (topology) {
    const v0 = indices[bestTri * 3];
    const v1 = indices[bestTri * 3 + 1];
    const v2 = indices[bestTri * 3 + 2];
    if (bestFeature === 'v0') {
      nx = topology.vertexPseudoNormals[v0 * 3];
      ny = topology.vertexPseudoNormals[v0 * 3 + 1];
      nz = topology.vertexPseudoNormals[v0 * 3 + 2];
      isBoundary = topology.boundaryVertices[v0] === 1;
    } else if (bestFeature === 'v1') {
      nx = topology.vertexPseudoNormals[v1 * 3];
      ny = topology.vertexPseudoNormals[v1 * 3 + 1];
      nz = topology.vertexPseudoNormals[v1 * 3 + 2];
      isBoundary = topology.boundaryVertices[v1] === 1;
    } else if (bestFeature === 'v2') {
      nx = topology.vertexPseudoNormals[v2 * 3];
      ny = topology.vertexPseudoNormals[v2 * 3 + 1];
      nz = topology.vertexPseudoNormals[v2 * 3 + 2];
      isBoundary = topology.boundaryVertices[v2] === 1;
    } else if (bestFeature === 'e01') {
      const base = bestTri * 9;
      nx = topology.triEdgeNormals[base];
      ny = topology.triEdgeNormals[base + 1];
      nz = topology.triEdgeNormals[base + 2];
      isBoundary = (topology.triBoundaryEdgeMask[bestTri] & 1) !== 0;
    } else if (bestFeature === 'e12') {
      const base = bestTri * 9 + 3;
      nx = topology.triEdgeNormals[base];
      ny = topology.triEdgeNormals[base + 1];
      nz = topology.triEdgeNormals[base + 2];
      isBoundary = (topology.triBoundaryEdgeMask[bestTri] & 2) !== 0;
    } else if (bestFeature === 'e20') {
      const base = bestTri * 9 + 6;
      nx = topology.triEdgeNormals[base];
      ny = topology.triEdgeNormals[base + 1];
      nz = topology.triEdgeNormals[base + 2];
      isBoundary = (topology.triBoundaryEdgeMask[bestTri] & 4) !== 0;
    }
  }

  const dist = Math.sqrt(bestDistSq);
  const dVec = [p[0] - bestPoint[0], p[1] - bestPoint[1], p[2] - bestPoint[2]];
  const sign = dVec[0] * nx + dVec[1] * ny + dVec[2] * nz >= 0 ? 1 : -1;

  return {
    point: bestPoint,
    normal: [nx, ny, nz],
    distance: dist,
    signedDistance: sign * dist,
    triangleIndex: bestTri,
    feature: bestFeature,
    isBoundary,
  };
}

function rayIntersectsBox(origin, invDir, node, maxT) {
  let tmin = -Infinity;
  let tmax = maxT;
  const bounds = [
    [node.minX, node.maxX],
    [node.minY, node.maxY],
    [node.minZ, node.maxZ],
  ];
  for (let a = 0; a < 3; a++) {
    let t0 = (bounds[a][0] - origin[a]) * invDir[a];
    let t1 = (bounds[a][1] - origin[a]) * invDir[a];
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tmin) tmin = t0;
    if (t1 < tmax) tmax = t1;
    if (tmax < Math.max(0, tmin)) return false;
  }
  return true;
}

/**
 * BVH-accelerated Möller–Trumbore ray-mesh intersection.
 * Returns nearest hit { point, normal, distance, triangleIndex, bary: [w0, w1, w2] } or null.
 */
export function raycastMesh(bvh, origin, dir) {
  const d = norm3(dir);
  const invDir = [
    Math.abs(d[0]) > 1e-12 ? 1 / d[0] : 1e12,
    Math.abs(d[1]) > 1e-12 ? 1 / d[1] : 1e12,
    Math.abs(d[2]) > 1e-12 ? 1 / d[2] : 1e12,
  ];
  const { mesh, nodes, triOrder } = bvh;
  const { vertices, indices, faceNormals } = mesh;

  let bestT = Infinity;
  let bestTri = -1;
  let bestU = 0;
  let bestV = 0;
  const stack = [0];

  while (stack.length > 0) {
    const idx = stack.pop();
    const node = nodes[idx];
    if (!rayIntersectsBox(origin, invDir, node, bestT)) continue;

    if (node.left === -1) {
      for (let k = node.start; k < node.start + node.count; k++) {
        const t = triOrder[k];
        const i0 = indices[t * 3] * 3;
        const i1 = indices[t * 3 + 1] * 3;
        const i2 = indices[t * 3 + 2] * 3;
        const e1x = vertices[i1] - vertices[i0];
        const e1y = vertices[i1 + 1] - vertices[i0 + 1];
        const e1z = vertices[i1 + 2] - vertices[i0 + 2];
        const e2x = vertices[i2] - vertices[i0];
        const e2y = vertices[i2 + 1] - vertices[i0 + 1];
        const e2z = vertices[i2 + 2] - vertices[i0 + 2];

        const px = d[1] * e2z - d[2] * e2y;
        const py = d[2] * e2x - d[0] * e2z;
        const pz = d[0] * e2y - d[1] * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-10) continue;
        const invDet = 1 / det;

        const tx = origin[0] - vertices[i0];
        const ty = origin[1] - vertices[i0 + 1];
        const tz = origin[2] - vertices[i0 + 2];
        const u = (tx * px + ty * py + tz * pz) * invDet;
        if (u < -1e-6 || u > 1 + 1e-6) continue;

        const qx = ty * e1z - tz * e1y;
        const qy = tz * e1x - tx * e1z;
        const qz = tx * e1y - ty * e1x;
        const v = (d[0] * qx + d[1] * qy + d[2] * qz) * invDet;
        if (v < -1e-6 || u + v > 1 + 1e-6) continue;

        const dist = (e2x * qx + e2y * qy + e2z * qz) * invDet;
        if (dist > 1e-6 && dist < bestT) {
          bestT = dist;
          bestTri = t;
          bestU = Math.max(0, Math.min(1, u));
          bestV = Math.max(0, Math.min(1, v));
        }
      }
    } else {
      stack.push(node.right, node.left);
    }
  }

  if (bestTri < 0) return null;
  const w0 = Math.max(0, 1 - bestU - bestV);
  return {
    point: [
      origin[0] + d[0] * bestT,
      origin[1] + d[1] * bestT,
      origin[2] + d[2] * bestT,
    ],
    normal: [
      faceNormals[bestTri * 3],
      faceNormals[bestTri * 3 + 1],
      faceNormals[bestTri * 3 + 2],
    ],
    distance: bestT,
    triangleIndex: bestTri,
    bary: [w0, bestU, bestV],
  };
}

/**
 * Exact 3D proper rigid registration (Horn 1987 closed-form unit-quaternion method).
 * Finds proper rotation R (det(R) === +1, reflection strictly disallowed) and translation t
 * minimizing sum_i || R * sourcePts[i] + t - targetPts[i] ||^2.
 */
export function fitRigid3dKabsch(sourcePts, targetPts) {
  if (!Array.isArray(sourcePts) || !Array.isArray(targetPts) || sourcePts.length !== targetPts.length) {
    throw new Error('fitRigid3dKabsch requires equal-length source and target 3D point arrays.');
  }
  const n = sourcePts.length;
  if (n < 3) {
    throw new Error('3D rigid registration requires at least 3 paired landmarks.');
  }

  let sx = 0; let sy = 0; let sz = 0;
  let tx = 0; let ty = 0; let tz = 0;
  for (let i = 0; i < n; i++) {
    const p = sourcePts[i];
    const q = targetPts[i];
    if (
      !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2]) ||
      !Number.isFinite(q[0]) || !Number.isFinite(q[1]) || !Number.isFinite(q[2])
    ) {
      throw new RangeError('fitRigid3dKabsch points must have finite 3D coordinates.');
    }
    sx += p[0]; sy += p[1]; sz += p[2];
    tx += q[0]; ty += q[1]; tz += q[2];
  }
  const meanS = [sx / n, sy / n, sz / n];
  const meanT = [tx / n, ty / n, tz / n];

  let sxx = 0; let sxy = 0; let sxz = 0;
  let syx = 0; let syy = 0; let syz = 0;
  let szx = 0; let szy = 0; let szz = 0;
  for (let i = 0; i < n; i++) {
    const px = sourcePts[i][0] - meanS[0];
    const py = sourcePts[i][1] - meanS[1];
    const pz = sourcePts[i][2] - meanS[2];
    const qx = targetPts[i][0] - meanT[0];
    const qy = targetPts[i][1] - meanT[1];
    const qz = targetPts[i][2] - meanT[2];
    sxx += px * qx; sxy += px * qy; sxz += px * qz;
    syx += py * qx; syy += py * qy; syz += py * qz;
    szx += pz * qx; szy += pz * qy; szz += pz * qz;
  }

  const N = [
    sxx + syy + szz, syz - szy, szx - sxz, sxy - syx,
    syz - szy, sxx - syy - szz, sxy + syx, szx + sxz,
    szx - sxz, sxy + syx, -sxx + syy - szz, syz + szy,
    sxy - syx, szx + sxz, syz + szy, -sxx - syy + szz,
  ];
  const eigen = jacobiSymmetricEigen(N, 4);
  const q = eigen[0].vector;
  const qLen = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  const qw = q[0] / qLen;
  const qx = q[1] / qLen;
  const qy = q[2] / qLen;
  const qz = q[3] / qLen;

  const R = [
    1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qw * qz), 2 * (qx * qz + qw * qy),
    2 * (qx * qy + qw * qz), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qw * qx),
    2 * (qx * qz - qw * qy), 2 * (qy * qz + qw * qx), 1 - 2 * (qx * qx + qy * qy),
  ];

  const t = [
    meanT[0] - (R[0] * meanS[0] + R[1] * meanS[1] + R[2] * meanS[2]),
    meanT[1] - (R[3] * meanS[0] + R[4] * meanS[1] + R[5] * meanS[2]),
    meanT[2] - (R[6] * meanS[0] + R[7] * meanS[1] + R[8] * meanS[2]),
  ];

  const applyPoint = (p) => [
    R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0],
    R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1],
    R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2],
  ];

  let sumSq = 0;
  const residuals = [];
  for (let i = 0; i < n; i++) {
    const m = applyPoint(sourcePts[i]);
    const err = Math.hypot(m[0] - targetPts[i][0], m[1] - targetPts[i][1], m[2] - targetPts[i][2]);
    residuals.push(err);
    sumSq += err * err;
  }

  return {
    R,
    t,
    det: det3(R),
    rmsMm: Math.sqrt(sumSq / n),
    residuals,
    applyPoint,
  };
}

/**
 * Apply a 3D rigid transform { R, t } to a mesh, returning a new transformed mesh object.
 */
export function transformMeshRigid(mesh, R, t) {
  const outVerts = new Float32Array(mesh.vertices.length);
  for (let i = 0; i < mesh.vertexCount; i++) {
    const x = mesh.vertices[i * 3];
    const y = mesh.vertices[i * 3 + 1];
    const z = mesh.vertices[i * 3 + 2];
    outVerts[i * 3] = R[0] * x + R[1] * y + R[2] * z + t[0];
    outVerts[i * 3 + 1] = R[3] * x + R[4] * y + R[5] * z + t[1];
    outVerts[i * 3 + 2] = R[6] * x + R[7] * y + R[8] * z + t[2];
  }
  return buildMeshObject(outVerts, new Uint32Array(mesh.indices), {
    format: mesh.format,
    vertexColors: mesh.vertexColors ? new Uint8Array(mesh.vertexColors) : null,
  });
}

/**
 * Extract Euler angles (yawDeg around Z, pitchDeg around X, rollDeg around Y) matching
 * `buildEulerRotation3(yawDeg, pitchDeg, rollDeg) = Rx(pitch) * Ry(roll) * Rz(yaw)`.
 */
export function rotationMatrixToEulerDeg(R) {
  const sinRoll = Math.max(-1, Math.min(1, R[2]));
  const rollRad = Math.asin(sinRoll);
  const cosRoll = Math.cos(rollRad);
  let yawRad = 0;
  let pitchRad = 0;
  if (Math.abs(cosRoll) > 1e-6) {
    yawRad = Math.atan2(-R[1], R[0]);
    pitchRad = Math.atan2(-R[5], R[8]);
  } else {
    pitchRad = Math.atan2(R[7], R[4]);
    yawRad = 0;
  }
  const toDeg = 180 / Math.PI;
  return {
    yawDeg: yawRad * toDeg,
    pitchDeg: pitchRad * toDeg,
    rollDeg: rollRad * toDeg,
  };
}

function computePointsPcaFrame(pts) {
  const n = pts.length;
  let cx = 0; let cy = 0; let cz = 0;
  for (let i = 0; i < n; i++) {
    cx += pts[i][0]; cy += pts[i][1]; cz += pts[i][2];
  }
  const centroid = [cx / n, cy / n, cz / n];
  let cxx = 0; let cxy = 0; let cxz = 0;
  let cyy = 0; let cyz = 0; let czz = 0;
  for (let i = 0; i < n; i++) {
    const dx = pts[i][0] - centroid[0];
    const dy = pts[i][1] - centroid[1];
    const dz = pts[i][2] - centroid[2];
    cxx += dx * dx; cxy += dx * dy; cxz += dx * dz;
    cyy += dy * dy; cyz += dy * dz; czz += dz * dz;
  }
  const eigen = jacobiSymmetricEigen([cxx, cxy, cxz, cxy, cyy, cyz, cxz, cyz, czz], 3);
  const e0 = norm3(eigen[0].vector);
  const e1 = norm3(eigen[1].vector);
  const e2 = norm3(cross3(e0, e1));
  return { centroid, axes: [e0, e1, e2] };
}

function buildPoseFromFrames(srcFrame, dstFrame, signs) {
  const uS = srcFrame.axes;
  const uT = [
    dstFrame.axes[0].map((v) => v * signs[0]),
    dstFrame.axes[1].map((v) => v * signs[1]),
    dstFrame.axes[2].map((v) => v * signs[2]),
  ];
  // R = [uT0 uT1 uT2] * [uS0 uS1 uS2]^T
  const R = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      R[r * 3 + c] = uT[0][r] * uS[0][c] + uT[1][r] * uS[1][c] + uT[2][r] * uS[2][c];
    }
  }
  const rc = mulMat3Vec(R, srcFrame.centroid);
  const t = [dstFrame.centroid[0] - rc[0], dstFrame.centroid[1] - rc[1], dstFrame.centroid[2] - rc[2]];
  return { R, t };
}

function evaluateTrimmedPose(samplePts, bvh, R, t, trimFraction) {
  const interior = [];
  const all = [];
  let fullSumSq = 0;
  for (let i = 0; i < samplePts.length; i++) {
    const sp = samplePts[i];
    const cur = [
      R[0] * sp[0] + R[1] * sp[1] + R[2] * sp[2] + t[0],
      R[3] * sp[0] + R[4] * sp[1] + R[5] * sp[2] + t[1],
      R[6] * sp[0] + R[7] * sp[1] + R[8] * sp[2] + t[2],
    ];
    const hit = queryClosestPoint(bvh, cur);
    fullSumSq += hit.distance * hit.distance;
    const item = { cur, dst: hit.point, normal: hit.normal, dist: hit.distance, isBoundary: hit.isBoundary };
    all.push(item);
    if (!hit.isBoundary) interior.push(item);
  }
  const pool = interior.length >= Math.max(3, Math.floor(samplePts.length * 0.4)) ? interior : all;
  pool.sort((a, b) => a.dist - b.dist);
  const keepCount = Math.min(pool.length, Math.max(3, Math.floor(pool.length * trimFraction)));
  let keptSumSq = 0;
  for (let i = 0; i < keepCount; i++) {
    keptSumSq += pool[i].dist * pool[i].dist;
  }
  return {
    pool,
    keepCount,
    trimmedRmsMm: Math.sqrt(keptSumSq / keepCount),
    fullRmsMm: Math.sqrt(fullSumSq / samplePts.length),
  };
}

function solvePointToPlaneStep(pairs, keepCount, damping = 1e-4) {
  if (keepCount < 6) return null;
  const H = new Float64Array(36);
  const g = new Float64Array(6);
  for (let i = 0; i < keepCount; i++) {
    const { cur: p, dst: q, normal: n } = pairs[i];
    const cx = p[1] * n[2] - p[2] * n[1];
    const cy = p[2] * n[0] - p[0] * n[2];
    const cz = p[0] * n[1] - p[1] * n[0];
    const row = [cx, cy, cz, n[0], n[1], n[2]];
    const rhs = (q[0] - p[0]) * n[0] + (q[1] - p[1]) * n[1] + (q[2] - p[2]) * n[2];
    for (let r = 0; r < 6; r++) {
      g[r] += row[r] * rhs;
      for (let c = r; c < 6; c++) {
        H[r * 6 + c] += row[r] * row[c];
      }
    }
  }
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < r; c++) H[r * 6 + c] = H[c * 6 + r];
    H[r * 6 + r] += damping * Math.max(1, H[r * 6 + r]) + 1e-9;
  }
  const x = solveLinearSystem(H, g, 6);
  if (!x) return null;
  const angNorm = Math.hypot(x[0], x[1], x[2]);
  const transNorm = Math.hypot(x[3], x[4], x[5]);
  if (!Number.isFinite(angNorm) || !Number.isFinite(transNorm) || angNorm > 0.4 || transNorm > 15) {
    return null;
  }
  const dR = rodriguesMat3(x[0], x[1], x[2]);
  const dt = [x[3], x[4], x[5]];
  return { dR, dt, angNorm, transNorm };
}

/**
 * Trimmed 3D Iterative Closest Point (ICP) rigid registration mapping `sourceMesh` -> `targetMesh`.
 * Uses optional centroid/PCA proper-rotation pre-alignment and hybrid point-to-plane Gauss-Newton
 * with Horn (1987) fallback so `det(R) === +1` holds strictly on every step.
 * `trimFraction` is clamped to [0.25, 1.0].
 */
export function runTrimmedIcp3d(sourceMesh, targetMesh, options = {}) {
  const {
    sourceRoiIndices = null,
    trimFraction = 0.85,
    maxIterations = 80,
    convergenceTolMm = 1e-4,
    maxSamplePoints = 1500,
    initialR = [1, 0, 0, 0, 1, 0, 0, 0, 1],
    initialT = [0, 0, 0],
    preAlign = true,
    targetBvh = null,
    onProgress = null,
  } = options;

  const bvh = targetBvh || buildMeshBvh(targetMesh);
  const candidateIdx = sourceRoiIndices && sourceRoiIndices.length >= 3
    ? Array.from(sourceRoiIndices)
    : Array.from({ length: sourceMesh.vertexCount }, (_, i) => i);

  const step = Math.max(1, Math.floor(candidateIdx.length / maxSamplePoints));
  const samplePts = [];
  for (let i = 0; i < candidateIdx.length; i += step) {
    const vi = candidateIdx[i] * 3;
    samplePts.push([sourceMesh.vertices[vi], sourceMesh.vertices[vi + 1], sourceMesh.vertices[vi + 2]]);
  }
  if (samplePts.length < 3) {
    throw new Error('ICP requires at least 3 valid source surface vertices.');
  }

  let R = Array.from(initialR);
  let t = Array.from(initialT);
  const clampedTrim = Math.max(0.25, Math.min(1, Number(trimFraction) || 0.85));

  // Optional pre-alignment (centroid + 4 proper-rotation PCA orientations) when scans start offset
  let curEval = evaluateTrimmedPose(samplePts, bvh, R, t, clampedTrim);
  const isIdentityStart =
    Math.abs(R[0] - 1) < 1e-9 && Math.abs(R[4] - 1) < 1e-9 && Math.abs(R[8] - 1) < 1e-9 &&
    Math.hypot(t[0], t[1], t[2]) < 1e-9;

  if (preAlign && isIdentityStart && curEval.trimmedRmsMm > 0.4) {
    const targetStep = Math.max(1, Math.floor(targetMesh.vertexCount / maxSamplePoints));
    const targetSample = [];
    for (let i = 0; i < targetMesh.vertexCount; i += targetStep) {
      targetSample.push([targetMesh.vertices[i * 3], targetMesh.vertices[i * 3 + 1], targetMesh.vertices[i * 3 + 2]]);
    }
    const srcFrame = computePointsPcaFrame(samplePts);
    const dstFrame = computePointsPcaFrame(targetSample);
    const candidates = [
      {
        R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        t: [
          dstFrame.centroid[0] - srcFrame.centroid[0],
          dstFrame.centroid[1] - srcFrame.centroid[1],
          dstFrame.centroid[2] - srcFrame.centroid[2],
        ],
      },
      buildPoseFromFrames(srcFrame, dstFrame, [1, 1, 1]),
      buildPoseFromFrames(srcFrame, dstFrame, [1, -1, -1]),
      buildPoseFromFrames(srcFrame, dstFrame, [-1, 1, -1]),
      buildPoseFromFrames(srcFrame, dstFrame, [-1, -1, 1]),
    ];
    for (const cand of candidates) {
      const ev = evaluateTrimmedPose(samplePts, bvh, cand.R, cand.t, clampedTrim);
      if (ev.trimmedRmsMm < curEval.trimmedRmsMm) {
        R = cand.R;
        t = cand.t;
        curEval = ev;
      }
    }
  }

  let damping = 1e-3;
  let converged = false;
  let iterations = 0;

  for (let iter = 0; iter < maxIterations; iter++) {
    iterations = iter + 1;
    if (onProgress) onProgress(iter / maxIterations);

    const prevRms = curEval.trimmedRmsMm;
    let accepted = false;
    let stepAngleDeg = Infinity;
    let stepTransMm = Infinity;

    // 1. Try Levenberg-Marquardt damped point-to-plane step (quadratic local convergence)
    const p2pl = solvePointToPlaneStep(curEval.pool, curEval.keepCount, damping);
    if (p2pl) {
      const trialR = mulMat3(p2pl.dR, R);
      const rt = mulMat3Vec(p2pl.dR, t);
      const trialT = [rt[0] + p2pl.dt[0], rt[1] + p2pl.dt[1], rt[2] + p2pl.dt[2]];
      const trialEval = evaluateTrimmedPose(samplePts, bvh, trialR, trialT, clampedTrim);
      if (trialEval.trimmedRmsMm <= prevRms + 1e-7) {
        R = trialR;
        t = trialT;
        curEval = trialEval;
        damping = Math.max(1e-6, damping * 0.5);
        stepAngleDeg = (p2pl.angNorm * 180) / Math.PI;
        stepTransMm = p2pl.transNorm;
        accepted = true;
      } else {
        damping = Math.min(10, damping * 4);
      }
    }

    // 2. Fallback to exact Horn (1987) point-to-point step when point-to-plane doesn't descend
    if (!accepted) {
      const keepCount = curEval.keepCount;
      const keptSrc = new Array(keepCount);
      const keptDst = new Array(keepCount);
      for (let i = 0; i < keepCount; i++) {
        keptSrc[i] = curEval.pool[i].cur;
        keptDst[i] = curEval.pool[i].dst;
      }
      const delta = fitRigid3dKabsch(keptSrc, keptDst);
      const trialR = mulMat3(delta.R, R);
      const rt = mulMat3Vec(delta.R, t);
      const trialT = [rt[0] + delta.t[0], rt[1] + delta.t[1], rt[2] + delta.t[2]];
      const trialEval = evaluateTrimmedPose(samplePts, bvh, trialR, trialT, clampedTrim);
      if (trialEval.trimmedRmsMm <= prevRms + 1e-7) {
        const trace = Math.max(-1, Math.min(3, delta.R[0] + delta.R[4] + delta.R[8]));
        stepAngleDeg = (Math.acos(Math.max(-1, Math.min(1, (trace - 1) * 0.5))) * 180) / Math.PI;
        stepTransMm = Math.hypot(delta.t[0], delta.t[1], delta.t[2]);
        R = trialR;
        t = trialT;
        curEval = trialEval;
        accepted = true;
      }
    }

    const rmsDelta = Math.abs(prevRms - curEval.trimmedRmsMm);
    if (!accepted || (rmsDelta < convergenceTolMm && stepTransMm < convergenceTolMm * 5 && stepAngleDeg < 0.01)) {
      if (iter >= 2 || curEval.trimmedRmsMm < convergenceTolMm) {
        converged = true;
        break;
      }
    }
  }

  if (onProgress) onProgress(1);

  const applyPoint = (p) => [
    R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0],
    R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1],
    R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2],
  ];

  return {
    R,
    t,
    det: det3(R),
    eulerDeg: rotationMatrixToEulerDeg(R),
    trimmedRmsMm: curEval.trimmedRmsMm,
    fullRmsMm: curEval.fullRmsMm,
    iterations,
    converged,
    sampleCount: samplePts.length,
    applyPoint,
    applyMesh: (m) => transformMeshRigid(m, R, t),
  };
}

/**
 * Sutherland–Hodgman clip of a 3D polygon with attached scalar `{ p: [x,y,z], d }`
 * to the half-space `evalFn(vertex) <= 0`.
 */
export function clipPolygonByHalfSpace(poly, evalFn) {
  if (!poly || poly.length < 3) return [];
  const out = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const fa = evalFn(a);
    const fb = evalFn(b);
    const aIn = fa <= 0;
    const bIn = fb <= 0;
    if (aIn && bIn) {
      out.push(b);
    } else if (aIn && !bIn) {
      const denom = fa - fb;
      const frac = Math.abs(denom) > 1e-15 ? fa / denom : 0;
      out.push({
        p: [
          a.p[0] + frac * (b.p[0] - a.p[0]),
          a.p[1] + frac * (b.p[1] - a.p[1]),
          a.p[2] + frac * (b.p[2] - a.p[2]),
        ],
        d: a.d + frac * (b.d - a.d),
      });
    } else if (!aIn && bIn) {
      const denom = fa - fb;
      const frac = Math.abs(denom) > 1e-15 ? fa / denom : 0;
      out.push({
        p: [
          a.p[0] + frac * (b.p[0] - a.p[0]),
          a.p[1] + frac * (b.p[1] - a.p[1]),
          a.p[2] + frac * (b.p[2] - a.p[2]),
        ],
        d: a.d + frac * (b.d - a.d),
      });
      out.push(b);
    }
  }
  return out;
}

/**
 * Exact 3D area and linear scalar integral `∬ d dA` of a planar convex polygon `[{ p, d }]`.
 */
export function integrateLinearFieldOnPolygon(poly) {
  if (!poly || poly.length < 3) return { area: 0, integral: 0 };
  const p0 = poly[0].p;
  const d0 = poly[0].d;
  let area = 0;
  let integral = 0;
  for (let i = 1; i + 1 < poly.length; i++) {
    const p1 = poly[i].p;
    const p2 = poly[i + 1].p;
    const e1x = p1[0] - p0[0]; const e1y = p1[1] - p0[1]; const e1z = p1[2] - p0[2];
    const e2x = p2[0] - p0[0]; const e2y = p2[1] - p0[1]; const e2z = p2[2] - p0[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const triArea = 0.5 * Math.hypot(nx, ny, nz);
    area += triArea;
    integral += triArea * ((d0 + poly[i].d + poly[i + 1].d) / 3);
  }
  return { area, integral };
}

/**
 * Compute per-vertex signed distance from `sourceMesh` to `targetMesh` with open-mesh
 * boundary exclusion, max-distance overlap gating, and exact sub-triangle clipping for
 * contact, near-contact, penetration, bilateral (L/R), and anterior/posterior areas.
 *
 * Coordinate convention: RAS by default (`xAxisConvention = 'right-positive'`:
 * +X = Patient Right, -X = Patient Left, +Y = Anterior, -Y = Posterior, +Z = Superior).
 */
export function computeMeshSignedDistances(sourceMesh, targetMesh, options = {}) {
  const {
    contactThresholdMm = 0.25,
    nearThresholdMm = 0.5,
    maxDistanceMm = Infinity,
    excludeBoundary = true,
    midlineX = null,
    midlineY = null,
    xAxisConvention = 'right-positive',
    targetBvh = null,
    onProgress = null,
  } = options;
  const bvh = targetBvh || buildMeshBvh(targetMesh);
  const n = sourceMesh.vertexCount;
  const signedDistances = new Float32Array(n);
  const absDistances = new Float32Array(n);
  const validMask = new Uint8Array(n);
  const closestNormals = new Float32Array(n * 3);

  let minSigned = Infinity;
  let maxSigned = -Infinity;
  let sumSigned = 0;
  let sumAbs = 0;
  let sumSq = 0;
  let matchedVertexCount = 0;
  let unmatchedBoundaryCount = 0;
  let unmatchedDistanceCount = 0;

  const progressStride = Math.max(1, Math.floor(n / 20));
  for (let i = 0; i < n; i++) {
    if (onProgress && i % progressStride === 0) onProgress((i / n) * 0.8);
    const p = [
      sourceMesh.vertices[i * 3],
      sourceMesh.vertices[i * 3 + 1],
      sourceMesh.vertices[i * 3 + 2],
    ];
    const hit = queryClosestPoint(bvh, p);
    absDistances[i] = hit.distance;
    closestNormals[i * 3] = hit.normal[0];
    closestNormals[i * 3 + 1] = hit.normal[1];
    closestNormals[i * 3 + 2] = hit.normal[2];

    const rejectedBoundary = excludeBoundary && hit.isBoundary;
    const rejectedDistance = Number.isFinite(maxDistanceMm) && hit.distance > maxDistanceMm;

    if (rejectedBoundary || rejectedDistance) {
      signedDistances[i] = Number.NaN;
      validMask[i] = 0;
      if (rejectedBoundary) unmatchedBoundaryCount++;
      else unmatchedDistanceCount++;
      continue;
    }

    validMask[i] = 1;
    matchedVertexCount++;
    signedDistances[i] = hit.signedDistance;
    if (hit.signedDistance < minSigned) minSigned = hit.signedDistance;
    if (hit.signedDistance > maxSigned) maxSigned = hit.signedDistance;
    sumSigned += hit.signedDistance;
    sumAbs += hit.distance;
    sumSq += hit.signedDistance * hit.signedDistance;
  }

  const splitX = Number.isFinite(midlineX) ? midlineX : sourceMesh.bounds.center[0];
  const splitY = Number.isFinite(midlineY) ? midlineY : sourceMesh.bounds.center[1];
  const rightIsPositiveX = xAxisConvention !== 'left-positive';
  const minValidD = Number.isFinite(maxDistanceMm) ? -maxDistanceMm : -Infinity;

  let contactAreaMm2 = 0;
  let nearAreaMm2 = 0;
  let penetrationAreaMm2 = 0;
  let rightContactAreaMm2 = 0;
  let leftContactAreaMm2 = 0;
  let anteriorContactAreaMm2 = 0;
  let posteriorContactAreaMm2 = 0;

  const { vertices, indices, triangleCount } = sourceMesh;
  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (!validMask[i0] || !validMask[i1] || !validMask[i2]) continue;

    const d0 = signedDistances[i0];
    const d1 = signedDistances[i1];
    const d2 = signedDistances[i2];
    const dMin = Math.min(d0, d1, d2);
    if (dMin > nearThresholdMm) continue;

    const tri = [
      { p: [vertices[i0 * 3], vertices[i0 * 3 + 1], vertices[i0 * 3 + 2]], d: d0 },
      { p: [vertices[i1 * 3], vertices[i1 * 3 + 1], vertices[i1 * 3 + 2]], d: d1 },
      { p: [vertices[i2 * 3], vertices[i2 * 3 + 1], vertices[i2 * 3 + 2]], d: d2 },
    ];

    // Clip to valid lower bound [-maxDistanceMm, +inf) when maxDistanceMm is finite
    const basePoly = Number.isFinite(minValidD)
      ? clipPolygonByHalfSpace(tri, (v) => minValidD - v.d)
      : tri;
    if (basePoly.length < 3) continue;

    // 1. Exact penetration area: -maxDistanceMm <= d < 0
    if (dMin < 0) {
      const penPoly = clipPolygonByHalfSpace(basePoly, (v) => v.d);
      penetrationAreaMm2 += integrateLinearFieldOnPolygon(penPoly).area;
    }

    // 2. Exact contact area: -maxDistanceMm <= d <= contactThresholdMm
    if (dMin <= contactThresholdMm) {
      const contactPoly = clipPolygonByHalfSpace(basePoly, (v) => v.d - contactThresholdMm);
      const cArea = integrateLinearFieldOnPolygon(contactPoly).area;
      if (cArea > 0) {
        contactAreaMm2 += cArea;
        // Exact bilateral split across x = splitX
        const rightPoly = clipPolygonByHalfSpace(
          contactPoly,
          (v) => (rightIsPositiveX ? splitX - v.p[0] : v.p[0] - splitX),
        );
        const rArea = integrateLinearFieldOnPolygon(rightPoly).area;
        rightContactAreaMm2 += rArea;
        leftContactAreaMm2 += Math.max(0, cArea - rArea);

        // Exact anterior/posterior split across y = splitY (+Y anterior)
        const antPoly = clipPolygonByHalfSpace(contactPoly, (v) => splitY - v.p[1]);
        const aArea = integrateLinearFieldOnPolygon(antPoly).area;
        anteriorContactAreaMm2 += aArea;
        posteriorContactAreaMm2 += Math.max(0, cArea - aArea);
      }
    }

    // 3. Exact near-contact area: -maxDistanceMm <= d <= nearThresholdMm
    const nearPoly = clipPolygonByHalfSpace(basePoly, (v) => v.d - nearThresholdMm);
    nearAreaMm2 += integrateLinearFieldOnPolygon(nearPoly).area;
  }

  if (onProgress) onProgress(1);

  const hasMatches = matchedVertexCount > 0;
  return {
    signedDistances,
    absDistances,
    validMask,
    closestNormals,
    matchedVertexCount,
    matchedFraction: n > 0 ? matchedVertexCount / n : 0,
    unmatchedBoundaryCount,
    unmatchedDistanceCount,
    minSignedMm: hasMatches ? minSigned : null,
    maxSignedMm: hasMatches ? maxSigned : null,
    meanSignedMm: hasMatches ? sumSigned / matchedVertexCount : null,
    meanAbsMm: hasMatches ? sumAbs / matchedVertexCount : null,
    rmsMm: hasMatches ? Math.sqrt(sumSq / matchedVertexCount) : null,
    contactAreaMm2,
    nearAreaMm2,
    penetrationAreaMm2,
    rightContactAreaMm2,
    leftContactAreaMm2,
    anteriorContactAreaMm2,
    posteriorContactAreaMm2,
    bilateralBalancePct: contactAreaMm2 > 1e-6
      ? {
        rightPct: (rightContactAreaMm2 / contactAreaMm2) * 100,
        leftPct: (leftContactAreaMm2 / contactAreaMm2) * 100,
      }
      : { rightPct: 0, leftPct: 0 },
  };
}

/**
 * Fit a least-squares plane to 3D points via PCA.
 * Returns { centroid, normal, uAxis, vAxis, rmsMm }.
 */
export function fitPlaneLeastSquares(points) {
  if (!Array.isArray(points) || points.length < 3) {
    throw new Error('fitPlaneLeastSquares requires at least 3 3D points.');
  }
  const n = points.length;
  let cx = 0; let cy = 0; let cz = 0;
  for (const p of points) {
    cx += p[0]; cy += p[1]; cz += p[2];
  }
  const centroid = [cx / n, cy / n, cz / n];
  let cxx = 0; let cxy = 0; let cxz = 0;
  let cyy = 0; let cyz = 0; let czz = 0;
  for (const p of points) {
    const dx = p[0] - centroid[0];
    const dy = p[1] - centroid[1];
    const dz = p[2] - centroid[2];
    cxx += dx * dx; cxy += dx * dy; cxz += dx * dz;
    cyy += dy * dy; cyz += dy * dz; czz += dz * dz;
  }
  const eigen = jacobiSymmetricEigen([cxx, cxy, cxz, cxy, cyy, cyz, cxz, cyz, czz], 3);
  const uAxis = norm3(eigen[0].vector);
  const vAxis = norm3(eigen[1].vector);
  let normal = norm3(cross3(uAxis, vAxis));
  if (normal[2] < 0) normal = [-normal[0], -normal[1], -normal[2]];

  let sumSq = 0;
  for (const p of points) {
    const d = dot3(sub3(p, centroid), normal);
    sumSq += d * d;
  }
  return {
    centroid,
    normal,
    uAxis,
    vAxis,
    rmsMm: Math.sqrt(sumSq / n),
  };
}

/**
 * Slice a triangle mesh with an infinite plane defined by (origin, normal).
 * Returns array of 3D segment pairs `[{ a, b }]` and their 2D projections in plane coordinates.
 */
export function sliceMeshWithPlane(mesh, planeOrigin, planeNormal) {
  const n = norm3(planeNormal);
  const ref = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const uAxis = norm3(cross3(ref, n));
  const vAxis = norm3(cross3(n, uAxis));

  const { vertices, indices, triangleCount } = mesh;
  const segments = [];

  for (let t = 0; t < triangleCount; t++) {
    const idx = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
    const pts = idx.map((i) => [vertices[i * 3], vertices[i * 3 + 1], vertices[i * 3 + 2]]);
    const ds = pts.map((p) => dot3(sub3(p, planeOrigin), n));

    const hits = [];
    for (let e = 0; e < 3; e++) {
      const a = pts[e];
      const b = pts[(e + 1) % 3];
      const da = ds[e];
      const db = ds[(e + 1) % 3];
      if ((da <= 0 && db > 0) || (da > 0 && db <= 0)) {
        const frac = da / (da - db);
        hits.push([
          a[0] + frac * (b[0] - a[0]),
          a[1] + frac * (b[1] - a[1]),
          a[2] + frac * (b[2] - a[2]),
        ]);
      }
    }
    if (hits.length === 2) {
      const pa = sub3(hits[0], planeOrigin);
      const pb = sub3(hits[1], planeOrigin);
      segments.push({
        a: hits[0],
        b: hits[1],
        a2d: { u: dot3(pa, uAxis), v: dot3(pa, vAxis) },
        b2d: { u: dot3(pb, uAxis), v: dot3(pb, vAxis) },
      });
    }
  }

  return { segments, uAxis, vAxis, normal: n, origin: planeOrigin };
}
