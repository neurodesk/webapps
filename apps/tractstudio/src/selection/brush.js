// 3D spherical brush selection with exact line-segment-to-sphere intersection.
// Never tests stored vertices only: a streamline is selected if ANY segment [p0, p1]
// passes within `radiusMm` of `centerMM`, including submillimetre radii for ex-vivo tissue.

import { clipSegmentToPlanes, isClippedPoint } from "./picking.js";

/**
 * Exact squared Euclidean distance from point `c = (cx, cy, cz)` to line segment
 * `a = (ax, ay, az) -> b = (bx, by, bz)`.
 */
export function pointToSegmentDistanceSq3D(cx, cy, cz, ax, ay, az, bx, by, bz) {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const lenSq = dx * dx + dy * dy + dz * dz;
  let t = 0;
  if (lenSq > 1e-18) {
    t = ((cx - ax) * dx + (cy - ay) * dy + (cz - az) * dz) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const px = ax + t * dx - cx;
  const py = ay + t * dy - cy;
  const pz = az + t * dz - cz;
  return px * px + py * py + pz * pz;
}

export function segmentIntersectsSphere(ax, ay, az, bx, by, bz, cx, cy, cz, radiusSq) {
  return pointToSegmentDistanceSq3D(cx, cy, cz, ax, ay, az, bx, by, bz) <= radiusSq;
}

export function streamlineIntersectsSphere(vertices, start, end, cx, cy, cz, radiusSq, worldClipPlanes = null) {
  if (end - start === 1) {
    const a = start * 3;
    if (isClippedPoint(vertices[a], vertices[a + 1], vertices[a + 2], worldClipPlanes)) return false;
    const dx = vertices[a] - cx;
    const dy = vertices[a + 1] - cy;
    const dz = vertices[a + 2] - cz;
    return dx * dx + dy * dy + dz * dz <= radiusSq;
  }
  const hasClip = Boolean(worldClipPlanes && worldClipPlanes.length > 0);
  for (let v = start; v < end - 1; v += 1) {
    const a = v * 3;
    const b = a + 3;
    if (hasClip) {
      const seg = clipSegmentToPlanes(
        vertices[a], vertices[a + 1], vertices[a + 2],
        vertices[b], vertices[b + 1], vertices[b + 2],
        worldClipPlanes,
      );
      if (!seg) continue;
      if (segmentIntersectsSphere(seg.ax, seg.ay, seg.az, seg.bx, seg.by, seg.bz, cx, cy, cz, radiusSq)) {
        return true;
      }
    } else if (
      segmentIntersectsSphere(
        vertices[a], vertices[a + 1], vertices[a + 2],
        vertices[b], vertices[b + 1], vertices[b + 2],
        cx, cy, cz,
        radiusSq,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Find all streamline indices intersecting a 3D sphere `(centerMM, radiusMm)`.
 * Uses `spatialIndex` when provided for fast O(local segments) queries, falling back
 * to per-streamline AABB pruning + exact segment-sphere testing.
 */
export function selectStreamlinesInSphere(
  tractogram,
  centerMM,
  radiusMm,
  { spatialIndex = null, visibilityMask = null, worldClipPlanes = null } = {},
) {
  const [cx, cy, cz] = centerMM;
  const r = Math.max(0, Number(radiusMm));
  const rSq = r * r;
  const { vertices, offsets, streamlineBounds, streamlineCount } = tractogram;
  const hits = [];

  if (spatialIndex) {
    const candidates = spatialIndex.queryBox(cx - r, cy - r, cz - r, cx + r, cy + r, cz + r);
    for (const s of candidates) {
      if (visibilityMask && !visibilityMask[s]) continue;
      if (streamlineIntersectsSphere(vertices, offsets[s], offsets[s + 1], cx, cy, cz, rSq, worldClipPlanes)) {
        hits.push(s);
      }
    }
    hits.sort((a, b) => a - b);
    return Uint32Array.from(hits);
  }

  for (let s = 0; s < streamlineCount; s += 1) {
    if (visibilityMask && !visibilityMask[s]) continue;
    const b = s * 6;
    if (
      cx + r < streamlineBounds[b] || cx - r > streamlineBounds[b + 3] ||
      cy + r < streamlineBounds[b + 1] || cy - r > streamlineBounds[b + 4] ||
      cz + r < streamlineBounds[b + 2] || cz - r > streamlineBounds[b + 5]
    ) {
      continue;
    }
    if (streamlineIntersectsSphere(vertices, offsets[s], offsets[s + 1], cx, cy, cz, rSq, worldClipPlanes)) {
      hits.push(s);
    }
  }
  return Uint32Array.from(hits);
}
