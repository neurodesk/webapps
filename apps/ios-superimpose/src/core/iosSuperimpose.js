// Pure 3D longitudinal intraoral scan superimposition & erosive/attritional wear engine:
// - Pre-aligned hybrid point-to-plane + Horn (1987) trimmed 3D ICP (det(R) === +1 strictly)
// - Signed shortest surface-to-surface deviation field (aligned T2 -> T1) with open-border exclusion
// - Exact sub-triangle clipped, baseline-normal-projected wear footprint & volume integration (mm³)
// - Convergence and RMS tolerance gating: withholds quantitative wear if registration is unverified
// - Exports aligned T2 binary STL, colored deviation PLY, CSV metrics, and JSON provenance

import {
  buildCsv,
  buildMeshBvh,
  buildProvenanceReport,
  checkMeshOrientation,
  clipPolygonByHalfSpace,
  computeMeshSignedDistances,
  DENTAL_DISCLAIMER,
  encodeAsciiPly,
  encodeMeshToBinaryStl,
  integrateLinearFieldOnPolygon,
  queryClosestPoint,
  runTrimmedIcp3d,
  scalarsToVertexColors,
} from "@neurodesk/dental-core";
import { APP, readSuperimposeSettings } from "../config.js";

const WEAR_RMS_TOLERANCE_MM = 0.15;
const WEAR_RMS_WARN_MM = 0.05;
const UNIT_CONVERSION_RATIOS = [10, 25.4, 1000];
const UNIT_RATIO_REL_TOL = 0.2;
const MIN_PLAUSIBLE_IOS_EXTENT_MM = 5.0;
const MAX_PLAUSIBLE_IOS_EXTENT_MM = 200.0;
const MIN_SMALLER_SCAN_COVERAGE_FRACTION = 0.5;

function formatExtentMm(val) {
  if (!Number.isFinite(val)) return "0";
  if (Math.abs(val) < 0.1) return val.toFixed(4);
  if (Math.abs(val) < 10) return val.toFixed(2);
  return val.toFixed(1);
}

function findMatchedUnitRatio(ratio) {
  for (const factor of UNIT_CONVERSION_RATIOS) {
    if (Math.abs(ratio - factor) / factor <= UNIT_RATIO_REL_TOL) {
      return factor;
    }
  }
  return null;
}

function computeMeshScaleMetrics(mesh) {
  const b = mesh.bounds;
  const dx = b.max[0] - b.min[0];
  const dy = b.max[1] - b.min[1];
  const dz = b.max[2] - b.min[2];
  const maxExtentMm = Math.max(dx, dy, dz);
  const diagMm = Math.hypot(dx, dy, dz);
  const n = mesh.vertexCount;
  const v = mesh.vertices;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < n; i++) {
    cx += v[i * 3];
    cy += v[i * 3 + 1];
    cz += v[i * 3 + 2];
  }
  cx /= Math.max(1, n);
  cy /= Math.max(1, n);
  cz /= Math.max(1, n);
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const rx = v[i * 3] - cx;
    const ry = v[i * 3 + 1] - cy;
    const rz = v[i * 3 + 2] - cz;
    sumSq += rx * rx + ry * ry + rz * rz;
  }
  const rmsRadiusMm = Math.sqrt(sumSq / Math.max(1, n));
  let surfaceAreaMm2 = 0;
  const idx = mesh.indices;
  const triCount = mesh.triangleCount || Math.floor((idx?.length || 0) / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = idx[t * 3] * 3;
    const i1 = idx[t * 3 + 1] * 3;
    const i2 = idx[t * 3 + 2] * 3;
    const ax = v[i1] - v[i0];
    const ay = v[i1 + 1] - v[i0 + 1];
    const az = v[i1 + 2] - v[i0 + 2];
    const bx = v[i2] - v[i0];
    const by = v[i2 + 1] - v[i0 + 1];
    const bz = v[i2 + 2] - v[i0 + 2];
    const ex = ay * bz - az * by;
    const ey = az * bx - ax * bz;
    const ez = ax * by - ay * bx;
    surfaceAreaMm2 += 0.5 * Math.hypot(ex, ey, ez);
  }
  return { maxExtentMm, diagMm, rmsRadiusMm, surfaceAreaMm2 };
}

function computeTargetCoverageFraction(targetMesh, alignedSourceMesh, maxDistanceMm) {
  const srcBvh = buildMeshBvh(alignedSourceMesh);
  const n = targetMesh.vertexCount;
  const step = Math.max(1, Math.floor(n / 1000));
  let total = 0;
  let covered = 0;
  for (let i = 0; i < n; i += step) {
    const p = [
      targetMesh.vertices[i * 3],
      targetMesh.vertices[i * 3 + 1],
      targetMesh.vertices[i * 3 + 2],
    ];
    const hit = queryClosestPoint(srcBvh, p);
    total++;
    if (Number.isFinite(hit.distance) && hit.distance <= maxDistanceMm) {
      covered++;
    }
  }
  return total > 0 ? covered / total : 0;
}

function selectReferenceIndices(mesh, region) {
  if (region === "trimmed-whole") return null;
  const midY = mesh.bounds.center[1];
  const indices = [];
  for (let i = 0; i < mesh.vertexCount; i++) {
    const y = mesh.vertices[i * 3 + 1];
    if (region === "anterior-half" && y >= midY) indices.push(i);
    if (region === "posterior-half" && y <= midY) indices.push(i);
  }
  return indices.length >= 12 ? indices : null;
}

export function computeIosSuperimposition({ t1Mesh, t2Mesh, settings = {}, onProgress = null }) {
  if (!t1Mesh || !t2Mesh) {
    throw new Error("Both baseline T1 and follow-up T2 3D intraoral scans are required.");
  }
  const cfg = readSuperimposeSettings(settings);
  const t1Scale = computeMeshScaleMetrics(t1Mesh);
  const t2Scale = computeMeshScaleMetrics(t2Mesh);
  const rmsScaleRatio = Math.max(t1Scale.rmsRadiusMm, t2Scale.rmsRadiusMm)
    / Math.max(1e-9, Math.min(t1Scale.rmsRadiusMm, t2Scale.rmsRadiusMm));
  const extentRatio = Math.max(t1Scale.maxExtentMm, t2Scale.maxExtentMm)
    / Math.max(1e-9, Math.min(t1Scale.maxExtentMm, t2Scale.maxExtentMm));
  const maxScaleRatio = Math.max(rmsScaleRatio, extentRatio);

  const matchedUnitFactor = findMatchedUnitRatio(rmsScaleRatio) ?? findMatchedUnitRatio(extentRatio);
  if (matchedUnitFactor !== null) {
    throw new Error(
      `Scan unit or scale mismatch: baseline T1 extent (${t1Scale.maxExtentMm.toFixed(2)} mm) and follow-up T2 extent (${t2Scale.maxExtentMm.toFixed(2)} mm) differ by ${maxScaleRatio.toFixed(1)}× (near ${matchedUnitFactor}× unit conversion). Convert both scans to millimetres before superimposition.`,
    );
  }

  const sourceRoiIndices = selectReferenceIndices(t2Mesh, cfg.referenceRegion);

  const t1Orient = checkMeshOrientation(t1Mesh);
  const t2Orient = checkMeshOrientation(t2Mesh);

  const icp = runTrimmedIcp3d(t2Mesh, t1Mesh, {
    sourceRoiIndices,
    trimFraction: cfg.trimFraction,
    maxIterations: cfg.maxIterations,
    maxSamplePoints: 1000,
    preAlign: true,
    onProgress: onProgress ? (f) => onProgress(f * 0.65) : null,
  });

  const alignedT2Mesh = icp.applyMesh(t2Mesh);
  const maxDistanceMm = Math.max(cfg.displayRangeMm * 2, 2.0);
  const dist = computeMeshSignedDistances(alignedT2Mesh, t1Mesh, {
    maxDistanceMm,
    excludeBoundary: true,
    onProgress: onProgress ? (f) => onProgress(0.65 + f * 0.35) : null,
  });

  const t1CoveredFraction = computeTargetCoverageFraction(t1Mesh, alignedT2Mesh, maxDistanceMm);
  const t2IsSmaller = t2Scale.surfaceAreaMm2 <= t1Scale.surfaceAreaMm2;
  const smallerScanMatchedFraction = t2IsSmaller ? dist.matchedFraction : t1CoveredFraction;
  const lowOverlap = smallerScanMatchedFraction < MIN_SMALLER_SCAN_COVERAGE_FRACTION;
  const unitRangeSuspicious =
    t1Scale.maxExtentMm < MIN_PLAUSIBLE_IOS_EXTENT_MM
    || t1Scale.maxExtentMm > MAX_PLAUSIBLE_IOS_EXTENT_MM
    || t2Scale.maxExtentMm < MIN_PLAUSIBLE_IOS_EXTENT_MM
    || t2Scale.maxExtentMm > MAX_PLAUSIBLE_IOS_EXTENT_MM;

  const registrationReliable =
    icp.converged
    && icp.trimmedRmsMm <= WEAR_RMS_TOLERANCE_MM
    && dist.matchedVertexCount > 0
    && !lowOverlap
    && !unitRangeSuspicious;

  let wornAreaMm2 = 0;
  let volumeLossMm3 = 0;
  let gainAreaMm2 = 0;
  let volumeGainMm3 = 0;
  let maxLossMm = 0;
  let maxGainMm = 0;

  if (registrationReliable) {
    const { vertices, indices, faceNormals, triangleCount } = alignedT2Mesh;
    const { signedDistances, validMask, closestNormals } = dist;

    for (let t = 0; t < triangleCount; t++) {
      const i0 = indices[t * 3];
      const i1 = indices[t * 3 + 1];
      const i2 = indices[t * 3 + 2];
      if (!validMask[i0] || !validMask[i1] || !validMask[i2]) continue;

      const d0 = signedDistances[i0];
      const d1 = signedDistances[i1];
      const d2 = signedDistances[i2];

      // Baseline-normal projection factor (n_t2 · n_t1) projects sloped follow-up triangles
      // onto the baseline surface tangent plane so volume integration matches ∬ h(x,y) dA_baseline.
      const n2x = faceNormals[t * 3];
      const n2y = faceNormals[t * 3 + 1];
      const n2z = faceNormals[t * 3 + 2];
      let n1x = closestNormals[i0 * 3] + closestNormals[i1 * 3] + closestNormals[i2 * 3];
      let n1y = closestNormals[i0 * 3 + 1] + closestNormals[i1 * 3 + 1] + closestNormals[i2 * 3 + 1];
      let n1z = closestNormals[i0 * 3 + 2] + closestNormals[i1 * 3 + 2] + closestNormals[i2 * 3 + 2];
      const n1Len = Math.hypot(n1x, n1y, n1z) || 1;
      n1x /= n1Len;
      n1y /= n1Len;
      n1z /= n1Len;
      const cosProj = Math.max(0, n2x * n1x + n2y * n1y + n2z * n1z);
      if (cosProj <= 1e-6) continue;

      const tri = [
        { p: [vertices[i0 * 3], vertices[i0 * 3 + 1], vertices[i0 * 3 + 2]], d: d0 },
        { p: [vertices[i1 * 3], vertices[i1 * 3 + 1], vertices[i1 * 3 + 2]], d: d1 },
        { p: [vertices[i2 * 3], vertices[i2 * 3 + 1], vertices[i2 * 3 + 2]], d: d2 },
      ];

      // Guard against floating-point noise on identical surfaces when wearThresholdMm === 0
      const effThresh = Math.max(cfg.wearThresholdMm, 1e-4);

      // Exact clipped loss region: d <= -effThresh
      if (Math.min(d0, d1, d2) < -effThresh) {
        const lossPoly = clipPolygonByHalfSpace(tri, (v) => v.d + effThresh);
        const { area, integral } = integrateLinearFieldOnPolygon(lossPoly);
        wornAreaMm2 += area * cosProj;
        volumeLossMm3 += Math.max(0, -integral) * cosProj;
      }

      // Exact clipped gain region: d >= +effThresh
      if (Math.max(d0, d1, d2) > effThresh) {
        const gainPoly = clipPolygonByHalfSpace(tri, (v) => effThresh - v.d);
        const { area, integral } = integrateLinearFieldOnPolygon(gainPoly);
        gainAreaMm2 += area * cosProj;
        volumeGainMm3 += Math.max(0, integral) * cosProj;
      }
    }

    for (let i = 0; i < signedDistances.length; i++) {
      if (!validMask[i]) continue;
      const d = signedDistances[i];
      if (-d > maxLossMm) maxLossMm = -d;
      if (d > maxGainMm) maxGainMm = d;
    }
  }

  const meanLossInWornMm = wornAreaMm2 > 1e-6 ? volumeLossMm3 / wornAreaMm2 : 0;
  const exportedSignedDistances = unitRangeSuspicious
    ? new Float32Array(dist.signedDistances.length).fill(NaN)
    : dist.signedDistances;
  const exportedValidMask = unitRangeSuspicious
    ? new Uint8Array(dist.validMask.length)
    : dist.validMask;
  const vertexColors = scalarsToVertexColors(
    exportedSignedDistances,
    -cfg.displayRangeMm,
    cfg.displayRangeMm,
    "diverging",
  );
  const alignedStlBytes = encodeMeshToBinaryStl(alignedT2Mesh, "NeuroDesk IOS Superimpose Aligned T2");
  const deviationPlyBytes = encodeAsciiPly(alignedT2Mesh, {
    vertexColors,
    scalars: unitRangeSuspicious ? null : dist.signedDistances,
    scalarName: "deviation_mm",
    comment: unitRangeSuspicious
      ? "NeuroDesk IOS Superimpose (deviation withheld: scan units outside plausible mm range)"
      : "NeuroDesk IOS Superimpose signed surface deviation (mm)",
  });

  const warnings = [];
  if (unitRangeSuspicious) {
    warnings.push(
      `Likely scan unit mismatch (for example, inches or metres instead of millimetres): measured scan extents (T1 ${formatExtentMm(t1Scale.maxExtentMm)} mm, T2 ${formatExtentMm(t2Scale.maxExtentMm)} mm) are outside the expected ${MIN_PLAUSIBLE_IOS_EXTENT_MM}–${MAX_PLAUSIBLE_IOS_EXTENT_MM} mm intraoral scan range; quantitative wear metrics and deviation map are withheld.`,
    );
  }
  if (lowOverlap) {
    warnings.push(
      `Matched surface overlap on the smaller scan is only ${(smallerScanMatchedFraction * 100).toFixed(1)}% (< ${(MIN_SMALLER_SCAN_COVERAGE_FRACTION * 100).toFixed(0)}%); quantitative wear metrics are withheld.`,
    );
  }
  if (!t1Orient.hasConsistentWinding || !t2Orient.hasConsistentWinding) {
    warnings.push("Inconsistent triangle winding detected; signed loss vs gain direction may be unreliable.");
  }
  if (!icp.converged) {
    warnings.push(
      `Trimmed ICP did not converge within ${cfg.maxIterations} iterations (RMS ${icp.trimmedRmsMm.toFixed(3)} mm); quantitative wear metrics are withheld.`,
    );
  } else if (icp.trimmedRmsMm > WEAR_RMS_TOLERANCE_MM) {
    warnings.push(
      `Registration RMS (${icp.trimmedRmsMm.toFixed(3)} mm) exceeds wear tolerance (${WEAR_RMS_TOLERANCE_MM} mm); quantitative wear metrics are withheld.`,
    );
  } else if (icp.trimmedRmsMm > WEAR_RMS_WARN_MM) {
    warnings.push(
      `Moderate trimmed ICP registration residual (${(icp.trimmedRmsMm * 1000).toFixed(0)} µm); inspect stable reference overlap before interpreting fine wear.`,
    );
  }

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    settings: { ...cfg, maxDistanceMm },
    alignedT2Mesh,
    vertexColors,
    signedDistances: exportedSignedDistances,
    validMask: exportedValidMask,
    alignedStlBytes,
    deviationPlyBytes,
    registration: {
      det: Number(icp.det.toFixed(6)),
      trimmedRmsMm: Number(icp.trimmedRmsMm.toFixed(4)),
      trimmedRmsUm: Number((icp.trimmedRmsMm * 1000).toFixed(1)),
      fullRmsMm: Number(icp.fullRmsMm.toFixed(4)),
      iterations: icp.iterations,
      converged: icp.converged,
      reliable: registrationReliable,
      unitRangeSuspicious,
      matchedFractionPct: Number((dist.matchedFraction * 100).toFixed(1)),
      t1CoveredFractionPct: Number((t1CoveredFraction * 100).toFixed(1)),
      smallerScanMatchedFractionPct: Number((smallerScanMatchedFraction * 100).toFixed(1)),
      t1ExtentMm: Number(t1Scale.maxExtentMm.toFixed(4)),
      t2ExtentMm: Number(t2Scale.maxExtentMm.toFixed(4)),
      scaleRatio: Number(maxScaleRatio.toFixed(3)),
      eulerConvention: "Rx(pitch) * Ry(roll) * Rz(yaw)",
      yawDeg: Number(icp.eulerDeg.yawDeg.toFixed(2)),
      pitchDeg: Number(icp.eulerDeg.pitchDeg.toFixed(2)),
      rollDeg: Number(icp.eulerDeg.rollDeg.toFixed(2)),
      translationMm: icp.t.map((v) => Number(v.toFixed(3))),
    },
    wear: {
      quantificationValid: registrationReliable,
      maxLossMm: registrationReliable ? Number(maxLossMm.toFixed(3)) : null,
      maxLossUm: registrationReliable ? Number((maxLossMm * 1000).toFixed(1)) : null,
      meanWornLossUm: registrationReliable ? Number((meanLossInWornMm * 1000).toFixed(1)) : null,
      wornAreaMm2: registrationReliable ? Number(wornAreaMm2.toFixed(2)) : null,
      volumeLossMm3: registrationReliable ? Number(volumeLossMm3.toFixed(3)) : null,
      maxGainMm: registrationReliable ? Number(maxGainMm.toFixed(3)) : null,
      maxGainUm: registrationReliable ? Number((maxGainMm * 1000).toFixed(1)) : null,
      gainAreaMm2: registrationReliable ? Number(gainAreaMm2.toFixed(2)) : null,
      volumeGainMm3: registrationReliable ? Number(volumeGainMm3.toFixed(3)) : null,
      rmsDeviationMm: registrationReliable && dist.rmsMm !== null ? Number(dist.rmsMm.toFixed(4)) : null,
    },
    warnings,
  };
}

export function buildIosSuperimposeCsv(result) {
  const r = result.registration;
  const w = result.wear;
  return buildCsv(
    ["group", "id", "label", "value", "unit"],
    [
      ["registration", "converged", "Trimmed ICP converged", r.converged ? "true" : "false", ""],
      ["registration", "trimmed_rms_mm", "Trimmed ICP registration RMS", r.trimmedRmsMm, "mm"],
      ["registration", "trimmed_rms_um", "Trimmed ICP registration RMS", r.trimmedRmsUm, "um"],
      ["registration", "matched_fraction_pct", "Matched interior surface fraction", r.matchedFractionPct, "%"],
      ["registration", "det_r", "Rotation matrix determinant (proper rigid)", r.det, ""],
      ["registration", "yaw_deg", "Registration yaw (around Z)", r.yawDeg, "deg"],
      ["registration", "pitch_deg", "Registration pitch (around X)", r.pitchDeg, "deg"],
      ["registration", "roll_deg", "Registration roll (around Y)", r.rollDeg, "deg"],
      ["wear", "max_loss_mm", "Maximum shortest signed surface loss", w.maxLossMm ?? "", "mm"],
      ["wear", "max_loss_um", "Maximum shortest signed surface loss", w.maxLossUm ?? "", "um"],
      ["wear", "mean_worn_loss_um", `Mean normal-projected loss (> ${result.settings.wearThresholdMm} mm)`, w.meanWornLossUm ?? "", "um"],
      ["wear", "worn_area_mm2", `Baseline-projected wear area (> ${result.settings.wearThresholdMm} mm)`, w.wornAreaMm2 ?? "", "mm2"],
      ["wear", "volume_loss_mm3", "Baseline-projected integrated wear volume loss", w.volumeLossMm3 ?? "", "mm3"],
      ["gain", "max_gain_um", "Maximum positive signed surface deviation", w.maxGainUm ?? "", "um"],
      ["gain", "volume_gain_mm3", "Baseline-projected integrated positive volume change", w.volumeGainMm3 ?? "", "mm3"],
    ],
  );
}

export function buildIosSuperimposeReportJson(result, inputs) {
  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputs,
    parameters: result.settings,
    results: {
      registration: result.registration,
      wear: result.wear,
      warnings: result.warnings,
    },
  });
}
