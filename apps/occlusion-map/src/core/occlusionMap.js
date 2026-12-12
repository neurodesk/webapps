// Pure 3D occlusal contact & interocclusal clearance heatmap engine:
// - BVH exact closest-point signed distance field between articulated upper and lower arches
// - Contact area (<= contactThresholdMm), near-contact area, interpenetration area (< 0)
// - Bilateral right/left occlusal balance (%) and asymmetry index
// - Anterior/posterior contact area split and coronal/sagittal cross-section slices
// - Colored & scalar 3D PLY, CSV metrics, and JSON provenance builders

import {
  asymmetryIndexPercent,
  buildCsv,
  buildProvenanceReport,
  computeMeshSignedDistances,
  DENTAL_DISCLAIMER,
  encodeAsciiPly,
  scalarsToVertexColors,
  sliceMeshWithPlane,
} from "@neurodesk/dental-core";
import { APP, readOcclusionSettings } from "../config.js";

export function computeOcclusionMap({ upperMesh, lowerMesh, settings = {} }) {
  if (!upperMesh || !lowerMesh) {
    throw new Error("Both articulated upper and lower 3D arch scans are required.");
  }
  const cfg = readOcclusionSettings(settings);
  const primaryMesh = cfg.targetArch === "upper" ? upperMesh : lowerMesh;
  const opposingMesh = cfg.targetArch === "upper" ? lowerMesh : upperMesh;

  const dist = computeMeshSignedDistances(primaryMesh, opposingMesh, {
    contactThresholdMm: cfg.contactThresholdMm,
    nearThresholdMm: cfg.nearThresholdMm,
  });

  // Anterior vs posterior contact area split across Y-midpoint of primary mesh
  const midY = primaryMesh.bounds.center[1];
  let anteriorContactMm2 = 0;
  let posteriorContactMm2 = 0;
  const { vertices, indices, triangleCount } = primaryMesh;
  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const dMean = (dist.signedDistances[i0] + dist.signedDistances[i1] + dist.signedDistances[i2]) / 3;
    if (dMean > cfg.contactThresholdMm) continue;
    const ax = vertices[i0 * 3]; const ay = vertices[i0 * 3 + 1]; const az = vertices[i0 * 3 + 2];
    const bx = vertices[i1 * 3]; const by = vertices[i1 * 3 + 1]; const bz = vertices[i1 * 3 + 2];
    const cx = vertices[i2 * 3]; const cy = vertices[i2 * 3 + 1]; const cz = vertices[i2 * 3 + 2];
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const area = 0.5 * Math.hypot(nx, ny, nz);
    const cyMean = (ay + by + cy) / 3;
    if (cyMean >= midY) anteriorContactMm2 += area;
    else posteriorContactMm2 += area;
  }

  const vertexColors = scalarsToVertexColors(dist.signedDistances, 0, cfg.displayMaxMm, "clearance");
  const coloredPlyBytes = encodeAsciiPly(primaryMesh, {
    vertexColors,
    scalars: dist.signedDistances,
    scalarName: "clearance_mm",
    comment: "NeuroDesk Occlusion Map signed interocclusal clearance (mm)",
  });

  const coronalSlicePrimary = sliceMeshWithPlane(primaryMesh, primaryMesh.bounds.center, [0, 1, 0]);
  const coronalSliceOpposing = sliceMeshWithPlane(opposingMesh, primaryMesh.bounds.center, [0, 1, 0]);

  const bilateralAsymPct = dist.contactAreaMm2 > 1e-6
    ? Math.abs(asymmetryIndexPercent(dist.rightContactAreaMm2, dist.leftContactAreaMm2))
    : 0;

  const warnings = [];
  if (dist.penetrationAreaMm2 > 0.5) {
    warnings.push(
      `Mesh interpenetration detected (${dist.penetrationAreaMm2.toFixed(2)} mm², min ${dist.minSignedMm.toFixed(3)} mm); verify bite registration alignment.`,
    );
  }
  if (dist.contactAreaMm2 < 0.1) {
    warnings.push(
      `No surface contacts within ${cfg.contactThresholdMm.toFixed(2)} mm (minimum clearance ${dist.minSignedMm.toFixed(2)} mm).`,
    );
  }

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    settings: cfg,
    primaryMesh,
    opposingMesh,
    vertexColors,
    signedDistances: dist.signedDistances,
    coloredPlyBytes,
    sliceCounts: {
      primarySegments: coronalSlicePrimary.segments.length,
      opposingSegments: coronalSliceOpposing.segments.length,
    },
    metrics: {
      minClearanceMm: Number(dist.minSignedMm.toFixed(4)),
      minClearanceUm: Number((dist.minSignedMm * 1000).toFixed(1)),
      meanClearanceMm: Number(dist.meanSignedMm.toFixed(3)),
      contactAreaMm2: Number(dist.contactAreaMm2.toFixed(2)),
      nearContactAreaMm2: Number(dist.nearAreaMm2.toFixed(2)),
      penetrationAreaMm2: Number(dist.penetrationAreaMm2.toFixed(2)),
      rightContactAreaMm2: Number(dist.rightContactAreaMm2.toFixed(2)),
      leftContactAreaMm2: Number(dist.leftContactAreaMm2.toFixed(2)),
      rightBalancePct: Number(dist.bilateralBalancePct.rightPct.toFixed(1)),
      leftBalancePct: Number(dist.bilateralBalancePct.leftPct.toFixed(1)),
      bilateralAsymmetryPct: Number(bilateralAsymPct.toFixed(1)),
      anteriorContactAreaMm2: Number(anteriorContactMm2.toFixed(2)),
      posteriorContactAreaMm2: Number(posteriorContactMm2.toFixed(2)),
    },
    warnings,
  };
}

export function buildOcclusionCsv(result) {
  const m = result.metrics;
  const rows = [
    ["clearance", "min_clearance_mm", "Minimum interocclusal clearance", m.minClearanceMm, "mm"],
    ["clearance", "min_clearance_um", "Minimum interocclusal clearance", m.minClearanceUm, "um"],
    ["clearance", "mean_clearance_mm", "Mean surface clearance", m.meanClearanceMm, "mm"],
    ["contact", "contact_area_mm2", `Contact area (<= ${result.settings.contactThresholdMm} mm)`, m.contactAreaMm2, "mm2"],
    ["contact", "near_contact_area_mm2", `Near-contact area (<= ${result.settings.nearThresholdMm} mm)`, m.nearContactAreaMm2, "mm2"],
    ["contact", "penetration_area_mm2", "Interpenetration area (< 0 mm)", m.penetrationAreaMm2, "mm2"],
    ["balance", "right_contact_area_mm2", "Right-side contact area", m.rightContactAreaMm2, "mm2"],
    ["balance", "left_contact_area_mm2", "Left-side contact area", m.leftContactAreaMm2, "mm2"],
    ["balance", "right_balance_pct", "Right occlusal balance share", m.rightBalancePct, "%"],
    ["balance", "left_balance_pct", "Left occlusal balance share", m.leftBalancePct, "%"],
    ["balance", "bilateral_asymmetry_pct", "Bilateral contact asymmetry index", m.bilateralAsymmetryPct, "%"],
    ["distribution", "anterior_contact_area_mm2", "Anterior contact area", m.anteriorContactAreaMm2, "mm2"],
    ["distribution", "posterior_contact_area_mm2", "Posterior contact area", m.posteriorContactAreaMm2, "mm2"],
  ];
  return buildCsv(["group", "id", "label", "value", "unit"], rows);
}

export function buildOcclusionReportJson(result, inputs) {
  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputs,
    parameters: result.settings,
    results: {
      metrics: result.metrics,
      sliceCounts: result.sliceCounts,
      warnings: result.warnings,
    },
  });
}
