// Output artifact serializers for Soft Profile:
//   - soft-profile-tracing.png
//   - soft-profile-report.json
//   - soft-profile-measurements.csv
import {
  appendLandmarkReviewMeasure,
  buildDentalOutputs,
  buildMetricsCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import {
  buildLandmarkReviewRecord,
  buildLandmarksPayload,
} from "@neurodesk/dental-core/landmarks";
import { APP, LANDMARK_DEFS } from "./config.js";

export function buildLandmarksExport(landmarks, calibration) {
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
      { symbol: def.symbol, ...base[def.id], optional: def.optional },
    ]),
  );
}

export function buildMeasurementsCsv(measures, { decimals = 2, landmarkReview = null } = {}) {
  return buildMetricsCsv(appendLandmarkReviewMeasure(measures, landmarkReview), { decimals });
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
  const csvText = buildMeasurementsCsv(analysis.measures, { decimals: 2, landmarkReview });
  const landmarksExport = buildLandmarksExport(landmarks, analysis.calibration);
  const reviewRecord = buildLandmarkReviewRecord(landmarkReview);

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: width,
    imageHeight: height,
    calibration: analysis.calibration,
    notation: "soft-tissue-cephalometric",
    parameters: {
      pixelsPerMm: settings.pixelsPerMm,
      knownMm: settings.knownMm,
      rulerP1: settings.rulerP1,
      rulerP2: settings.rulerP2,
      omitSkeletal: settings.omitSkeletal,
    },
    landmarks: landmarksExport,
    results: {
      format,
      calibrated: analysis.calibrated,
      facing: analysis.facing,
      merrifieldTangentLip: analysis.merrifieldTangentLip,
      hasFrankfort: analysis.hasFrankfort,
      landmarkCount: analysis.landmarkCount,
      softTissueCount: analysis.softTissueCount,
      skeletalCount: analysis.skeletalCount,
      totalLandmarks: analysis.totalLandmarks,
      ...(reviewRecord ? { landmarkReview: reviewRecord } : {}),
      summary: analysis.summary,
      measures: analysis.measures,
    },
    warnings: analysis.warnings,
  });

  const { files } = buildDentalOutputs([
    { role: "tracing", description: "Annotated soft-profile tracing (PNG)", filename: "soft-profile-tracing.png", kind: "png", content: tracingPngBytes },
    { role: "provenance", description: "Soft-profile report & provenance (JSON)", filename: "soft-profile-report.json", kind: "json", content: record },
    { role: "measurements", description: "Soft-profile measurements (CSV)", filename: "soft-profile-measurements.csv", kind: "csv", content: csvText },
  ]);

  return { record, csvText, files };
}
