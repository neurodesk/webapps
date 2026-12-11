// Declarative radiographic & cephalometric measurement engine.
// Evaluates named measures (angles, distances, perpendiculars, ratios, asymmetry)
// against landmark maps and optional cited reference norms.

import { isCalibrated, pxToMm } from './calibration.js';
import {
  acuteLineAngleDeg,
  angle3PointsDeg,
  asymmetryIndexPercent,
  dist2d,
  projectPointOnLine,
  vectorAngleDeg,
} from './geometry2d.js';

function getPoint(landmarks, id) {
  const p = landmarks?.[id];
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
  return p;
}

export function evaluateMeasure(spec, landmarks, calibration) {
  const base = {
    id: spec.id,
    label: spec.label,
    group: spec.group || 'General',
    unit: spec.unit || '',
    norm: spec.norm ?? null,
    sd: spec.sd ?? null,
    citation: spec.citation || null,
    value: null,
    valuePx: null,
    zScore: null,
    status: 'missing-landmarks',
  };

  let raw = null;
  let rawPx = null;
  let unit = spec.unit || '';

  if (spec.kind === 'angle3') {
    const [a, b, c] = spec.points.map((id) => getPoint(landmarks, id));
    if (!a || !b || !c) return base;
    raw = angle3PointsDeg(a, b, c);
    unit = 'deg';
  } else if (spec.kind === 'line-angle') {
    const [a1, a2, b1, b2] = spec.points.map((id) => getPoint(landmarks, id));
    if (!a1 || !a2 || !b1 || !b2) return base;
    raw = spec.directed ? vectorAngleDeg(a1, a2, b1, b2) : acuteLineAngleDeg(a1, a2, b1, b2);
    unit = 'deg';
  } else if (spec.kind === 'distance') {
    const [a, b] = spec.points.map((id) => getPoint(landmarks, id));
    if (!a || !b) return base;
    rawPx = dist2d(a, b);
    if (isCalibrated(calibration)) {
      raw = pxToMm(rawPx, calibration);
      unit = 'mm';
    } else {
      raw = rawPx;
      unit = 'px';
    }
  } else if (spec.kind === 'perp-distance') {
    const [p, a, b] = spec.points.map((id) => getPoint(landmarks, id));
    if (!p || !a || !b) return base;
    const proj = projectPointOnLine(p, a, b);
    if (!proj) return base;
    const sign = spec.signMultiplier ?? 1;
    rawPx = spec.signed ? proj.signedDistance * sign : proj.distance;
    if (isCalibrated(calibration)) {
      raw = pxToMm(rawPx, calibration);
      unit = 'mm';
    } else {
      raw = rawPx;
      unit = 'px';
    }
  } else if (spec.kind === 'ratio-percent') {
    const [a1, a2, b1, b2] = spec.points.map((id) => getPoint(landmarks, id));
    if (!a1 || !a2 || !b1 || !b2) return base;
    const num = dist2d(a1, a2);
    const den = dist2d(b1, b2);
    if (den <= 1e-9) return base;
    raw = (100 * num) / den;
    unit = '%';
  } else if (spec.kind === 'asymmetry') {
    const [r1, r2, l1, l2] = spec.points.map((id) => getPoint(landmarks, id));
    if (!r1 || !r2 || !l1 || !l2) return base;
    raw = asymmetryIndexPercent(dist2d(r1, r2), dist2d(l1, l2));
    unit = '%';
  } else if (typeof spec.compute === 'function') {
    const computed = spec.compute(landmarks, calibration);
    if (computed === null || computed === undefined || !Number.isFinite(computed.value)) {
      return base;
    }
    raw = computed.value;
    rawPx = computed.valuePx ?? null;
    unit = computed.unit ?? unit;
  } else {
    throw new Error(`Unsupported measure kind: ${spec.kind}`);
  }

  if (raw === null || !Number.isFinite(raw)) {
    return base;
  }

  let zScore = null;
  let status = 'measured';
  const normApplies = spec.norm !== null && spec.norm !== undefined &&
    spec.sd !== null && spec.sd !== undefined && spec.sd > 0 &&
    (!spec.requiresCalibrationForNorm || unit === 'mm');
  if (normApplies) {
    zScore = (raw - spec.norm) / spec.sd;
    if (Math.abs(zScore) <= 1) status = 'within-1sd';
    else if (Math.abs(zScore) <= 2) status = 'within-2sd';
    else status = zScore > 0 ? 'above-2sd' : 'below-2sd';
  } else if (spec.requiresCalibrationForNorm && unit === 'px') {
    status = 'uncalibrated-px';
  }

  return {
    ...base,
    unit,
    value: raw,
    valuePx: rawPx,
    zScore,
    status,
  };
}

export function evaluateMeasureSet(specs, landmarks, calibration) {
  return specs.map((spec) => evaluateMeasure(spec, landmarks, calibration));
}
