// Pure 3D longitudinal intraoral scan superimposition & erosive/attritional wear engine:
// - Proper rigid trimmed 3D ICP (Horn 1987 quaternion Kabsch, det(R) === +1, no reflection/scaling)
// - Signed surface-to-surface deviation field (aligned T2 -> T1)
// - O'Toole et al. (2019) wear metrics: max/mean vertical loss (µm), worn surface area (mm²),
//   integrated tissue volume loss (mm³), plus positive gain/movement metrics
// - Exports aligned T2 binary STL, colored deviation PLY, CSV metrics, and JSON provenance

import {
  buildCsv,
  buildProvenanceReport,
  computeMeshSignedDistances,
  DENTAL_DISCLAIMER,
  encodeAsciiPly,
  encodeMeshToBinaryStl,
  runTrimmedIcp3d,
  scalarsToVertexColors,
} from "@neurodesk/dental-core";
import { APP, readSuperimposeSettings } from "../config.js";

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

export function computeIosSuperimposition({ t1Mesh, t2Mesh, settings = {} }) {
  if (!t1Mesh || !t2Mesh) {
    throw new Error("Both baseline T1 and follow-up T2 3D intraoral scans are required.");
  }
  const cfg = readSuperimposeSettings(settings);
  const sourceRoiIndices = selectReferenceIndices(t2Mesh, cfg.referenceRegion);

  const icp = runTrimmedIcp3d(t2Mesh, t1Mesh, {
    sourceRoiIndices,
    trimFraction: cfg.trimFraction,
    maxIterations: cfg.maxIterations,
    maxSamplePoints: 1000,
  });

  const alignedT2Mesh = icp.applyMesh(t2Mesh);
  const dist = computeMeshSignedDistances(alignedT2Mesh, t1Mesh);

  let wornAreaMm2 = 0;
  let volumeLossMm3 = 0;
  let lossSumWeighted = 0;
  let gainAreaMm2 = 0;
  let volumeGainMm3 = 0;
  let maxLossMm = 0;
  let maxGainMm = 0;

  const { vertices, indices, triangleCount } = alignedT2Mesh;
  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const d0 = dist.signedDistances[i0];
    const d1 = dist.signedDistances[i1];
    const d2 = dist.signedDistances[i2];
    const dMean = (d0 + d1 + d2) / 3;

    const ax = vertices[i0 * 3]; const ay = vertices[i0 * 3 + 1]; const az = vertices[i0 * 3 + 2];
    const bx = vertices[i1 * 3]; const by = vertices[i1 * 3 + 1]; const bz = vertices[i1 * 3 + 2];
    const cx = vertices[i2 * 3]; const cy = vertices[i2 * 3 + 1]; const cz = vertices[i2 * 3 + 2];
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const area = 0.5 * Math.hypot(nx, ny, nz);

    if (dMean < -cfg.wearThresholdMm) {
      const loss = -dMean;
      wornAreaMm2 += area;
      volumeLossMm3 += area * loss;
      lossSumWeighted += area * loss;
    } else if (dMean > cfg.wearThresholdMm) {
      gainAreaMm2 += area;
      volumeGainMm3 += area * dMean;
    }
  }

  for (let i = 0; i < dist.signedDistances.length; i++) {
    const d = dist.signedDistances[i];
    if (-d > maxLossMm) maxLossMm = -d;
    if (d > maxGainMm) maxGainMm = d;
  }

  const meanLossInWornMm = wornAreaMm2 > 1e-6 ? lossSumWeighted / wornAreaMm2 : 0;
  const vertexColors = scalarsToVertexColors(
    dist.signedDistances,
    -cfg.displayRangeMm,
    cfg.displayRangeMm,
    "diverging",
  );
  const alignedStlBytes = encodeMeshToBinaryStl(alignedT2Mesh, "NeuroDesk IOS Superimpose Aligned T2");
  const deviationPlyBytes = encodeAsciiPly(alignedT2Mesh, {
    vertexColors,
    scalars: dist.signedDistances,
    scalarName: "deviation_mm",
    comment: "NeuroDesk IOS Superimpose signed surface deviation (mm)",
  });

  const warnings = [];
  if (icp.trimmedRmsMm > 0.2) {
    warnings.push(
      `High trimmed ICP registration residual (${icp.trimmedRmsMm.toFixed(3)} mm); verify scan overlap or lower trim fraction.`,
    );
  }

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    settings: cfg,
    alignedT2Mesh,
    vertexColors,
    signedDistances: dist.signedDistances,
    alignedStlBytes,
    deviationPlyBytes,
    registration: {
      det: Number(icp.det.toFixed(6)),
      trimmedRmsMm: Number(icp.trimmedRmsMm.toFixed(4)),
      trimmedRmsUm: Number((icp.trimmedRmsMm * 1000).toFixed(1)),
      fullRmsMm: Number(icp.fullRmsMm.toFixed(4)),
      iterations: icp.iterations,
      converged: icp.converged,
      yawDeg: Number(icp.eulerDeg.yawDeg.toFixed(2)),
      pitchDeg: Number(icp.eulerDeg.pitchDeg.toFixed(2)),
      rollDeg: Number(icp.eulerDeg.rollDeg.toFixed(2)),
      translationMm: icp.t.map((v) => Number(v.toFixed(3))),
    },
    wear: {
      maxLossMm: Number(maxLossMm.toFixed(3)),
      maxLossUm: Number((maxLossMm * 1000).toFixed(1)),
      meanWornLossUm: Number((meanLossInWornMm * 1000).toFixed(1)),
      wornAreaMm2: Number(wornAreaMm2.toFixed(2)),
      volumeLossMm3: Number(volumeLossMm3.toFixed(3)),
      maxGainMm: Number(maxGainMm.toFixed(3)),
      maxGainUm: Number((maxGainMm * 1000).toFixed(1)),
      gainAreaMm2: Number(gainAreaMm2.toFixed(2)),
      volumeGainMm3: Number(volumeGainMm3.toFixed(3)),
      rmsDeviationMm: Number(dist.rmsMm.toFixed(4)),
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
      ["registration", "trimmed_rms_mm", "Trimmed ICP registration RMS", r.trimmedRmsMm, "mm"],
      ["registration", "trimmed_rms_um", "Trimmed ICP registration RMS", r.trimmedRmsUm, "um"],
      ["registration", "det_r", "Rotation matrix determinant (proper rigid)", r.det, ""],
      ["registration", "yaw_deg", "Registration yaw (Z)", r.yawDeg, "deg"],
      ["registration", "pitch_deg", "Registration pitch (Y)", r.pitchDeg, "deg"],
      ["registration", "roll_deg", "Registration roll (X)", r.rollDeg, "deg"],
      ["wear", "max_loss_mm", "Maximum vertical tissue loss", w.maxLossMm, "mm"],
      ["wear", "max_loss_um", "Maximum vertical tissue loss", w.maxLossUm, "um"],
      ["wear", "mean_worn_loss_um", `Mean vertical loss (> ${result.settings.wearThresholdMm} mm)`, w.meanWornLossUm, "um"],
      ["wear", "worn_area_mm2", `Affected wear area (> ${result.settings.wearThresholdMm} mm)`, w.wornAreaMm2, "mm2"],
      ["wear", "volume_loss_mm3", "Integrated wear volume loss", w.volumeLossMm3, "mm3"],
      ["gain", "max_gain_um", "Maximum positive surface deviation", w.maxGainUm, "um"],
      ["gain", "volume_gain_mm3", "Integrated positive volume change", w.volumeGainMm3, "mm3"],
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
