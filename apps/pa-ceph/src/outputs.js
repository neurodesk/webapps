// Frozen snapshot output serializers for PA Ceph:
// pa-ceph-tracing.png, pa-ceph-report.json, and pa-ceph-measurements.csv.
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

export function buildLandmarksSnapshot(landmarks, calibration) {
  return buildLandmarksPayload({
    app: APP.id,
    version: APP.version,
    disclaimer: APP.disclaimer,
    calibration,
    landmarks,
    landmarkDefs: LANDMARK_DEFS,
  }).landmarks;
}

export function buildMeasurementsCsv(measures, { decimals = 3, landmarkReview = null } = {}) {
  const headers = [
    "id",
    "label",
    "group",
    "value",
    "unit",
    "value_px",
    "status",
    "note",
    "citation",
  ];
  const rows = appendLandmarkReviewMeasure(measures, landmarkReview).map((m) => [
    m.id,
    m.label,
    m.group || "",
    Number.isFinite(m.value) ? Number(m.value.toFixed(decimals)) : "",
    m.unit || "",
    Number.isFinite(m.valuePx) ? Number(m.valuePx.toFixed(2)) : "",
    m.status || "",
    m.note || "",
    m.citation || "",
  ]);
  return buildCsv(headers, rows);
}

export function buildOutputFiles(
  analysis,
  {
    inputName,
    exposure,
    width,
    height,
    format = "png",
    landmarks,
    landmarkReview = null,
    settings,
    annotatedPngBytes,
  },
) {
  const csvText = buildMeasurementsCsv(analysis.measures, { decimals: 3, landmarkReview });
  const landmarksPayload = buildLandmarksSnapshot(landmarks, analysis.calibration);
  const reviewRecord = buildLandmarkReviewRecord(landmarkReview);

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: width,
    imageHeight: height,
    calibration: analysis.calibration,
    notation: "pa-cephalometric",
    parameters: {
      ...(exposure
        ? {
            source: exposure.source,
            sha256: exposure.files[0].sha256,
            ...(exposure.id === "halle-skull-pa" ? { scalePlane: "scanner isocenter" } : {}),
          }
        : {}),
      msrMode: settings.msrMode,
      viewerLeftIsPatientRight: settings.viewerLeftIsPatientRight,
      calibrationMode: settings.calibrationMode,
      pixelsPerMm: settings.pixelsPerMm,
      knownMm: settings.knownMm,
      rulerP1: settings.rulerP1,
      rulerP2: settings.rulerP2,
    },
    landmarks: landmarksPayload,
    results: {
      format,
      calibrated: analysis.calibrated,
      msrMode: analysis.msrMode,
      viewerLeftIsPatientRight: analysis.viewerLeftIsPatientRight,
      linearUnit: analysis.linearUnit,
      areaUnit: analysis.areaUnit,
      landmarkCount: analysis.landmarkCount,
      totalLandmarks: analysis.totalLandmarks,
      ...(reviewRecord ? { landmarkReview: reviewRecord } : {}),
      summary: analysis.summary,
      triangles: analysis.triangles,
      cants: analysis.cants,
      midline: analysis.midline,
      ricketts: analysis.ricketts,
      measures: analysis.measures,
    },
    warnings: analysis.warnings,
  });

  const { files } = buildDentalOutputs([
    { role: "tracing", description: "Annotated PA tracing (PNG)", filename: "pa-ceph-tracing.png", kind: "png", content: annotatedPngBytes },
    { role: "provenance", description: "PA asymmetry report (JSON)", filename: "pa-ceph-report.json", kind: "json", content: record },
    { role: "measurements", description: "PA measurements table (CSV)", filename: "pa-ceph-measurements.csv", kind: "csv", content: csvText },
  ]);

  return { record, csvText, landmarksPayload, files };
}
