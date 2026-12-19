/**
 * Top-level longitudinal tumor kinetics analysis orchestrator.
 */

import { analyzeGridGeometry } from './geometry.js';
import { trackLesionsAndResponse } from './response.js';
import { analyzeGrowthKinetics } from './kinetics.js';
import { computeSpatialChange } from './spatial.js';

/**
 * Parse a targetLabels specification ("all", "", or comma/space-separated positive integers).
 */
export function parseTargetLabels(spec) {
  if (spec == null) return { mode: 'all', labels: null };
  if (Array.isArray(spec)) {
    const labels = spec.map((v) => Number(v));
    if (labels.length === 0 || labels.some((v) => !Number.isInteger(v) || v <= 0)) {
      throw new Error('targetLabels array must contain positive integers.');
    }
    return { mode: 'subset', labels: [...new Set(labels)].sort((a, b) => a - b) };
  }
  const s = String(spec).trim().toLowerCase();
  if (!s || s === 'all') return { mode: 'all', labels: null };
  const parts = s.split(/[\s,;]+/).filter(Boolean);
  const labels = parts.map((p) => Number(p));
  if (labels.length === 0 || labels.some((v) => !Number.isInteger(v) || v <= 0)) {
    throw new Error('targetLabels must be "all" or a comma-separated list of positive integers.');
  }
  return { mode: 'subset', labels: [...new Set(labels)].sort((a, b) => a - b) };
}

/**
 * Parse and validate strictly increasing longitudinal timepoints.
 */
export function parseTimepoints(spec, expectedCount, timeUnit = 'days') {
  const unit = String(timeUnit || 'days').trim().toLowerCase();
  if (unit !== 'days' && unit !== 'weeks') {
    throw new Error('timeUnit must be "days" or "weeks".');
  }
  let raw;
  if (Array.isArray(spec) || ArrayBuffer.isView(spec)) {
    raw = Array.from(spec, Number);
  } else if (typeof spec === 'string') {
    const trimmed = spec.trim();
    if (!trimmed) {
      throw new Error(`Enter ${expectedCount} strictly increasing timepoints (${unit}).`);
    }
    raw = trimmed.split(/[\s,;]+/).filter(Boolean).map(Number);
  } else {
    throw new Error(`Enter ${expectedCount} strictly increasing timepoints (${unit}).`);
  }

  if (raw.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} timepoints to match the ${expectedCount} mask time frames, received ${raw.length}.`,
    );
  }
  for (let i = 0; i < raw.length; i += 1) {
    if (!Number.isFinite(raw[i])) {
      throw new Error('Timepoints must be finite numbers.');
    }
    if (i > 0 && !(raw[i] > raw[i - 1])) {
      throw new Error('Timepoints must be strictly increasing.');
    }
  }

  const scale = unit === 'weeks' ? 7 : 1;
  const days = raw.map((v) => v * scale);
  for (let i = 0; i < days.length; i += 1) {
    if (!Number.isFinite(days[i])) {
      throw new Error('Converted visit timepoints in days overflow finite numeric range.');
    }
  }
  const span = days[days.length - 1] - days[0];
  if (!Number.isFinite(span) || !(span > 0)) {
    throw new Error('Elapsed time span in days must be finite and positive.');
  }
  return {
    unit,
    rawValues: raw,
    days,
  };
}

/**
 * Analyze a longitudinal sequence of co-registered 3D integer tumor label masks.
 *
 * @param {Array<TypedArray|Array<number>>} maskFrames - T >= 2 3D label arrays (Fortran/NIfTI order)
 * @param {[number, number, number]} shape - [nx, ny, nz]
 * @param {Array<Array<number>>|Array<number>} affine - 4x4 RAS affine in mm
 * @param {object} options
 * @returns {object}
 */
export function analyzeTumorKinetics(maskFrames, shape, affine, options = {}) {
  if (!Array.isArray(maskFrames) || maskFrames.length < 2) {
    throw new Error('Longitudinal analysis requires at least 2 timepoint masks.');
  }

  const geom = analyzeGridGeometry(shape, affine);
  const expectedVoxels = geom.shape[0] * geom.shape[1] * geom.shape[2];
  const T = maskFrames.length;

  for (let t = 0; t < T; t += 1) {
    if (!maskFrames[t] || maskFrames[t].length !== expectedVoxels) {
      throw new Error(`Mask frame ${t} length does not match spatial dimensions ${geom.shape.join('x')}.`);
    }
  }

  const timeSpec = parseTimepoints(options.timepoints, T, options.timeUnit || 'days');
  const labelSpec = parseTargetLabels(options.targetLabels);
  const labelSet = labelSpec.labels ? new Set(labelSpec.labels) : null;

  // Scan all frames once: extract per-label compartment volumes + binary target masks
  const allLabelsSet = new Set();
  const frameLabelCounts = [];
  const targetMasks = [];

  for (let t = 0; t < T; t += 1) {
    const frame = maskFrames[t];
    const counts = new Map();
    const bin = new Uint8Array(expectedVoxels);
    for (let idx = 0; idx < expectedVoxels; idx += 1) {
      const val = frame[idx];
      if (val === 0) continue;
      if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0) {
        throw new Error(
          `Mask frame ${t} contains non-integer or negative label value (${val}); integer label masks (>= 0) are required.`,
        );
      }
      allLabelsSet.add(val);
      counts.set(val, (counts.get(val) ?? 0) + 1);
      if (labelSet === null || labelSet.has(val)) {
        bin[idx] = 1;
      }
    }
    frameLabelCounts.push(counts);
    targetMasks.push(bin);
  }

  const presentLabels = [...allLabelsSet].sort((a, b) => a - b);
  const compartments = presentLabels.map((label) => {
    const voxelCounts = frameLabelCounts.map((c) => c.get(label) ?? 0);
    const volumesMl = voxelCounts.map((cnt) => cnt * geom.voxelVolumeMl);
    return { label, voxelCounts, volumesMl };
  });

  const warnings = [];
  if (labelSet !== null) {
    const missing = labelSpec.labels.filter((l) => !allLabelsSet.has(l));
    if (missing.length === labelSpec.labels.length) {
      warnings.push(
        `Requested target label(s) [${missing.join(', ')}] were absent across all ${T} timepoints (present labels: ${presentLabels.length ? presentLabels.join(', ') : 'none'}).`,
      );
    } else if (missing.length > 0) {
      warnings.push(
        `Requested target label(s) [${missing.join(', ')}] were absent across all ${T} timepoints; tracking remaining label(s).`,
      );
    }
  } else if (presentLabels.length > 1) {
    warnings.push(
      `Target labels set to "all", combining ${presentLabels.length} labels [${presentLabels.join(', ')}]; specify explicit target label ID(s) if edema or resection cavity should be excluded.`,
    );
  }

  const response = trackLesionsAndResponse(targetMasks, timeSpec.days, geom, {
    minMeasurableMm: options.minMeasurableMm,
    maxTargets: options.maxTargets,
  });

  const totalTargetVolumesMl = response.visits.map((v) => v.totalMaskVolumeMl);
  const kinetics = analyzeGrowthKinetics(timeSpec.days, totalTargetVolumesMl);
  const spatial = computeSpatialChange(targetMasks[0], targetMasks[T - 1], geom);

  const allWarnings = [...warnings, ...response.warnings, ...kinetics.warnings];

  return {
    geometry: {
      shape: geom.shape,
      voxelVolumeMm3: geom.voxelVolumeMm3,
      voxelVolumeMl: geom.voxelVolumeMl,
      axialAxis: geom.axialAxis,
      inPlaneAxes: geom.inPlaneAxes,
      sliceSeparationMm: geom.sliceSeparationMm,
      inPlaneSpacingsMm: geom.inPlaneSpacingsMm,
      columnSpacingsMm: geom.columnSpacingsMm,
      obliqueTie: geom.obliqueTie,
      thickSliceWarning: geom.thickSliceWarning,
    },
    timepoints: timeSpec,
    targetLabels: labelSpec,
    presentLabels,
    compartments,
    response,
    kinetics,
    spatial: spatial.metrics,
    changeMap: spatial.changeMap,
    warnings: allWarnings,
  };
}
