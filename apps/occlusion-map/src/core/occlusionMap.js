// Pure 3D occlusal contact & interocclusal clearance heatmap engine:
// - BVH exact closest-point signed distance field with Bærentzen & Aanæs pseudo-normals
// - Open-mesh border exclusion & max-distance overlap gating (eliminates false edge penetration)
// - Exact sub-triangle clipped contact, near-contact, interpenetration, L/R bilateral, and A/P areas
// - Explicit RAS coordinate convention (+X patient right, +Y anterior, +Z superior) with flip option
// - Mesh winding validation and colored/scalar 3D PLY, CSV metrics, and JSON provenance builders

import {
  asymmetryIndexPercent,
  buildCsv,
  buildProvenanceReport,
  checkMeshOrientation,
  computeMeshSignedDistances,
  DENTAL_DISCLAIMER,
  encodeAsciiPly,
  scalarsToVertexColors,
} from "@neurodesk/dental-core";
import { APP, readOcclusionSettings } from "../config.js";

export function computeOcclusionMap({ upperMesh, lowerMesh, settings = {}, onProgress = null }) {
  if (!upperMesh || !lowerMesh) {
    throw new Error("Both articulated upper and lower 3D arch scans are required.");
  }
  const cfg = readOcclusionSettings(settings);
  const primaryMesh = cfg.targetArch === "upper" ? upperMesh : lowerMesh;
  const opposingMesh = cfg.targetArch === "upper" ? lowerMesh : upperMesh;
  const maxDistanceMm = Math.max(cfg.displayMaxMm, cfg.nearThresholdMm, 2.0);

  const primaryOrient = checkMeshOrientation(primaryMesh);
  const opposingOrient = checkMeshOrientation(opposingMesh);

  const dist = computeMeshSignedDistances(primaryMesh, opposingMesh, {
    contactThresholdMm: cfg.contactThresholdMm,
    nearThresholdMm: cfg.nearThresholdMm,
    maxDistanceMm,
    excludeBoundary: true,
    xAxisConvention: cfg.xAxisConvention,
    onProgress,
  });

  const vertexColors = scalarsToVertexColors(dist.signedDistances, 0, cfg.displayMaxMm, "clearance");
  const coloredPlyBytes = encodeAsciiPly(primaryMesh, {
    vertexColors,
    scalars: dist.signedDistances,
    scalarName: "clearance_mm",
    comment: "NeuroDesk Occlusion Map signed interocclusal clearance (mm; unmatched = 0)",
  });

  const bilateralAsymPct = dist.contactAreaMm2 > 1e-6
    ? Math.abs(asymmetryIndexPercent(dist.rightContactAreaMm2, dist.leftContactAreaMm2))
    : 0;

  const warnings = [];
  if (!primaryOrient.hasConsistentWinding || !opposingOrient.hasConsistentWinding) {
    warnings.push("Inconsistent triangle winding detected on input mesh; signed clearance direction may be unreliable.");
  }
  if (primaryOrient.isOutwardClosed === false || opposingOrient.isOutwardClosed === false) {
    warnings.push("Inverted closed mesh orientation detected (negative signed volume); signs may be inverted.");
  }
  if (dist.matchedVertexCount === 0) {
    warnings.push(`No overlapping interior surface points found within ${maxDistanceMm.toFixed(1)} mm of opposing arch.`);
  } else {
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
  }

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    settings: { ...cfg, maxDistanceMm },
    primaryMesh,
    opposingMesh,
    vertexColors,
    signedDistances: dist.signedDistances,
    validMask: dist.validMask,
    coloredPlyBytes,
    metrics: {
      minClearanceMm: dist.minSignedMm !== null ? Number(dist.minSignedMm.toFixed(4)) : null,
      minClearanceUm: dist.minSignedMm !== null ? Number((dist.minSignedMm * 1000).toFixed(1)) : null,
      meanClearanceMm: dist.meanSignedMm !== null ? Number(dist.meanSignedMm.toFixed(3)) : null,
      matchedFractionPct: Number((dist.matchedFraction * 100).toFixed(1)),
      contactAreaMm2: Number(dist.contactAreaMm2.toFixed(2)),
      nearContactAreaMm2: Number(dist.nearAreaMm2.toFixed(2)),
      penetrationAreaMm2: Number(dist.penetrationAreaMm2.toFixed(2)),
      rightContactAreaMm2: Number(dist.rightContactAreaMm2.toFixed(2)),
      leftContactAreaMm2: Number(dist.leftContactAreaMm2.toFixed(2)),
      rightBalancePct: Number(dist.bilateralBalancePct.rightPct.toFixed(1)),
      leftBalancePct: Number(dist.bilateralBalancePct.leftPct.toFixed(1)),
      bilateralAsymmetryPct: Number(bilateralAsymPct.toFixed(1)),
      anteriorContactAreaMm2: Number(dist.anteriorContactAreaMm2.toFixed(2)),
      posteriorContactAreaMm2: Number(dist.posteriorContactAreaMm2.toFixed(2)),
    },
    warnings,
  };
}

export function buildOcclusionCsv(result) {
  const m = result.metrics;
  const rows = [
    ["clearance", "min_clearance_mm", "Minimum interocclusal clearance", m.minClearanceMm ?? "", "mm"],
    ["clearance", "min_clearance_um", "Minimum interocclusal clearance", m.minClearanceUm ?? "", "um"],
    ["clearance", "mean_clearance_mm", "Mean matched surface clearance", m.meanClearanceMm ?? "", "mm"],
    ["overlap", "matched_fraction_pct", "Matched interior surface fraction", m.matchedFractionPct, "%"],
    ["contact", "contact_area_mm2", `Contact area (<= ${result.settings.contactThresholdMm} mm)`, m.contactAreaMm2, "mm2"],
    ["contact", "near_contact_area_mm2", `Near-contact area (<= ${result.settings.nearThresholdMm} mm)`, m.nearContactAreaMm2, "mm2"],
    ["contact", "penetration_area_mm2", "Interpenetration area (< 0 mm within overlap)", m.penetrationAreaMm2, "mm2"],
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
      warnings: result.warnings,
    },
  });
}
