// Output artifact serializers for Ceph Tracer:
// metrics CSV, landmarks JSON, annotated PNG, and provenance JSON.
import {
  appendLandmarkReviewMeasure,
  baseStem,
  buildDentalOutputs,
  buildMetricsCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import {
  buildLandmarkReviewRecord,
  buildLandmarksPayload as sharedLandmarksPayload,
} from "@neurodesk/dental-core/landmarks";
import { APP, LANDMARK_DEFS } from "./config.js";

export function buildLandmarksPayload(
  landmarks,
  analysis,
  { inputName, width, height, landmarkReview = null },
) {
  return sharedLandmarksPayload({
    schema: "neurodesk-ceph-landmarks-v1",
    app: APP.id,
    version: APP.version,
    disclaimer: APP.disclaimer,
    inputName,
    width,
    height,
    calibration: analysis.calibration,
    landmarks,
    landmarkDefs: LANDMARK_DEFS,
    landmarkReview,
  });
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
    annotatedPngBytes,
  },
) {
  const stem = baseStem(inputName);
  const csvText = buildMetricsCsv(
    appendLandmarkReviewMeasure(analysis.measures, landmarkReview),
    { decimals: 2 },
  );
  const landmarksPayload = buildLandmarksPayload(landmarks, analysis, {
    inputName,
    width,
    height,
    landmarkReview,
  });
  const reviewRecord = buildLandmarkReviewRecord(landmarkReview);

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: width,
    imageHeight: height,
    calibration: analysis.calibration,
    notation: "cephalometric",
    parameters: {
      preset: settings.preset,
      pixelsPerMm: settings.pixelsPerMm,
      knownMm: settings.knownMm,
      rulerP1: settings.rulerP1,
      rulerP2: settings.rulerP2,
    },
    landmarks: landmarksPayload.landmarks,
    results: {
      format,
      preset: analysis.preset,
      calibrated: analysis.calibrated,
      facing: analysis.facing,
      landmarkCount: analysis.landmarkCount,
      totalLandmarks: analysis.totalLandmarks,
      ...(reviewRecord ? { landmarkReview: reviewRecord } : {}),
      summary: analysis.summary,
      measures: analysis.measures,
      allMeasures: analysis.allMeasures,
    },
    warnings: analysis.warnings,
  });

  const { files } = buildDentalOutputs([
    { role: "metrics", description: "Cephalometric metrics (CSV)", filename: `${stem}_ceph_metrics.csv`, kind: "csv", content: csvText },
    { role: "landmarks", description: "Traced landmarks (JSON)", filename: `${stem}_landmarks.json`, kind: "json", content: landmarksPayload },
    { role: "annotated", description: "Annotated cephalogram (PNG)", filename: `${stem}_annotated.png`, kind: "png", content: annotatedPngBytes },
    { role: "provenance", description: "Provenance report (JSON)", filename: `${stem}_provenance.json`, kind: "json", content: record },
  ]);

  return { record, landmarksPayload, csvText, files };
}
