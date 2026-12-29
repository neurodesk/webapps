// Frozen-snapshot output artifact serializers for CVM Staging:
//   - cvm-staging-tracing.png (annotated C2–C4 overlay with CS stage badge & concavity ticks)
//   - cvm-staging-report.json (CS stage, rule trace, ambiguous flag, clinician override,
//     C2–C4 morphometrics, Mito CVBA + sex disclaimer, provenance)
//   - cvm-staging-metrics.csv (tabular C2–C4 morphometrics & Mito CVBA)
import { buildCsv, buildProvenanceReport } from "@neurodesk/dental-core/report";
import { isCalibrated, pxToMm } from "@neurodesk/dental-core/calibration";
import { APP, LANDMARK_DEFS } from "./config.js";

function serializeLandmarks(landmarks, calibration) {
  const calibrated = isCalibrated(calibration);
  const out = {};
  for (const def of LANDMARK_DEFS) {
    const pt = landmarks?.[def.id];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    out[def.id] = {
      name: def.name,
      vertebra: def.vertebra,
      xPx: Number(pt.x.toFixed(2)),
      yPx: Number(pt.y.toFixed(2)),
      ...(calibrated
        ? {
            xMm: Number(pxToMm(pt.x, calibration).toFixed(3)),
            yMm: Number(pxToMm(pt.y, calibration).toFixed(3)),
          }
        : {}),
    };
  }
  return out;
}

export function buildMetricsCsv(analysis, landmarkReview = null) {
  const headers = ["id", "label", "group", "value", "unit", "value_px", "status", "citation"];
  const rows = analysis.measures.map((m) => [
    m.id,
    m.label,
    m.group || "",
    Number.isFinite(m.value) ? Number(m.value.toFixed(3)) : "",
    m.unit || "",
    Number.isFinite(m.valuePx) ? Number(m.valuePx.toFixed(2)) : "",
    m.status || "",
    m.citation || "",
  ]);
  if (landmarkReview?.hasUntouched) {
    rows.push([
      "landmark_review",
      "Landmark review status",
      "Provenance",
      "",
      "",
      "",
      landmarkReview.status,
      landmarkReview.warning,
    ]);
  }
  return buildCsv(headers, rows);
}

export function buildOutputFiles(
  analysis,
  {
    inputName,
    width,
    height,
    format = "png",
    landmarks,
    landmarkReview = null,
    settings,
    tracingPngBytes,
  },
) {
  const serializedLandmarks = serializeLandmarks(landmarks, analysis.calibration);
  const csvText = buildMetricsCsv(analysis, landmarkReview);

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: width,
    imageHeight: height,
    calibration: analysis.calibration,
    notation: "cvm-baccetti-2005",
    parameters: {
      patientSex: settings.patientSex,
      clinicianStage: settings.clinicianStage,
      concavityThresholdMm: settings.concavityThresholdMm,
      concavityThresholdPct: settings.concavityThresholdPct,
      pixelsPerMm: settings.pixelsPerMm,
      knownMm: settings.knownMm,
      rulerP1: settings.rulerP1,
      rulerP2: settings.rulerP2,
    },
    landmarks: serializedLandmarks,
    results: {
      format,
      calibrated: analysis.calibrated,
      facing: analysis.facing,
      landmarkCount: analysis.landmarkCount,
      totalLandmarks: analysis.totalLandmarks,
      ...(landmarkReview
        ? {
            landmarkReview: {
              status: landmarkReview.status,
              placedCount: landmarkReview.placedCount,
              totalCount: landmarkReview.totalCount,
              untouchedLandmarks: [...landmarkReview.untouchedLandmarks],
            },
          }
        : {}),
      thresholds: analysis.thresholds,
      staging: analysis.staging,
      vertebrae: analysis.vertebrae,
      mitoCvba: analysis.mitoCvba,
      measures: analysis.measures,
    },
    warnings: analysis.warnings,
  });

  const tracingFile = new File(
    [tracingPngBytes ?? new Uint8Array()],
    "cvm-staging-tracing.png",
    { type: "image/png" },
  );
  const reportFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    "cvm-staging-report.json",
    { type: "application/json" },
  );
  const metricsFile = new File(
    [csvText],
    "cvm-staging-metrics.csv",
    { type: "text/csv;charset=utf-8" },
  );

  return {
    record,
    csvText,
    files: {
      tracing: {
        description: "Annotated CVM tracing (PNG)",
        file: tracingFile,
      },
      provenance: {
        description: "CVM staging report (JSON)",
        file: reportFile,
      },
      metrics: {
        description: "CVM morphometrics (CSV)",
        file: metricsFile,
      },
    },
  };
}
