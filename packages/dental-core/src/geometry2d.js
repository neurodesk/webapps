// Pure 2D computational geometry primitives for dental radiographs, cephalograms,
// endodontic canals, bitewing contacts, and calibrated linear/angular measurements.

const EPS = 1e-9;

export function dist2d(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function sub2d(a, b) {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function add2d(a, b) {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function scale2d(v, s) {
  return { x: v.x * s, y: v.y * s };
}

export function dot2d(a, b) {
  return a.x * b.x + a.y * b.y;
}

export function cross2d(a, b) {
  return a.x * b.y - a.y * b.x;
}

export function norm2d(v) {
  return Math.hypot(v.x, v.y);
}

export function unit2d(v) {
  const n = norm2d(v);
  if (n <= EPS) return null;
  return { x: v.x / n, y: v.y / n };
}

export function midpoint2d(a, b) {
  return { x: 0.5 * (a.x + b.x), y: 0.5 * (a.y + b.y) };
}

export function radToDeg(rad) {
  return (rad * 180) / Math.PI;
}

export function degToRad(deg) {
  return (deg * Math.PI) / 180;
}

// Unsigned interior angle at vertex B between rays B->A and B->C, in [0, 180] degrees.
export function angle3PointsDeg(a, b, c) {
  const u = unit2d(sub2d(a, b));
  const v = unit2d(sub2d(c, b));
  if (!u || !v) return null;
  const cos = Math.max(-1, Math.min(1, dot2d(u, v)));
  return radToDeg(Math.acos(cos));
}

// Signed angle from ray B->A to ray B->C in (-180, 180] degrees (screen coords: +y down).
export function signedAngle3PointsDeg(a, b, c) {
  const u = unit2d(sub2d(a, b));
  const v = unit2d(sub2d(c, b));
  if (!u || !v) return null;
  return radToDeg(Math.atan2(cross2d(u, v), dot2d(u, v)));
}

// Acute angle between two undirected lines (a1-a2) and (b1-b2), in [0, 90] degrees.
export function acuteLineAngleDeg(a1, a2, b1, b2) {
  const u = unit2d(sub2d(a2, a1));
  const v = unit2d(sub2d(b2, b1));
  if (!u || !v) return null;
  const cos = Math.min(1, Math.abs(dot2d(u, v)));
  return radToDeg(Math.acos(cos));
}

// Directed angle between vector (a1->a2) and vector (b1->b2), in [0, 180] degrees.
export function vectorAngleDeg(a1, a2, b1, b2) {
  const u = unit2d(sub2d(a2, a1));
  const v = unit2d(sub2d(b2, b1));
  if (!u || !v) return null;
  const cos = Math.max(-1, Math.min(1, dot2d(u, v)));
  return radToDeg(Math.acos(cos));
}

// Project point P onto line A->B. Returns { t, foot, signedDistance, distance }.
// signedDistance uses cross(unit(A->B), P - A): positive to the right in screen coords (+y down).
export function projectPointOnLine(p, a, b) {
  const ab = sub2d(b, a);
  const lenSq = dot2d(ab, ab);
  if (lenSq <= EPS) return null;
  const len = Math.sqrt(lenSq);
  const ap = sub2d(p, a);
  const t = dot2d(ap, ab) / lenSq;
  const foot = { x: a.x + t * ab.x, y: a.y + t * ab.y };
  const signedDistance = cross2d(ab, ap) / len;
  return {
    t,
    alongPx: t * len,
    foot,
    signedDistance,
    distance: Math.abs(signedDistance),
  };
}

// Project point P onto segment A->B (clamped to [0, 1]).
export function projectPointOnSegment(p, a, b) {
  const proj = projectPointOnLine(p, a, b);
  if (!proj) return null;
  const tc = Math.max(0, Math.min(1, proj.t));
  const foot = { x: a.x + tc * (b.x - a.x), y: a.y + tc * (b.y - a.y) };
  return {
    t: tc,
    foot,
    distance: dist2d(p, foot),
  };
}

// Intersection of two infinite lines (a1-a2) and (b1-b2), or null if parallel.
export function lineIntersection(a1, a2, b1, b2) {
  const r = sub2d(a2, a1);
  const s = sub2d(b2, b1);
  const denom = cross2d(r, s);
  if (Math.abs(denom) <= EPS) return null;
  const qp = sub2d(b1, a1);
  const t = cross2d(qp, s) / denom;
  return { x: a1.x + t * r.x, y: a1.y + t * r.y };
}

// Total arc length of a polyline.
export function polylineLength(points) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += dist2d(points[i - 1], points[i]);
  }
  return total;
}

// Uniform-parameter Catmull-Rom spline resampling with fixed samples per segment.
export function sampleCatmullRom(points, samplesPerSegment = 16) {
  if (!Array.isArray(points) || points.length < 2) return points ? [...points] : [];
  if (points.length === 2) {
    const out = [];
    for (let i = 0; i <= samplesPerSegment; i++) {
      const t = i / samplesPerSegment;
      out.push({
        x: points[0].x + t * (points[1].x - points[0].x),
        y: points[0].y + t * (points[1].y - points[0].y),
      });
    }
    return out;
  }

  const out = [];
  const n = points.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(n - 1, i + 2)];
    const steps = i === n - 2 ? samplesPerSegment + 1 : samplesPerSegment;
    for (let s = 0; s < steps; s++) {
      const t = s / samplesPerSegment;
      const t2 = t * t;
      const t3 = t2 * t;
      const x = 0.5 * (
        2 * p1.x +
        (-p0.x + p2.x) * t +
        (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
        (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3
      );
      const y = 0.5 * (
        2 * p1.y +
        (-p0.y + p2.y) * t +
        (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
        (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3
      );
      out.push({ x, y });
    }
  }
  return out;
}

// Algebraic Kåsa least-squares circle fit (centered for numerical stability).
// Returns { cx, cy, radius, rmsError } or null if points are collinear / < 3.
export function fitCircleLeastSquares(points) {
  if (!Array.isArray(points) || points.length < 3) return null;
  let mx = 0;
  let my = 0;
  for (const p of points) {
    mx += p.x;
    my += p.y;
  }
  mx /= points.length;
  my /= points.length;

  let suu = 0;
  let suv = 0;
  let svv = 0;
  let suuu = 0;
  let svvv = 0;
  let suvv = 0;
  let svuu = 0;
  for (const p of points) {
    const u = p.x - mx;
    const v = p.y - my;
    const uu = u * u;
    const vv = v * v;
    suu += uu;
    suv += u * v;
    svv += vv;
    suuu += uu * u;
    svvv += vv * v;
    suvv += u * vv;
    svuu += v * uu;
  }

  const det = suu * svv - suv * suv;
  if (Math.abs(det) <= 1e-8) return null;

  const rhs1 = 0.5 * (suuu + suvv);
  const rhs2 = 0.5 * (svvv + svuu);
  const uc = (rhs1 * svv - rhs2 * suv) / det;
  const vc = (suu * rhs2 - suv * rhs1) / det;
  const cx = mx + uc;
  const cy = my + vc;
  const rSq = uc * uc + vc * vc + (suu + svv) / points.length;
  if (!Number.isFinite(rSq) || rSq <= 0) return null;
  const radius = Math.sqrt(rSq);

  let errSq = 0;
  for (const p of points) {
    const e = Math.hypot(p.x - cx, p.y - cy) - radius;
    errSq += e * e;
  }
  return {
    cx,
    cy,
    radius,
    rmsError: Math.sqrt(errSq / points.length),
  };
}

// Exact circumcircle through 3 non-collinear points (useful for Pruett 3-point tangent circle).
export function circumcircle3Points(a, b, c) {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) <= EPS) return null;
  const a2 = a.x * a.x + a.y * a.y;
  const b2 = b.x * b.x + b.y * b.y;
  const c2 = c.x * c.x + c.y * c.y;
  const cx = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const cy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return {
    cx,
    cy,
    radius: Math.hypot(a.x - cx, a.y - cy),
  };
}

// Shoelace polygon area (positive).
export function polygonArea(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    sum += p.x * q.y - q.x * p.y;
  }
  return 0.5 * Math.abs(sum);
}

// 1D interval overlap between [a0, a1] and [b0, b1] (unordered endpoints accepted).
export function intervalOverlap(a0, a1, b0, b1) {
  const loA = Math.min(a0, a1);
  const hiA = Math.max(a0, a1);
  const loB = Math.min(b0, b1);
  const hiB = Math.max(b0, b1);
  const spanA = hiA - loA;
  const spanB = hiB - loB;
  const start = Math.max(loA, loB);
  const end = Math.min(hiA, hiB);
  const overlap = Math.max(0, end - start);
  const gap = Math.max(0, start - end);
  const minSpan = Math.min(spanA, spanB);
  const meanSpan = 0.5 * (spanA + spanB);
  return {
    spanA,
    spanB,
    overlap,
    gap,
    start: overlap > 0 ? start : null,
    end: overlap > 0 ? end : null,
    normalizedByMin: minSpan > EPS ? overlap / minSpan : 0,
    normalizedByMean: meanSpan > EPS ? overlap / meanSpan : 0,
  };
}

// Bilateral asymmetry index: 100 * (right - left) / (right + left) (Habets et al. 1988).
export function asymmetryIndexPercent(rightVal, leftVal) {
  const denom = rightVal + leftVal;
  if (!Number.isFinite(denom) || Math.abs(denom) <= EPS) return null;
  return (100 * (rightVal - leftVal)) / denom;
}
