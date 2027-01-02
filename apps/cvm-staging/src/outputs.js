// Frozen-snapshot output artifact serializers for CVM Staging:
//   - cvm-staging-tracing.png (annotated C2–C4 overlay with CS stage badge & concavity ticks)
//   - cvm-staging-report.json (CS stage, rule trace, ambiguous flag, clinician override,
//     C2–C4 morphometrics, Mito CVBA + sex disclaimer, provenance)
//   - cvm-staging-metrics.csv (tabular C2–C4 morphometrics & Mito CVBA)
import {
  appendLandmarkReviewMeasure,
  buildCsv,
  buildDentalOutputs,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import {
  buildLandmarkReviewRecord,
  buildLandmarksPayload,
} from "@neurodesk/dental-core/landmarks";
import { APP, LANDMARK_DEFS } from "./config.js";

function serializeLandmarks(landmarks, calibration) {
  const base = buildLandmarksPayload({
    app: APP.id,
    version: APP.version,
    disclaimer: APP.disclaimer,
    calibration,
    landmarks,
    landmarkDefs: LANDMARK_DEFS,
  }).landmarks;
  return Object.fromEntries(
    LANDMARK_DEFS.filter((def) => base[def.id]).map((def) => [
      def.id,
      { ...base[def.id], vertebra: def.vertebra },
    ]),
  );
}

export function buildMetricsCsv(analysis, landmarkReview = null) {
  const headers = ["id", "label", "group", "value", "unit", "value_px", "status", "citation"];
  const rows = appendLandmarkReviewMeasure(analysis.measures, landmarkReview).map((m) => [
    m.id,
    m.label,
    m.group || "",
    Number.isFinite(m.value) ? Number(m.value.toFixed(3)) : "",
    m.unit || "",
    Number.isFinite(m.valuePx) ? Number(m.valuePx.toFixed(2)) : "",
    m.status || "",
    m.citation || "",
  ]);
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
  const reviewRecord = buildLandmarkReviewRecord(landmarkReview);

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
      ...(reviewRecord ? { landmarkReview: reviewRecord } : {}),
      thresholds: analysis.thresholds,
      staging: analysis.staging,
      vertebrae: analysis.vertebrae,
      mitoCvba: analysis.mitoCvba,
      measures: analysis.measures,
    },
    warnings: analysis.warnings,
  });

  const { files } = buildDentalOutputs([
    { role: "tracing", description: "Annotated CVM tracing (PNG)", filename: "cvm-staging-tracing.png", kind: "png", content: tracingPngBytes },
    { role: "provenance", description: "CVM staging report (JSON)", filename: "cvm-staging-report.json", kind: "json", content: record },
    { role: "metrics", description: "CVM morphometrics (CSV)", filename: "cvm-staging-metrics.csv", kind: "csv", content: csvText },
  ]);

  return { record, csvText, files };
}
