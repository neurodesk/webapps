// Frozen-snapshot output serializers for Third Molar Risk:
// 1. Annotated multi-panel PNG (`third-molar-risk.png`)
// 2. Structured risk report CSV (`third-molar-risk.csv`)
// 3. Structured risk & provenance JSON (`third-molar-risk.json`)
import { buildCsv, buildProvenanceReport } from "@neurodesk/dental-core/report";
import { APP, POINT_LANDMARK_DEFS } from "./config.js";

function roundNum(val, decimals = 3) {
  return Number.isFinite(val) ? Number(val.toFixed(decimals)) : null;
}

export function buildRiskCsv(analysis) {
  const headers = ["section", "id", "label", "value", "unit", "status", "citation"];
  const rows = [];

  for (const m of analysis.measures) {
    rows.push([
      "metric",
      m.id,
      m.label,
      Number.isFinite(m.value) ? Number(m.value.toFixed(3)) : "",
      m.unit || "",
      m.status || "",
      m.citation || "",
    ]);
  }

  for (const sign of analysis.roodShehab.signs) {
    rows.push([
      "rood_shehab",
      sign.id,
      sign.label,
      sign.status || (sign.present ? "Present" : "Not marked"),
      "finding",
      sign.category,
      "Rood & Shehab (1990)",
    ]);
  }

  return buildCsv(headers, rows);
}

export function buildOutputFiles(
  analysis,
  {
    inputName,
    dims,
    spacing,
    affineSource,
    windowWidth,
    windowCenter,
    annotatedPngBytes,
  },
) {
  const csvText = buildRiskCsv(analysis);

  const landmarksExport = {};
  for (const def of POINT_LANDMARK_DEFS) {
    const pt = analysis.landmarks[def.id];
    landmarksExport[def.id] = {
      short: def.short,
      name: def.name,
      xMm: roundNum(pt[0], 3),
      yMm: roundNum(pt[1], 3),
      zMm: roundNum(pt[2], 3),
    };
  }
  landmarksExport.canalPointsMm = analysis.landmarks.canalPointsMm.map((pt) => [
    roundNum(pt[0], 3),
    roundNum(pt[1], 3),
    roundNum(pt[2], 3),
  ]);

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: dims[0],
    imageHeight: dims[1],
    calibration: {
      kind: `nifti-${affineSource || "affine"}`,
      pixelsPerMm: spacing[0] > 0 ? roundNum(1 / spacing[0], 4) : null,
      voxelSpacingMm: spacing.map((s) => roundNum(s, 4)),
      dims,
    },
    notation: "fdi",
    parameters: {
      toothFdi: analysis.toothFdi,
      canalRadiusMm: analysis.canal.canalRadiusMm,
      roodSignIds: analysis.roodShehab.positiveIds,
      windowWidth,
      windowCenter,
    },
    landmarks: landmarksExport,
    results: {
      toothFdi: analysis.toothFdi,
      winter: {
        angleDeg: roundNum(analysis.winter.angleDeg, 2),
        classification: analysis.winter.classification,
        rangeLabel: analysis.winter.rangeLabel,
      },
      pellGregory: {
        level: analysis.pellGregory.level,
        levelDescription: analysis.pellGregory.levelDescription,
        depthBelowOcclusalMm: roundNum(analysis.pellGregory.depthBelowOcclusalMm, 3),
        heightAboveCejMm: roundNum(analysis.pellGregory.heightAboveCejMm, 3),
        ramusClass: analysis.pellGregory.ramusClass,
        classDescription: analysis.pellGregory.classDescription,
        retromolarSpaceMm: roundNum(analysis.pellGregory.retromolarSpaceMm, 3),
        m3CrownWidthMm: roundNum(analysis.pellGregory.m3CrownWidthMm, 3),
        ganssRatio: roundNum(analysis.pellGregory.ganssRatio, 3),
        ganssPrognosis: analysis.pellGregory.ganssPrognosis,
        code: analysis.pellGregory.code,
      },
      canal: {
        centerlineDistanceMm: roundNum(analysis.canal.centerlineDistanceMm, 3),
        wallClearanceMm: roundNum(analysis.canal.wallClearanceMm, 3),
        canalRadiusMm: roundNum(analysis.canal.canalRadiusMm, 3),
        closestCanalPointMm: analysis.canal.closestCanalPointMm.map((v) => roundNum(v, 3)),
        buccalOffsetMm: roundNum(analysis.canal.buccalOffsetMm, 3),
        superiorOffsetMm: roundNum(analysis.canal.superiorOffsetMm, 3),
        mesialOffsetMm: roundNum(analysis.canal.mesialOffsetMm, 3),
        canalPosition: analysis.canal.canalPosition,
        tantanapornkulClass: analysis.canal.tantanapornkulClass,
        proximityTier: analysis.canal.proximityTier,
      },
      roodShehab: analysis.roodShehab,
      measures: analysis.measures,
    },
    warnings: analysis.warnings || [],
  });

  const annotatedFile = new File(
    [annotatedPngBytes ?? new Uint8Array()],
    "third-molar-risk.png",
    { type: "image/png" },
  );
  const metricsFile = new File([csvText], "third-molar-risk.csv", {
    type: "text/csv;charset=utf-8",
  });
  const reportFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    "third-molar-risk.json",
    { type: "application/json" },
  );

  return {
    record,
    csvText,
    files: {
      annotated: {
        description: "Annotated M3/IAN 3-panel view (PNG)",
        file: annotatedFile,
      },
      metrics: {
        description: "Third molar assessment metrics (CSV)",
        file: metricsFile,
      },
      provenance: {
        description: "Structured assessment & provenance (JSON)",
        file: reportFile,
      },
    },
  };
}
