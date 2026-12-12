// 3D dental mesh geometry algorithms:
// - Exact point-to-triangle closest point (Ericson Voronoi regions)
// - AABB BVH acceleration for exact closest-point queries & Möller–Trumbore raycasting
// - Exact 3D proper rigid registration via Horn (1987) unit-quaternion closed form (det(R) = +1)
// - Trimmed 3D ICP with optional reference ROI indices (palatal rugae / stable surface)
// - Signed surface-to-surface distance fields, contact area, and bilateral balance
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

/**
 * Jacobi eigensolver for a real symmetric n×n matrix (stored flat row-major).
 * Returns sorted eigenvalues/eigenvectors in descending eigenvalue order.
 */
export function jacobiSymmetricEigen(matrix, n) {
  const a = Float64Array.from(matrix);
  const v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;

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
    if (maxOff < 1e-14) break;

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
 * Returns { point: [x,y,z], distSq, bary: [u,v,w] }.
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
    return { point: [a[0], a[1], a[2]], distSq: dx * dx + dy * dy + dz * dz, bary: [1, 0, 0] };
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
    return { point: [b[0], b[1], b[2]], distSq: dx * dx + dy * dy + dz * dz, bary: [0, 1, 0] };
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
    return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [1 - v, v, 0] };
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
    return { point: [c[0], c[1], c[2]], distSq: dx * dx + dy * dy + dz * dz, bary: [0, 0, 1] };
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
    return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [1 - w, 0, w] };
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
    return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [0, 1 - w, w] };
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
  return { point: [qx, qy, qz], distSq: dx * dx + dy * dy + dz * dz, bary: [1 - v - w, v, w] };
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
  return { mesh, nodes, triOrder };
}

function pointBoxDistSq(p, node) {
  const dx = p[0] < node.minX ? node.minX - p[0] : (p[0] > node.maxX ? p[0] - node.maxX : 0);
  const dy = p[1] < node.minY ? node.minY - p[1] : (p[1] > node.maxY ? p[1] - node.maxY : 0);
  const dz = p[2] < node.minZ ? node.minZ - p[2] : (p[2] > node.maxZ ? p[2] - node.maxZ : 0);
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Exact closest point on `bvh.mesh` to 3D query point `p`.
 * Returns { point, normal, distance, signedDistance, triangleIndex }.
 */
export function queryClosestPoint(bvh, p) {
  const { mesh, nodes, triOrder } = bvh;
  const { vertices, indices, vertexNormals, faceNormals } = mesh;
  let bestDistSq = Infinity;
  let bestPoint = [0, 0, 0];
  let bestBary = [1, 0, 0];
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
          bestBary = res.bary;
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

  // Smooth interpolated normal at closest point (fallback to face normal) for sign determination
  const i0 = indices[bestTri * 3] * 3;
  const i1 = indices[bestTri * 3 + 1] * 3;
  const i2 = indices[bestTri * 3 + 2] * 3;
  let nx =
    bestBary[0] * vertexNormals[i0] +
    bestBary[1] * vertexNormals[i1] +
    bestBary[2] * vertexNormals[i2];
  let ny =
    bestBary[0] * vertexNormals[i0 + 1] +
    bestBary[1] * vertexNormals[i1 + 1] +
    bestBary[2] * vertexNormals[i2 + 1];
  let nz =
    bestBary[0] * vertexNormals[i0 + 2] +
    bestBary[1] * vertexNormals[i1 + 2] +
    bestBary[2] * vertexNormals[i2 + 2];
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen > EPS) {
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;
  } else {
    nx = faceNormals[bestTri * 3];
    ny = faceNormals[bestTri * 3 + 1];
    nz = faceNormals[bestTri * 3 + 2];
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
 * Returns nearest hit { point, normal, distance, triangleIndex } or null.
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
        }
      }
    } else {
      stack.push(node.right, node.left);
    }
  }

  if (bestTri < 0) return null;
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

  let sx = 0;
  let sy = 0;
  let sz = 0;
  let tx = 0;
  let ty = 0;
  let tz = 0;
  for (let i = 0; i < n; i++) {
    const p = sourcePts[i];
    const q = targetPts[i];
    if (
      !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2]) ||
      !Number.isFinite(q[0]) || !Number.isFinite(q[1]) || !Number.isFinite(q[2])
    ) {
      throw new RangeError('fitRigid3dKabsch points must have finite 3D coordinates.');
    }
    sx += p[0];
    sy += p[1];
    sz += p[2];
    tx += q[0];
    ty += q[1];
    tz += q[2];
  }
  const meanS = [sx / n, sy / n, sz / n];
  const meanT = [tx / n, ty / n, tz / n];

  // Cross-covariance M = sum (p_i - meanS) * (q_i - meanT)^T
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

  // Horn's 4x4 symmetric matrix N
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

  // Unit quaternion -> exact proper 3x3 rotation matrix (det === +1)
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

  const det =
    R[0] * (R[4] * R[8] - R[5] * R[7]) -
    R[1] * (R[3] * R[8] - R[5] * R[6]) +
    R[2] * (R[3] * R[7] - R[4] * R[6]);

  return {
    R,
    t,
    det,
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

/**
 * Extract intrinsic Z-Y-X Euler angles (yaw, pitch, roll in degrees) from a proper rotation matrix.
 */
export function rotationMatrixToEulerDeg(R) {
  const sy = Math.max(-1, Math.min(1, -R[6]));
  const pitchRad = Math.asin(sy);
  const cosP = Math.cos(pitchRad);
  let rollRad = 0;
  let yawRad = 0;
  if (Math.abs(cosP) > 1e-6) {
    rollRad = Math.atan2(R[7], R[8]);
    yawRad = Math.atan2(R[3], R[0]);
  } else {
    rollRad = Math.atan2(-R[5], R[4]);
    yawRad = 0;
  }
  const toDeg = 180 / Math.PI;
  return {
    yawDeg: yawRad * toDeg,
    pitchDeg: pitchRad * toDeg,
    rollDeg: rollRad * toDeg,
  };
}

/**
 * Trimmed 3D Iterative Closest Point (ICP) rigid registration mapping `sourceMesh` -> `targetMesh`.
 * Supports optional `sourceRoiIndices` (e.g. stable palatal rugae / reference surface) and
 * `trimFraction` in (0.2, 1.0] to reject localized wear or tooth-movement outliers.
 */
export function runTrimmedIcp3d(sourceMesh, targetMesh, options = {}) {
  const {
    sourceRoiIndices = null,
    trimFraction = 0.85,
    maxIterations = 35,
    convergenceTolMm = 1e-4,
    maxSamplePoints = 1500,
    initialR = [1, 0, 0, 0, 1, 0, 0, 0, 1],
    initialT = [0, 0, 0],
    targetBvh = null,
  } = options;

  const bvh = targetBvh || buildMeshBvh(targetMesh);
  const candidateIdx = sourceRoiIndices && sourceRoiIndices.length >= 3
    ? Array.from(sourceRoiIndices)
    : Array.from({ length: sourceMesh.vertexCount }, (_, i) => i);

  // Deterministic stride subsampling when mesh exceeds maxSamplePoints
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
  let prevRms = Infinity;
  let lastRms = Infinity;
  let lastFullRms = Infinity;
  let converged = false;
  let iterations = 0;

  for (let iter = 0; iter < maxIterations; iter++) {
    iterations = iter + 1;
    const pairs = [];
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
      pairs.push({ cur, dst: hit.point, dist: hit.distance });
    }
    lastFullRms = Math.sqrt(fullSumSq / samplePts.length);

    pairs.sort((a, b) => a.dist - b.dist);
    const keepCount = Math.max(3, Math.floor(pairs.length * clampedTrim));
    const keptSrc = new Array(keepCount);
    const keptDst = new Array(keepCount);
    let keptSumSq = 0;
    for (let i = 0; i < keepCount; i++) {
      keptSrc[i] = pairs[i].cur;
      keptDst[i] = pairs[i].dst;
      keptSumSq += pairs[i].dist * pairs[i].dist;
    }
    lastRms = Math.sqrt(keptSumSq / keepCount);

    const delta = fitRigid3dKabsch(keptSrc, keptDst);
    R = mulMat3(delta.R, R);
    const rt = mulMat3Vec(delta.R, t);
    t = [rt[0] + delta.t[0], rt[1] + delta.t[1], rt[2] + delta.t[2]];

    if (Math.abs(prevRms - lastRms) < convergenceTolMm && delta.rmsMm < lastRms + 1e-6) {
      if (iter >= 2) {
        converged = true;
        break;
      }
    }
    prevRms = lastRms;
  }

  const det =
    R[0] * (R[4] * R[8] - R[5] * R[7]) -
    R[1] * (R[3] * R[8] - R[5] * R[6]) +
    R[2] * (R[3] * R[7] - R[4] * R[6]);

  const applyPoint = (p) => [
    R[0] * p[0] + R[1] * p[1] + R[2] * p[2] + t[0],
    R[3] * p[0] + R[4] * p[1] + R[5] * p[2] + t[1],
    R[6] * p[0] + R[7] * p[1] + R[8] * p[2] + t[2],
  ];

  return {
    R,
    t,
    det,
    eulerDeg: rotationMatrixToEulerDeg(R),
    trimmedRmsMm: lastRms,
    fullRmsMm: lastFullRms,
    iterations,
    converged,
    sampleCount: samplePts.length,
    applyPoint,
    applyMesh: (m) => transformMeshRigid(m, R, t),
  };
}

/**
 * Compute per-vertex signed distance from `sourceMesh` to `targetMesh` along with
 * exact triangle-level contact area, penetration area, and bilateral left/right balance.
 */
export function computeMeshSignedDistances(sourceMesh, targetMesh, options = {}) {
  const {
    contactThresholdMm = 0.25,
    nearThresholdMm = 0.5,
    midlineX = null,
    targetBvh = null,
  } = options;
  const bvh = targetBvh || buildMeshBvh(targetMesh);
  const n = sourceMesh.vertexCount;
  const signedDistances = new Float32Array(n);
  const absDistances = new Float32Array(n);

  let minSigned = Infinity;
  let maxSigned = -Infinity;
  let sumSigned = 0;
  let sumAbs = 0;
  let sumSq = 0;

  for (let i = 0; i < n; i++) {
    const p = [
      sourceMesh.vertices[i * 3],
      sourceMesh.vertices[i * 3 + 1],
      sourceMesh.vertices[i * 3 + 2],
    ];
    const hit = queryClosestPoint(bvh, p);
    signedDistances[i] = hit.signedDistance;
    absDistances[i] = hit.distance;
    if (hit.signedDistance < minSigned) minSigned = hit.signedDistance;
    if (hit.signedDistance > maxSigned) maxSigned = hit.signedDistance;
    sumSigned += hit.signedDistance;
    sumAbs += hit.distance;
    sumSq += hit.signedDistance * hit.signedDistance;
  }

  const splitX = Number.isFinite(midlineX) ? midlineX : sourceMesh.bounds.center[0];
  let contactAreaMm2 = 0;
  let nearAreaMm2 = 0;
  let penetrationAreaMm2 = 0;
  let rightContactAreaMm2 = 0;
  let leftContactAreaMm2 = 0;

  const { vertices, indices, triangleCount } = sourceMesh;
  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const dMean = (signedDistances[i0] + signedDistances[i1] + signedDistances[i2]) / 3;

    const a = [vertices[i0 * 3], vertices[i0 * 3 + 1], vertices[i0 * 3 + 2]];
    const b = [vertices[i1 * 3], vertices[i1 * 3 + 1], vertices[i1 * 3 + 2]];
    const c = [vertices[i2 * 3], vertices[i2 * 3 + 1], vertices[i2 * 3 + 2]];
    const cr = cross3(sub3(b, a), sub3(c, a));
    const area = 0.5 * Math.hypot(cr[0], cr[1], cr[2]);

    if (dMean < 0) penetrationAreaMm2 += area;
    if (dMean <= contactThresholdMm) {
      contactAreaMm2 += area;
      const cx = (a[0] + b[0] + c[0]) / 3;
      if (cx >= splitX) rightContactAreaMm2 += area;
      else leftContactAreaMm2 += area;
    }
    if (dMean <= nearThresholdMm) nearAreaMm2 += area;
  }

  return {
    signedDistances,
    absDistances,
    minSignedMm: minSigned,
    maxSignedMm: maxSigned,
    meanSignedMm: sumSigned / n,
    meanAbsMm: sumAbs / n,
    rmsMm: Math.sqrt(sumSq / n),
    contactAreaMm2,
    nearAreaMm2,
    penetrationAreaMm2,
    rightContactAreaMm2,
    leftContactAreaMm2,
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
