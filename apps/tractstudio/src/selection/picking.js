// Depth-aware 3D screen-space streamline picking and ray unprojection using
// NiiVue's cached column-major 4x4 MVP matrix and tile viewport rect.

import { invert4 } from "../coordinates/affine.js";

/**
 * Project a 3D RAS-mm point through a column-major 4x4 MVP matrix into canvas
 * backing-store pixels `(x, y)` plus normalized depth `ndcZ` (smaller = closer to camera).
 * Returns null if behind the camera (`clipW <= 1e-6`).
 */
export function projectPointToTile(mvp, ltwh, x, y, z) {
  const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
  const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
  const cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
  const cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
  if (cw <= 1e-6) return null;
  const invW = 1 / cw;
  const ndcX = cx * invW;
  const ndcY = cy * invW;
  const ndcZ = cz * invW;
  return {
    x: ltwh[0] + (ndcX + 1) * 0.5 * ltwh[2],
    y: ltwh[1] + (1 - ndcY) * 0.5 * ltwh[3],
    ndcX,
    ndcY,
    ndcZ,
  };
}

function colMajorToRowMajor4(m) {
  return [
    [m[0], m[4], m[8], m[12]],
    [m[1], m[5], m[9], m[13]],
    [m[2], m[6], m[10], m[14]],
    [m[3], m[7], m[11], m[15]],
  ];
}

function transformClipInv(invRowMajor, nx, ny, nz) {
  const x = invRowMajor[0][0] * nx + invRowMajor[0][1] * ny + invRowMajor[0][2] * nz + invRowMajor[0][3];
  const y = invRowMajor[1][0] * nx + invRowMajor[1][1] * ny + invRowMajor[1][2] * nz + invRowMajor[1][3];
  const z = invRowMajor[2][0] * nx + invRowMajor[2][1] * ny + invRowMajor[2][2] * nz + invRowMajor[2][3];
  const w = invRowMajor[3][0] * nx + invRowMajor[3][1] * ny + invRowMajor[3][2] * nz + invRowMajor[3][3];
  if (Math.abs(w) < 1e-9) return null;
  return [x / w, y / w, z / w];
}

/**
 * Unproject a canvas backing-store pixel `(canvasX, canvasY)` on a 3D render tile
 * to a world-mm ray `{ origin, dir }` (normalized direction pointing into the scene).
 */
export function unprojectRenderRay(mvp, ltwh, canvasX, canvasY) {
  const ndcX = ((canvasX - ltwh[0]) / ltwh[2]) * 2 - 1;
  const ndcY = 1 - ((canvasY - ltwh[1]) / ltwh[3]) * 2;
  const inv = invert4(colMajorToRowMajor4(mvp));
  const nearPt = transformClipInv(inv, ndcX, ndcY, -1);
  const farPt = transformClipInv(inv, ndcX, ndcY, 1);
  if (!nearPt || !farPt) return null;
  const dx = farPt[0] - nearPt[0];
  const dy = farPt[1] - nearPt[1];
  const dz = farPt[2] - nearPt[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-9) return null;
  return {
    origin: nearPt,
    dir: [dx / len, dy / len, dz / len],
    nearPt,
    farPt,
  };
}

/**
 * Intersect a 3D view ray with the camera-facing plane passing through `anchorMM`,
 * shifted along the view direction by `depthOffsetMm`.
 */
export function rayAtDepthPlane(mvp, ltwh, canvasX, canvasY, anchorMM, depthOffsetMm = 0) {
  const ray = unprojectRenderRay(mvp, ltwh, canvasX, canvasY);
  if (!ray) return null;
  // Camera view axis from tile center ray.
  const centerRay = unprojectRenderRay(mvp, ltwh, ltwh[0] + ltwh[2] * 0.5, ltwh[1] + ltwh[3] * 0.5);
  const normal = centerRay ? centerRay.dir : ray.dir;
  const planePt = [
    anchorMM[0] + normal[0] * depthOffsetMm,
    anchorMM[1] + normal[1] * depthOffsetMm,
    anchorMM[2] + normal[2] * depthOffsetMm,
  ];
  const denom = ray.dir[0] * normal[0] + ray.dir[1] * normal[1] + ray.dir[2] * normal[2];
  if (Math.abs(denom) < 1e-6) return planePt;
  const t =
    ((planePt[0] - ray.origin[0]) * normal[0] +
      (planePt[1] - ray.origin[1]) * normal[1] +
      (planePt[2] - ray.origin[2]) * normal[2]) /
    denom;
  return [
    ray.origin[0] + ray.dir[0] * t,
    ray.origin[1] + ray.dir[1] * t,
    ray.origin[2] + ray.dir[2] * t,
  ];
}

/**
 * Compute squared distance from 2D point (px, py) to 2D segment [(ax, ay), (bx, by)]
 * and the interpolation parameter t in [0, 1].
 */
export function pointToSegment2D(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = 0;
  if (lenSq > 1e-12) {
    t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  }
  const qx = ax + t * dx;
  const qy = ay + t * dy;
  const ex = px - qx;
  const ey = py - qy;
  return { distSq: ex * ex + ey * ey, t };
}

/**
 * Check whether a 3D point passes active NiiVue clip planes (optional array of [nx, ny, nz, d]).
 * NiiVue clips points where dot(n, frac) + d > 0; here we accept optional world-mm clip planes
 * of the form `{ normal: [nx, ny, nz], point: [px, py, pz] }` where side > 0 is clipped.
 */
export function isClippedPoint(x, y, z, worldClipPlanes = null) {
  if (!worldClipPlanes || worldClipPlanes.length === 0) return false;
  for (let i = 0; i < worldClipPlanes.length; i += 1) {
    const p = worldClipPlanes[i];
    const dot = (x - p.point[0]) * p.normal[0] + (y - p.point[1]) * p.normal[1] + (z - p.point[2]) * p.normal[2];
    if (dot > 0) return true;
  }
  return false;
}

/**
 * Parametrically clip 3D segment `[a, b]` against world clip planes (`dot(x - p.point, p.normal) <= 0` kept).
 * Returns `{ ax, ay, az, bx, by, bz, t0, t1 }` for the visible sub-segment, or `null` if fully clipped.
 */
export function clipSegmentToPlanes(ax, ay, az, bx, by, bz, worldClipPlanes = null) {
  if (!worldClipPlanes || worldClipPlanes.length === 0) {
    return { ax, ay, az, bx, by, bz, t0: 0, t1: 1 };
  }
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  for (let i = 0; i < worldClipPlanes.length; i += 1) {
    const { normal, point } = worldClipPlanes[i];
    const d0 = (ax - point[0]) * normal[0] + (ay - point[1]) * normal[1] + (az - point[2]) * normal[2];
    const dd = dx * normal[0] + dy * normal[1] + dz * normal[2];
    if (Math.abs(dd) < 1e-12) {
      if (d0 > 0) return null;
    } else {
      const t = -d0 / dd;
      if (dd > 0) {
        if (t < t1) t1 = t;
      } else if (t > t0) {
        t0 = t;
      }
      if (t0 > t1) return null;
    }
  }
  return {
    ax: ax + t0 * dx,
    ay: ay + t0 * dy,
    az: az + t0 * dz,
    bx: ax + t1 * dx,
    by: ay + t1 * dy,
    bz: az + t1 * dz,
    t0,
    t1,
  };
}

/**
 * Depth-aware picking of the front-most visible streamline within `tolerancePx`
 * (canvas backing-store pixels) of `(canvasX, canvasY)`.
 *
 * Returns `{ streamlineId, hitMM, screenDistPx, depthNdc }` or `null`.
 */
export function pickStreamlineAtCanvasPoint(
  tractogram,
  mvp,
  ltwh,
  canvasX,
  canvasY,
  { visibilityMask = null, tolerancePx = 10, worldClipPlanes = null } = {},
) {
  const { vertices, offsets, streamlineCount } = tractogram;
  const tolSq = tolerancePx * tolerancePx;
  let bestId = -1;
  let bestDepth = Infinity;
  let bestDistSq = Infinity;
  let bestHitMM = null;

  const hasClipPlanes = Boolean(worldClipPlanes && worldClipPlanes.length > 0);
  for (let s = 0; s < streamlineCount; s += 1) {
    if (visibilityMask && !visibilityMask[s]) continue;
    const start = offsets[s];
    const end = offsets[s + 1];
    if (end - start < 2) continue;

    if (hasClipPlanes) {
      for (let v = start; v < end - 1; v += 1) {
        const a = v * 3;
        const b = a + 3;
        const seg = clipSegmentToPlanes(
          vertices[a], vertices[a + 1], vertices[a + 2],
          vertices[b], vertices[b + 1], vertices[b + 2],
          worldClipPlanes,
        );
        if (!seg) continue;
        const p0 = projectPointToTile(mvp, ltwh, seg.ax, seg.ay, seg.az);
        const p1 = projectPointToTile(mvp, ltwh, seg.bx, seg.by, seg.bz);
        if (!p0 || !p1) continue;
        const minX = Math.min(p0.x, p1.x) - tolerancePx;
        const maxX = Math.max(p0.x, p1.x) + tolerancePx;
        const minY = Math.min(p0.y, p1.y) - tolerancePx;
        const maxY = Math.max(p0.y, p1.y) + tolerancePx;
        if (canvasX < minX || canvasX > maxX || canvasY < minY || canvasY > maxY) continue;
        const { distSq, t } = pointToSegment2D(canvasX, canvasY, p0.x, p0.y, p1.x, p1.y);
        if (distSq <= tolSq) {
          const depth = p0.ndcZ + t * (p1.ndcZ - p0.ndcZ);
          const closerDepth = depth < bestDepth - 1e-4;
          const tiedDepthCloser2D = Math.abs(depth - bestDepth) <= 1e-4 && distSq < bestDistSq;
          if (bestId === -1 || closerDepth || tiedDepthCloser2D) {
            bestId = s;
            bestDepth = depth;
            bestDistSq = distSq;
            bestHitMM = [
              seg.ax + t * (seg.bx - seg.ax),
              seg.ay + t * (seg.by - seg.ay),
              seg.az + t * (seg.bz - seg.az),
            ];
          }
        }
      }
      continue;
    }

    let prev = null;
    for (let v = start; v < end; v += 1) {
      const base = v * 3;
      const vx = vertices[base];
      const vy = vertices[base + 1];
      const vz = vertices[base + 2];
      const cur = projectPointToTile(mvp, ltwh, vx, vy, vz);
      if (prev && cur) {
        // Quick 2D segment AABB reject.
        const minX = Math.min(prev.x, cur.x) - tolerancePx;
        const maxX = Math.max(prev.x, cur.x) + tolerancePx;
        const minY = Math.min(prev.y, cur.y) - tolerancePx;
        const maxY = Math.max(prev.y, cur.y) + tolerancePx;
        if (canvasX >= minX && canvasX <= maxX && canvasY >= minY && canvasY <= maxY) {
          const { distSq, t } = pointToSegment2D(canvasX, canvasY, prev.x, prev.y, cur.x, cur.y);
          if (distSq <= tolSq) {
            const depth = prev.ndcZ + t * (cur.ndcZ - prev.ndcZ);
            // Depth-aware preference: front-most hit wins; within narrow depth band, closest in 2D wins.
            const closerDepth = depth < bestDepth - 1e-4;
            const tiedDepthCloser2D = Math.abs(depth - bestDepth) <= 1e-4 && distSq < bestDistSq;
            if (bestId === -1 || closerDepth || tiedDepthCloser2D) {
              bestId = s;
              bestDepth = depth;
              bestDistSq = distSq;
              const pBase = (v - 1) * 3;
              bestHitMM = [
                vertices[pBase] + t * (vx - vertices[pBase]),
                vertices[pBase + 1] + t * (vy - vertices[pBase + 1]),
                vertices[pBase + 2] + t * (vz - vertices[pBase + 2]),
              ];
            }
          }
        }
      }
      prev = cur;
    }
  }

  if (bestId === -1) return null;
  return {
    streamlineId: bestId,
    hitMM: bestHitMM,
    screenDistPx: Math.sqrt(bestDistSq),
    depthNdc: bestDepth,
  };
}
