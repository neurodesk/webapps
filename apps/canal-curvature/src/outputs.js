// CSV, annotated PNG, and JSON provenance output builders for Canal Curvature.
import {
  baseStem,
  buildMetricsCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { APP } from "./config.js";

export function buildMetricsCsvText(analysis, landmarkReview = null) {
  const rows = landmarkReview?.hasUntouched
    ? [
        ...analysis.measures,
        {
          id: "landmark_review",
          label: "Landmark review status",
          group: "Provenance",
          value: null,
          unit: "",
          valuePx: null,
          status: landmarkReview.status,
          citation: landmarkReview.warning,
        },
      ]
    : analysis.measures;
  return buildMetricsCsv(rows, { decimals: 3 });
}

export function buildProvenanceObject(analysis, { inputName, settings, landmarkReview = null }) {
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
  const jsonText = `${JSON.stringify(record, null, 2)}\n`;

  const metricsFile = new File([csvText], `${stem}_canal_curvature.csv`, {
    type: "text/csv",
  });
  const annotatedFile = new File([annotatedPngBytes], `${stem}_annotated.png`, {
    type: "image/png",
  });
  const provenanceFile = new File([jsonText], `${stem}_provenance.json`, {
    type: "application/json",
  });

  return {
    record,
    files: {
      metrics: {
        description: "Canal curvature metrics (CSV)",
        file: metricsFile,
      },
      annotated: {
        description: "Annotated radiograph (PNG)",
        file: annotatedFile,
      },
      provenance: {
        description: "Provenance report (JSON)",
        file: provenanceFile,
      },
    },
  };
}
