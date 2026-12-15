// Screen-space freehand lasso polygon selection over a 3D (or 2D) viewport.
// Clearly operates in projected 2D screen space (distinguished from true 3D volumetric ROIs)
// and supports four explicit modes:
//   1. visible-intersect: visible streamlines with any projected segment intersecting/inside polygon
//   2. all-intersect: all streamlines (ignoring visibility mask) intersecting projection
//   3. endpoints: visible streamlines with either (or both) endpoints inside polygon
//   4. contained: visible streamlines whose projected vertices are ALL inside polygon

import { LASSO_MODE } from "../config.js";
import { clipSegmentToPlanes, isClippedPoint, projectPointToTile } from "./picking.js";

/** Ray-casting 2D point-in-polygon test. Polygon is array of `[x, y]` vertices. */
export function pointInPolygon2D(px, py, polygon) {
  let inside = false;
  const n = polygon.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = polygon[i][0], yi = polygon[i][1];
    const xj = polygon[j][0], yj = polygon[j][1];
    const intersects = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function orientation2D(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment2D(ax, ay, bx, by, cx, cy) {
  return (
    cx >= Math.min(ax, bx) - 1e-9 &&
    cx <= Math.max(ax, bx) + 1e-9 &&
    cy >= Math.min(ay, by) - 1e-9 &&
    cy <= Math.max(ay, by) + 1e-9
  );
}

export function segmentsIntersect2D(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orientation2D(ax, ay, bx, by, cx, cy);
  const o2 = orientation2D(ax, ay, bx, by, dx, dy);
  const o3 = orientation2D(cx, cy, dx, dy, ax, ay);
  const o4 = orientation2D(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return true;
  }
  if (Math.abs(o1) < 1e-9 && onSegment2D(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(o2) < 1e-9 && onSegment2D(ax, ay, bx, by, dx, dy)) return true;
  if (Math.abs(o3) < 1e-9 && onSegment2D(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(o4) < 1e-9 && onSegment2D(cx, cy, dx, dy, bx, by)) return true;
  return false;
}

export function segmentIntersectsPolygon2D(ax, ay, bx, by, polygon, polyBounds) {
  if (
    Math.max(ax, bx) < polyBounds.minX ||
    Math.min(ax, bx) > polyBounds.maxX ||
    Math.max(ay, by) < polyBounds.minY ||
    Math.min(ay, by) > polyBounds.maxY
  ) {
    return false;
  }
  if (pointInPolygon2D(ax, ay, polygon) || pointInPolygon2D(bx, by, polygon)) return true;
  const n = polygon.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    if (segmentsIntersect2D(ax, ay, bx, by, polygon[j][0], polygon[j][1], polygon[i][0], polygon[i][1])) {
      return true;
    }
  }
  return false;
}

/**
 * Select streamlines matching a screen-space lasso polygon (in canvas backing-store pixels).
 */
export function selectStreamlinesInLasso(
  tractogram,
  mvp,
  ltwh,
  polygon,
  {
    mode = LASSO_MODE.VISIBLE_INTERSECT,
    visibilityMask = null,
    worldClipPlanes = null,
    requireBothEndpoints = false,
  } = {},
) {
  if (!polygon || polygon.length < 3) return new Uint32Array(0);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of polygon) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const polyBounds = { minX, minY, maxX, maxY };

  const { vertices, offsets, streamlineCount } = tractogram;
  const respectVisibility = mode !== LASSO_MODE.ALL_INTERSECT;
  const hits = [];

  for (let s = 0; s < streamlineCount; s += 1) {
    if (respectVisibility && visibilityMask && !visibilityMask[s]) continue;
    const start = offsets[s];
    const end = offsets[s + 1];
    if (end - start < 2) continue;

    if (mode === LASSO_MODE.ENDPOINTS) {
      const a = start * 3;
      const b = (end - 1) * 3;
      const p0 =
        respectVisibility && isClippedPoint(vertices[a], vertices[a + 1], vertices[a + 2], worldClipPlanes)
          ? null
          : projectPointToTile(mvp, ltwh, vertices[a], vertices[a + 1], vertices[a + 2]);
      const p1 =
        respectVisibility && isClippedPoint(vertices[b], vertices[b + 1], vertices[b + 2], worldClipPlanes)
          ? null
          : projectPointToTile(mvp, ltwh, vertices[b], vertices[b + 1], vertices[b + 2]);
      const in0 = p0 ? pointInPolygon2D(p0.x, p0.y, polygon) : false;
      const in1 = p1 ? pointInPolygon2D(p1.x, p1.y, polygon) : false;
      if (requireBothEndpoints ? in0 && in1 : in0 || in1) hits.push(s);
      continue;
    }

    if (mode === LASSO_MODE.CONTAINED) {
      let allInside = true;
      let validCount = 0;
      for (let v = start; v < end; v += 1) {
        const base = v * 3;
        if (respectVisibility && isClippedPoint(vertices[base], vertices[base + 1], vertices[base + 2], worldClipPlanes)) {
          allInside = false;
          break;
        }
        const proj = projectPointToTile(mvp, ltwh, vertices[base], vertices[base + 1], vertices[base + 2]);
        if (!proj || !pointInPolygon2D(proj.x, proj.y, polygon)) {
          allInside = false;
          break;
        }
        validCount += 1;
      }
      if (allInside && validCount >= 2) hits.push(s);
      continue;
    }

    // VISIBLE_INTERSECT or ALL_INTERSECT: test projected segments against polygon.
    let matched = false;
    const useClip = respectVisibility && Boolean(worldClipPlanes && worldClipPlanes.length > 0);
    if (useClip) {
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
        if (p0 && p1) {
          if (segmentIntersectsPolygon2D(p0.x, p0.y, p1.x, p1.y, polygon, polyBounds)) {
            matched = true;
            break;
          }
        } else if (p0 && pointInPolygon2D(p0.x, p0.y, polygon)) {
          matched = true;
          break;
        } else if (p1 && pointInPolygon2D(p1.x, p1.y, polygon)) {
          matched = true;
          break;
        }
      }
    } else {
      let prev = null;
      for (let v = start; v < end; v += 1) {
        const base = v * 3;
        const cur = projectPointToTile(mvp, ltwh, vertices[base], vertices[base + 1], vertices[base + 2]);
        if (prev && cur) {
          if (segmentIntersectsPolygon2D(prev.x, prev.y, cur.x, cur.y, polygon, polyBounds)) {
            matched = true;
            break;
          }
        } else if (cur && pointInPolygon2D(cur.x, cur.y, polygon)) {
          matched = true;
          break;
        }
        prev = cur;
      }
    }
    if (matched) hits.push(s);
  }

  return Uint32Array.from(hits);
}
