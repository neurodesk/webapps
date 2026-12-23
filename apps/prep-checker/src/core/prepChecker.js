// Pure 3D prosthodontic crown preparation analyzer:
// - Supports both mandibular (+Z occlusal) and maxillary (-Z occlusal) preparations in RAS
// - Explicit X/Y axis rotation for path-of-insertion draft analysis
// - Canonical-axis occlusal vs axial-wall segmentation so opposing-wall TOC stays invariant under tilt
// - Full-range negative-draft undercut detection down to -90 deg (excludes flat base cap ONLY on closed dies)
// - Optional opposing-antagonist occlusal reduction clearance with boundary-excluded BVH queries
// - Exports color-coded taper/undercut PLY, CSV metrics, and JSON provenance

import {
  buildCsv,
  buildMeshBvh,
  buildProvenanceReport,
  DENTAL_DISCLAIMER,
  encodeAsciiPly,
  queryClosestPoint,
  scalarsToVertexColors,
} from "@neurodesk/dental-core";
import { APP, readPrepSettings } from "../config.js";

const AXIAL_MAX_CANONICAL_DEG = 60;
const AXIAL_MIN_CANONICAL_DEG = -45;
const OCCLUSAL_MIN_CANONICAL_DEG = 45;
const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

/**
 * Rotate the canonical occlusal axis ([0,0,+1] mandibular or [0,0,-1] maxillary)
 * explicitly about X by `rotXDeg`, then about Y by `rotYDeg`: pAxis = Ry(rotY) * Rx(rotX) * baseAxis.
 */
export function computePathAxis(rotXDeg = 0, rotYDeg = 0, arch = "mandibular") {
  const sign = arch === "maxillary" ? -1 : 1;
  const rx = rotXDeg * DEG_TO_RAD;
  const ry = rotYDeg * DEG_TO_RAD;
  const sx = Math.sin(rx);
  const cx = Math.cos(rx);
  const sy = Math.sin(ry);
  const cy = Math.cos(ry);
  const ax = sign * sy * cx;
  const ay = -sign * sx;
  const az = sign * cy * cx;
  const len = Math.hypot(ax, ay, az) || 1;
  return [ax / len, ay / len, az / len];
}

/**
 * Inspect non-degenerate half-edge topology and outward normal orientation for both
 * watertight closed dies and open-bottom optical preparation shells.
 * Zero-area degenerate triangles produced by spatial vertex welding are excluded so
 * microscopic margin slivers do not trigger false flipped-edge warnings.
 */
export function assessPrepMeshOrientation(mesh) {
  const { vertices, indices, faceNormals, vertexCount, triangleCount, signedVolumeMm3, bounds } = mesh;
  const directed = new Map();
  const undirected = new Map();
  const center = bounds?.center || [0, 0, 0];

  let validTriangleCount = 0;
  let degenerateTriangleCount = 0;
  let outwardArea = 0;
  let totalArea = 0;

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 === i1 || i1 === i2 || i2 === i0) {
      degenerateTriangleCount++;
      continue;
    }

    const v0 = i0 * 3;
    const v1 = i1 * 3;
    const v2 = i2 * 3;
    const ax = vertices[v0];
    const ay = vertices[v0 + 1];
    const az = vertices[v0 + 2];
    const bx = vertices[v1];
    const by = vertices[v1 + 1];
    const bz = vertices[v1 + 2];
    const cx = vertices[v2];
    const cy = vertices[v2 + 1];
    const cz = vertices[v2 + 2];

    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const area = 0.5 * Math.hypot(nx, ny, nz);
    if (area < 1e-9) {
      degenerateTriangleCount++;
      continue;
    }

    validTriangleCount++;
    totalArea += area;

    const rdx = (ax + bx + cx) / 3 - center[0];
    const rdy = (ay + by + cy) / 3 - center[1];
    const rdz = (az + bz + cz) / 3 - center[2];
    const fnx = faceNormals[t * 3];
    const fny = faceNormals[t * 3 + 1];
    const fnz = faceNormals[t * 3 + 2];
    if (rdx * fnx + rdy * fny + rdz * fnz >= 0) {
      outwardArea += area;
    }

    const edges = [
      [i0, i1],
      [i1, i2],
      [i2, i0],
    ];
    for (const [u, v] of edges) {
      const dKey = u * vertexCount + v;
      directed.set(dKey, (directed.get(dKey) || 0) + 1);
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const uKey = lo * vertexCount + hi;
      undirected.set(uKey, (undirected.get(uKey) || 0) + 1);
    }
  }

  let boundaryEdgeCount = 0;
  let interiorEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  let flippedEdgeCount = 0;

  for (const [uKey, count] of undirected.entries()) {
    if (count === 1) {
      boundaryEdgeCount++;
    } else if (count === 2) {
      interiorEdgeCount++;
      const lo = Math.floor(uKey / vertexCount);
      const hi = uKey - lo * vertexCount;
      const fwd = directed.get(lo * vertexCount + hi) || 0;
      const rev = directed.get(hi * vertexCount + lo) || 0;
      if (fwd !== 1 || rev !== 1) {
        flippedEdgeCount++;
      }
    } else {
      nonManifoldEdgeCount++;
    }
  }

  const isClosed = boundaryEdgeCount === 0 && nonManifoldEdgeCount === 0 && validTriangleCount >= 4;
  const hasConsistentWinding = flippedEdgeCount === 0;
  const outwardAreaFraction = totalArea > 1e-9 ? outwardArea / totalArea : 0;
  let isOutward = null;
  if (hasConsistentWinding) {
    if (isClosed) {
      isOutward = signedVolumeMm3 > 0;
    } else if (validTriangleCount >= 4) {
      isOutward = outwardAreaFraction >= 0.5;
    }
  }

  return {
    isClosed,
    hasConsistentWinding,
    isOutward,
    isOutwardClosed: isClosed && hasConsistentWinding ? signedVolumeMm3 > 0 : null,
    outwardAreaFraction,
    boundaryEdgeCount,
    interiorEdgeCount,
    flippedEdgeCount,
    nonManifoldEdgeCount,
    degenerateTriangleCount,
  };
}

export function computeCrownPrepAnalysis({ prepMesh, opposingMesh = null, settings = {}, onProgress = null }) {
  if (!prepMesh) {
    throw new Error("A 3D prepared tooth mesh (STL, PLY, or OBJ) is required.");
  }
  const cfg = readPrepSettings(settings);
  const baseAxis = cfg.arch === "maxillary" ? [0, 0, -1] : [0, 0, 1];
  const pAxis = computePathAxis(cfg.pathTiltXDeg, cfg.pathTiltYDeg, cfg.arch);
  const center = prepMesh.bounds.center;
  const minZ = prepMesh.bounds.min[2];
  const maxZ = prepMesh.bounds.max[2];
  const prepHeight = maxZ - minZ;
  const baseCapTol = prepHeight > 1e-3 ? Math.min(0.15, prepHeight * 0.03) : -1;
  const mesialIsPositiveX = cfg.toothSide !== "right";

  const prepOrient = assessPrepMeshOrientation(prepMesh);
  const { vertices, indices, vertexNormals, faceNormals, vertexCount, triangleCount } = prepMesh;

  const vertexDraftDeg = new Float32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const dot =
      vertexNormals[i * 3] * pAxis[0] +
      vertexNormals[i * 3 + 1] * pAxis[1] +
      vertexNormals[i * 3 + 2] * pAxis[2];
    const clamped = Math.max(-1, Math.min(1, dot));
    vertexDraftDeg[i] = Math.asin(clamped) * RAD_TO_DEG;
  }

  let axialAreaMm2 = 0;
  let signedAxialWeightedSum = 0;
  let roiAreaMm2 = 0;
  let undercutAreaMm2 = 0;
  let worstUndercutDeg = 0;
  let occlusalAreaMm2 = 0;

  const quadrants = {
    buccal: { axialArea: 0, signedWeightedDeg: 0, undercutArea: 0 },
    lingual: { axialArea: 0, signedWeightedDeg: 0, undercutArea: 0 },
    mesial: { axialArea: 0, signedWeightedDeg: 0, undercutArea: 0 },
    distal: { axialArea: 0, signedWeightedDeg: 0, undercutArea: 0 },
  };

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const ax = vertices[i0]; const ay = vertices[i0 + 1]; const az = vertices[i0 + 2];
    const bx = vertices[i1]; const by = vertices[i1 + 1]; const bz = vertices[i1 + 2];
    const cx = vertices[i2]; const cy = vertices[i2 + 1]; const cz = vertices[i2 + 2];

    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const area = 0.5 * Math.hypot(nx, ny, nz);
    if (area < 1e-9) continue;

    const fnx = faceNormals[t * 3];
    const fny = faceNormals[t * 3 + 1];
    const fnz = faceNormals[t * 3 + 2];

    // Canonical tooth-axis projection classifies occlusal table vs axial walls independently of tilt
    const dotCanonical = Math.max(-1, Math.min(1, fnx * baseAxis[0] + fny * baseAxis[1] + fnz * baseAxis[2]));
    const canonicalDeg = Math.asin(dotCanonical) * RAD_TO_DEG;

    // Insertion-axis projection measures actual draft angle & undercuts along the chosen path
    const dotPath = Math.max(-1, Math.min(1, fnx * pAxis[0] + fny * pAxis[1] + fnz * pAxis[2]));
    const draftDeg = Math.asin(dotPath) * RAD_TO_DEG;

    const zMean = (az + bz + cz) / 3;
    // Exclude flat mounting base cap ONLY on watertight closed dies; open scans retain all overhangs
    const atBasePlane = cfg.arch === "maxillary"
      ? zMean >= maxZ - baseCapTol
      : zMean <= minZ + baseCapTol;
    const isClosedBaseCap = prepOrient.isClosed && baseCapTol > 0 && atBasePlane && dotCanonical <= -0.95;
    if (isClosedBaseCap) continue;

    roiAreaMm2 += area;

    const fx = (ax + bx + cx) / 3 - center[0];
    const fy = (ay + by + cy) / 3 - center[1];
    const qKey = Math.abs(fx) >= Math.abs(fy)
      ? ((mesialIsPositiveX ? fx >= 0 : fx <= 0) ? "mesial" : "distal")
      : (fy >= 0 ? "buccal" : "lingual");

    if (canonicalDeg >= OCCLUSAL_MIN_CANONICAL_DEG) {
      occlusalAreaMm2 += area;
    }

    // Undercut detection: retain ALL negative-draft overhangs down to -90 deg
    if (draftDeg < -0.5) {
      undercutAreaMm2 += area;
      quadrants[qKey].undercutArea += area;
      if (draftDeg < worstUndercutDeg) worstUndercutDeg = draftDeg;
    }

    // Axial-wall selection uses canonical tooth orientation so occlusal table never contaminates TOC
    if (canonicalDeg >= AXIAL_MIN_CANONICAL_DEG && canonicalDeg < AXIAL_MAX_CANONICAL_DEG) {
      axialAreaMm2 += area;
      signedAxialWeightedSum += draftDeg * area;
      quadrants[qKey].axialArea += area;
      quadrants[qKey].signedWeightedDeg += draftDeg * area;
    }
  }

  if (onProgress) onProgress(0.6);

  const qMean = (q) => (q.axialArea > 1e-6 ? q.signedWeightedDeg / q.axialArea : null);
  const buccalMean = qMean(quadrants.buccal);
  const lingualMean = qMean(quadrants.lingual);
  const mesialMean = qMean(quadrants.mesial);
  const distalMean = qMean(quadrants.distal);

  const buccolingualTocDeg = buccalMean !== null && lingualMean !== null ? buccalMean + lingualMean : null;
  const mesiodistalTocDeg = mesialMean !== null && distalMean !== null ? mesialMean + distalMean : null;

  const meanWallTaperDeg = axialAreaMm2 > 1e-6 ? signedAxialWeightedSum / axialAreaMm2 : 0;
  let totalOcclusalConvergenceDeg;
  if (buccolingualTocDeg !== null && mesiodistalTocDeg !== null) {
    totalOcclusalConvergenceDeg = 0.5 * (buccolingualTocDeg + mesiodistalTocDeg);
  } else if (buccolingualTocDeg !== null) {
    totalOcclusalConvergenceDeg = buccolingualTocDeg;
  } else if (mesiodistalTocDeg !== null) {
    totalOcclusalConvergenceDeg = mesiodistalTocDeg;
  } else {
    totalOcclusalConvergenceDeg = meanWallTaperDeg * 2;
  }

  const undercutDenom = Math.max(axialAreaMm2, roiAreaMm2);
  const undercutPct = undercutDenom > 1e-6 ? (undercutAreaMm2 / undercutDenom) * 100 : 0;

  let clearance = {
    evaluated: false,
    minClearanceMm: null,
    meanClearanceMm: null,
    insufficientReductionPct: null,
  };
  if (opposingMesh) {
    const oppBvh = buildMeshBvh(opposingMesh);
    const occSinMin = Math.sin(OCCLUSAL_MIN_CANONICAL_DEG * DEG_TO_RAD);
    let minClear = Infinity;
    let sumClear = 0;
    let countOcc = 0;
    let underClear = 0;
    for (let i = 0; i < vertexCount; i++) {
      const dotCan =
        vertexNormals[i * 3] * baseAxis[0] +
        vertexNormals[i * 3 + 1] * baseAxis[1] +
        vertexNormals[i * 3 + 2] * baseAxis[2];
      if (dotCan < occSinMin) continue;
      const hit = queryClosestPoint(oppBvh, [
        vertices[i * 3],
        vertices[i * 3 + 1],
        vertices[i * 3 + 2],
      ]);
      if (hit.isBoundary || hit.distance > 6.0) continue;
      countOcc++;
      sumClear += hit.signedDistance;
      if (hit.signedDistance < minClear) minClear = hit.signedDistance;
      if (hit.signedDistance < cfg.minClearanceMm) underClear++;
    }
    if (countOcc > 0) {
      clearance = {
        evaluated: true,
        minClearanceMm: Number(minClear.toFixed(3)),
        meanClearanceMm: Number((sumClear / countOcc).toFixed(3)),
        insufficientReductionPct: Number(((underClear / countOcc) * 100).toFixed(1)),
      };
    }
  }

  if (onProgress) onProgress(1);

  const tocInIdealRange =
    totalOcclusalConvergenceDeg >= cfg.idealTocMinDeg &&
    totalOcclusalConvergenceDeg <= cfg.idealTocMaxDeg;

  const warnings = [];
  if (!prepOrient.hasConsistentWinding || prepOrient.isOutward === false) {
    warnings.push("Preparation mesh winding appears inconsistent or inverted; draft angles may be reversed.");
  }
  if (undercutPct > 50) {
    warnings.push(
      `Over 50% of the preparation surface (${undercutPct.toFixed(1)}%) has negative draft; check whether Arch orientation (Mandibular +Z vs Maxillary -Z) is inverted.`,
    );
  } else if (undercutAreaMm2 > 0.25) {
    warnings.push(
      `Undercut detected along path of insertion: ${undercutAreaMm2.toFixed(2)} mm² (${undercutPct.toFixed(1)}% of ROI, worst ${worstUndercutDeg.toFixed(1)}°).`,
    );
  }
  if (!tocInIdealRange) {
    warnings.push(
      `Opposing-wall TOC estimate (${totalOcclusalConvergenceDeg.toFixed(1)}°) is outside the Goodacre et al. (2001) target range (${cfg.idealTocMinDeg}–${cfg.idealTocMaxDeg}°).`,
    );
  }
  if (clearance.evaluated && clearance.minClearanceMm < cfg.minClearanceMm) {
    warnings.push(
      `Minimum occlusal clearance (${clearance.minClearanceMm.toFixed(2)} mm) is below target reduction (${cfg.minClearanceMm.toFixed(2)} mm).`,
    );
  }

  const vertexColors = scalarsToVertexColors(vertexDraftDeg, -10, 25, "taper");
  const taperPlyBytes = encodeAsciiPly(prepMesh, {
    vertexColors,
    scalars: vertexDraftDeg,
    scalarName: "draft_deg",
    comment: "NeuroDesk Prep Checker axial wall draft angle (deg; negative = undercut)",
  });

  const quadrantSummary = Object.fromEntries(
    Object.entries(quadrants).map(([k, q]) => [
      k,
      {
        meanWallTaperDeg: q.axialArea > 1e-6 ? Number((q.signedWeightedDeg / q.axialArea).toFixed(2)) : null,
        undercutAreaMm2: Number(q.undercutArea.toFixed(2)),
      },
    ]),
  );

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    settings: cfg,
    pathAxis: pAxis.map((v) => Number(v.toFixed(4))),
    vertexDraftDeg,
    vertexColors,
    taperPlyBytes,
    metrics: {
      meanWallTaperDeg: Number(meanWallTaperDeg.toFixed(2)),
      buccolingualTocDeg: buccolingualTocDeg !== null ? Number(buccolingualTocDeg.toFixed(2)) : null,
      mesiodistalTocDeg: mesiodistalTocDeg !== null ? Number(mesiodistalTocDeg.toFixed(2)) : null,
      totalOcclusalConvergenceDeg: Number(totalOcclusalConvergenceDeg.toFixed(2)),
      tocInIdealRange,
      axialAreaMm2: Number(axialAreaMm2.toFixed(2)),
      occlusalAreaMm2: Number(occlusalAreaMm2.toFixed(2)),
      undercutAreaMm2: Number(undercutAreaMm2.toFixed(2)),
      undercutPct: Number(undercutPct.toFixed(1)),
      worstUndercutDeg: Number(worstUndercutDeg.toFixed(2)),
      hasUndercut: undercutAreaMm2 > 0.25,
    },
    quadrants: quadrantSummary,
    clearance,
    warnings,
  };
}

export function buildPrepCheckerCsv(result) {
  const m = result.metrics;
  const c = result.clearance;
  return buildCsv(
    ["group", "id", "label", "value", "unit", "reference"],
    [
      ["taper", "mean_wall_taper_deg", "Mean signed axial-wall taper", m.meanWallTaperDeg, "deg", "5-10 deg"],
      ["taper", "buccolingual_toc_deg", "Buccolingual opposing-wall TOC", m.buccolingualTocDeg ?? "", "deg", `${result.settings.idealTocMinDeg}-${result.settings.idealTocMaxDeg} deg`],
      ["taper", "mesiodistal_toc_deg", "Mesiodistal opposing-wall TOC", m.mesiodistalTocDeg ?? "", "deg", `${result.settings.idealTocMinDeg}-${result.settings.idealTocMaxDeg} deg`],
      ["taper", "total_occlusal_convergence_deg", "Mean opposing-wall TOC estimate", m.totalOcclusalConvergenceDeg, "deg", `${result.settings.idealTocMinDeg}-${result.settings.idealTocMaxDeg} deg`],
      ["undercut", "undercut_area_mm2", "Undercut surface area (draft < -0.5 deg)", m.undercutAreaMm2, "mm2", "0 mm2"],
      ["undercut", "undercut_pct", "Undercut share of preparation ROI", m.undercutPct, "%", "0%"],
      ["undercut", "worst_undercut_deg", "Most negative undercut angle", m.worstUndercutDeg, "deg", ">= 0 deg"],
      ["clearance", "min_occlusal_clearance_mm", "Minimum occlusal clearance", c.minClearanceMm ?? "", "mm", `>= ${result.settings.minClearanceMm} mm`],
      ["clearance", "mean_occlusal_clearance_mm", "Mean occlusal clearance", c.meanClearanceMm ?? "", "mm", `>= ${result.settings.minClearanceMm} mm`],
      ["clearance", "insufficient_reduction_pct", "Occlusal area below min clearance", c.insufficientReductionPct ?? "", "%", "0%"],
    ],
  );
}

export function buildPrepCheckerReportJson(result, inputs) {
  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputs,
    parameters: result.settings,
    results: {
      pathAxis: result.pathAxis,
      metrics: result.metrics,
      quadrants: result.quadrants,
      clearance: result.clearance,
      warnings: result.warnings,
    },
  });
}
