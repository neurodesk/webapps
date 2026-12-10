// 3D volumetric ROI selection (Sphere, Box, NIfTI binary/label mask) with explicit
// traversal criteria and Boolean AND / OR / NOT combinations.

import { invert4, transformPoint } from "../coordinates/affine.js";
import { segmentIntersectsSphere } from "./brush.js";

export const ROI_CRITERION = Object.freeze({
  ANY: "any",
  EITHER_ENDPOINT: "either-endpoint",
  BOTH_ENDPOINTS: "both-endpoints",
  CONTAINED: "contained",
});

export const ROI_LOGIC = Object.freeze({
  INCLUDE_AND: "and",
  INCLUDE_OR: "or",
  EXCLUDE_NOT: "not",
});

function pointInBox(x, y, z, min, max) {
  return x >= min[0] && x <= max[0] && y >= min[1] && y <= max[1] && z >= min[2] && z <= max[2];
}

// Liang-Barsky / slab 3D segment vs AABB intersection test.
export function segmentIntersectsBox(ax, ay, az, bx, by, bz, min, max) {
  let tMin = 0;
  let tMax = 1;
  const origins = [ax, ay, az];
  const dirs = [bx - ax, by - ay, bz - az];
  for (let axis = 0; axis < 3; axis += 1) {
    const o = origins[axis];
    const d = dirs[axis];
    if (Math.abs(d) < 1e-12) {
      if (o < min[axis] || o > max[axis]) return false;
    } else {
      let t1 = (min[axis] - o) / d;
      let t2 = (max[axis] - o) / d;
      if (t1 > t2) [t1, t2] = [t2, t1];
      if (t1 > tMin) tMin = t1;
      if (t2 < tMax) tMax = t2;
      if (tMin > tMax) return false;
    }
  }
  return true;
}

function pointInSphere(x, y, z, center, radiusSq) {
  const dx = x - center[0];
  const dy = y - center[1];
  const dz = z - center[2];
  return dx * dx + dy * dy + dz * dz <= radiusSq;
}

function pointInMaskVolume(x, y, z, maskRoi) {
  const [vx, vy, vz] = transformPoint(maskRoi.rasToVox, x, y, z);
  const i = Math.round(vx);
  const j = Math.round(vy);
  const k = Math.round(vz);
  const [nx, ny, nz] = maskRoi.dims;
  if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return false;
  const val = maskRoi.data[i + nx * (j + ny * k)];
  if (maskRoi.labelValue !== null && maskRoi.labelValue !== undefined) {
    return Math.round(val) === maskRoi.labelValue;
  }
  return val > 0.5;
}

function segmentIntersectsMaskVolume(ax, ay, az, bx, by, bz, maskRoi) {
  const dist = Math.hypot(bx - ax, by - ay, bz - az);
  const step = Math.max(maskRoi.minVoxelSize * 0.5, 0.25);
  const nSteps = Math.max(1, Math.min(256, Math.ceil(dist / step)));
  for (let s = 0; s <= nSteps; s += 1) {
    const t = s / nSteps;
    if (pointInMaskVolume(ax + t * (bx - ax), ay + t * (by - ay), az + t * (bz - az), maskRoi)) {
      return true;
    }
  }
  return false;
}

function segmentContainedInMaskVolume(ax, ay, az, bx, by, bz, maskRoi) {
  const dist = Math.hypot(bx - ax, by - ay, bz - az);
  const step = Math.max(maskRoi.minVoxelSize * 0.5, 0.25);
  const nSteps = Math.max(1, Math.min(256, Math.ceil(dist / step)));
  for (let s = 0; s <= nSteps; s += 1) {
    const t = s / nSteps;
    if (!pointInMaskVolume(ax + t * (bx - ax), ay + t * (by - ay), az + t * (bz - az), maskRoi)) {
      return false;
    }
  }
  return true;
}

export function prepareMaskRoi({ id, name, data, dims, affine, labelValue = null, logic = ROI_LOGIC.INCLUDE_AND, criterion = ROI_CRITERION.ANY }) {
  const rasToVox = invert4(affine);
  const sx = Math.hypot(affine[0][0], affine[1][0], affine[2][0]) || 1;
  const sy = Math.hypot(affine[0][1], affine[1][1], affine[2][1]) || 1;
  const sz = Math.hypot(affine[0][2], affine[1][2], affine[2][2]) || 1;
  return {
    id,
    name,
    type: "mask",
    data,
    dims,
    affine,
    rasToVox,
    minVoxelSize: Math.min(sx, sy, sz),
    labelValue,
    logic,
    criterion,
    enabled: true,
  };
}

export function testStreamlineAgainstRoi(vertices, start, end, roi) {
  if (end - start < 1) return false;
  const criterion = roi.criterion ?? ROI_CRITERION.ANY;

  let testPoint;
  let testSegment;
  if (roi.type === "sphere") {
    const rSq = roi.radiusMm * roi.radiusMm;
    testPoint = (x, y, z) => pointInSphere(x, y, z, roi.center, rSq);
    testSegment = (ax, ay, az, bx, by, bz) =>
      segmentIntersectsSphere(ax, ay, az, bx, by, bz, roi.center[0], roi.center[1], roi.center[2], rSq);
  } else if (roi.type === "box") {
    const min = [
      roi.center[0] - roi.halfExtents[0],
      roi.center[1] - roi.halfExtents[1],
      roi.center[2] - roi.halfExtents[2],
    ];
    const max = [
      roi.center[0] + roi.halfExtents[0],
      roi.center[1] + roi.halfExtents[1],
      roi.center[2] + roi.halfExtents[2],
    ];
    testPoint = (x, y, z) => pointInBox(x, y, z, min, max);
    testSegment = (ax, ay, az, bx, by, bz) => segmentIntersectsBox(ax, ay, az, bx, by, bz, min, max);
  } else if (roi.type === "mask") {
    testPoint = (x, y, z) => pointInMaskVolume(x, y, z, roi);
    testSegment = (ax, ay, az, bx, by, bz) => segmentIntersectsMaskVolume(ax, ay, az, bx, by, bz, roi);
  } else {
    throw new Error(`Unsupported ROI type: ${roi.type}`);
  }

  const a0 = start * 3;
  const a1 = (end - 1) * 3;
  if (criterion === ROI_CRITERION.EITHER_ENDPOINT) {
    return (
      testPoint(vertices[a0], vertices[a0 + 1], vertices[a0 + 2]) ||
      testPoint(vertices[a1], vertices[a1 + 1], vertices[a1 + 2])
    );
  }
  if (criterion === ROI_CRITERION.BOTH_ENDPOINTS) {
    return (
      testPoint(vertices[a0], vertices[a0 + 1], vertices[a0 + 2]) &&
      testPoint(vertices[a1], vertices[a1 + 1], vertices[a1 + 2])
    );
  }
  if (criterion === ROI_CRITERION.CONTAINED) {
    if (roi.type === "mask") {
      if (end - start === 1) return testPoint(vertices[a0], vertices[a0 + 1], vertices[a0 + 2]);
      for (let v = start; v < end - 1; v += 1) {
        const a = v * 3;
        const b = a + 3;
        if (!segmentContainedInMaskVolume(vertices[a], vertices[a + 1], vertices[a + 2], vertices[b], vertices[b + 1], vertices[b + 2], roi)) {
          return false;
        }
      }
      return true;
    }
    for (let v = start; v < end; v += 1) {
      const b = v * 3;
      if (!testPoint(vertices[b], vertices[b + 1], vertices[b + 2])) return false;
    }
    return true;
  }

  // Default: ANY segment intersection.
  if (end - start === 1) return testPoint(vertices[a0], vertices[a0 + 1], vertices[a0 + 2]);
  for (let v = start; v < end - 1; v += 1) {
    const a = v * 3;
    const b = a + 3;
    if (testSegment(vertices[a], vertices[a + 1], vertices[a + 2], vertices[b], vertices[b + 1], vertices[b + 2])) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate a list of active ROIs with Boolean AND, OR, NOT logic.
 * - Must satisfy ALL `and` ROIs (if any exist).
 * - Must satisfy AT LEAST ONE `or` ROI (if any exist).
 * - Must satisfy NONE of the `not` ROIs.
 */
export function evaluateRoiRules(tractogram, rois, { visibilityMask = null } = {}) {
  const active = rois.filter((r) => r.enabled !== false);
  if (!active.length) return new Uint32Array(0);
  const andRois = active.filter((r) => r.logic === ROI_LOGIC.INCLUDE_AND);
  const orRois = active.filter((r) => r.logic === ROI_LOGIC.INCLUDE_OR);
  const notRois = active.filter((r) => r.logic === ROI_LOGIC.EXCLUDE_NOT);

  const { vertices, offsets, streamlineCount } = tractogram;
  const matches = [];

  for (let s = 0; s < streamlineCount; s += 1) {
    if (visibilityMask && !visibilityMask[s]) continue;
    const start = offsets[s];
    const end = offsets[s + 1];

    let ok = true;
    for (let i = 0; i < andRois.length; i += 1) {
      if (!testStreamlineAgainstRoi(vertices, start, end, andRois[i])) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    if (orRois.length > 0) {
      let anyOr = false;
      for (let i = 0; i < orRois.length; i += 1) {
        if (testStreamlineAgainstRoi(vertices, start, end, orRois[i])) {
          anyOr = true;
          break;
        }
      }
      if (!anyOr) continue;
    }

    let excluded = false;
    for (let i = 0; i < notRois.length; i += 1) {
      if (testStreamlineAgainstRoi(vertices, start, end, notRois[i])) {
        excluded = true;
        break;
      }
    }
    if (!excluded) matches.push(s);
  }
  return Uint32Array.from(matches);
}
