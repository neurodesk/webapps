// CSV, annotated PNG, and JSON provenance output builders for Canal Curvature.
import {
  appendLandmarkReviewMeasure,
  baseStem,
  buildDentalOutputs,
  buildMetricsCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { buildLandmarkReviewRecord } from "@neurodesk/dental-core/landmarks";
import { APP } from "./config.js";

export function buildMetricsCsvText(analysis, landmarkReview = null) {
  return buildMetricsCsv(
    appendLandmarkReviewMeasure(analysis.measures, landmarkReview),
    { decimals: 3 },
  );
}

export function buildProvenanceObject(analysis, { inputName, settings, landmarkReview = null }) {
  const reviewRecord = buildLandmarkReviewRecord(landmarkReview);
  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: analysis.imageWidth,
    imageHeight: analysis.imageHeight,
    calibration: analysis.calibration,
    notation: settings.notation,
    parameters: {
      knownFileLengthMm: settings.knownFileLengthMm,
      pixelsPerMm: settings.pixelsPerMm,
      notation: settings.notation,
      toothId: settings.toothId || null,
      toothFdi: settings.toothFdi ?? null,
    },
    landmarks: analysis.landmarks,
    results: {
      ...(reviewRecord ? { landmarkReview: reviewRecord } : {}),
      schneider: analysis.schneider,
      weine: analysis.weine,
      pruett: {
        isInfinite: analysis.pruett.isInfinite,
        radiusPx: analysis.pruett.radiusPx,
        radiusMm: analysis.pruett.radiusMm,
        center: analysis.pruett.center,
        sweepAngleDeg: analysis.pruett.sweepAngleDeg,
        leastSquares: analysis.pruett.leastSquares,
        citation: analysis.pruett.citation,
      },
      lengths: analysis.lengths,
    },
    warnings: analysis.warnings,
  });
}

export function buildOutputFiles(analysis, annotatedPngBytes, { inputName, settings, landmarkReview = null }) {
  const stem = baseStem(inputName || "periapical-radiograph");
  const csvText = buildMetricsCsvText(analysis, landmarkReview);
  const record = buildProvenanceObject(analysis, { inputName, settings, landmarkReview });

  const { files } = buildDentalOutputs([
    { role: "metrics", description: "Canal curvature metrics (CSV)", filename: `${stem}_canal_curvature.csv`, kind: "csv", content: csvText },
    { role: "annotated", description: "Annotated radiograph (PNG)", filename: `${stem}_annotated.png`, kind: "png", content: annotatedPngBytes },
    { role: "provenance", description: "Provenance report (JSON)", filename: `${stem}_provenance.json`, kind: "json", content: record },
  ]);

  return { record, files };
}
