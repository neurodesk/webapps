// Output artifact serializers for Soft Profile:
//   - soft-profile-tracing.png
//   - soft-profile-report.json
//   - soft-profile-measurements.csv
import {
  buildCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { isCalibrated, pxToMm } from "@neurodesk/dental-core/calibration";
import { APP, LANDMARK_DEFS } from "./config.js";

export function buildLandmarksExport(landmarks, calibration) {
  const calibrated = isCalibrated(calibration);
  const entries = {};
  for (const def of LANDMARK_DEFS) {
    const pt = landmarks?.[def.id];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    entries[def.id] = {
      symbol: def.symbol,
      name: def.name,
      group: def.group,
      optional: def.optional,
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
  return entries;
}

export function buildMeasurementsCsv(measures, { decimals = 2, landmarkReview = null } = {}) {
  const headers = [
    "id",
    "label",
    "group",
    "value",
    "unit",
    "value_px",
    "norm",
    "sd",
    "z_score",
    "status",
    "citation",
  ];
  const rows = measures.map((m) => [
    m.id,
    m.label,
    m.group || "",
    Number.isFinite(m.value) ? Number(m.value.toFixed(decimals)) : "",
    m.unit || "",
    Number.isFinite(m.valuePx) ? Number(m.valuePx.toFixed(2)) : "",
    m.norm !== null && m.norm !== undefined ? m.norm : "",
    m.sd !== null && m.sd !== undefined ? m.sd : "",
    Number.isFinite(m.zScore) ? Number(m.zScore.toFixed(2)) : "",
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
  const csvText = buildMeasurementsCsv(analysis.measures, { decimals: 2, landmarkReview });
  const landmarksExport = buildLandmarksExport(landmarks, analysis.calibration);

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
      summary: analysis.summary,
      measures: analysis.measures,
    },
    warnings: analysis.warnings,
  });

  const tracingFile = new File(
    [tracingPngBytes ?? new Uint8Array()],
    "soft-profile-tracing.png",
    { type: "image/png" },
  );
  const reportFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    "soft-profile-report.json",
    { type: "application/json" },
  );
  const measurementsFile = new File(
    [csvText],
    "soft-profile-measurements.csv",
    { type: "text/csv;charset=utf-8" },
  );

  return {
    record,
    csvText,
    files: {
      tracing: {
        description: "Annotated soft-profile tracing (PNG)",
        file: tracingFile,
      },
      provenance: {
        description: "Soft-profile report & provenance (JSON)",
        file: reportFile,
      },
      measurements: {
        description: "Soft-profile measurements (CSV)",
        file: measurementsFile,
      },
    },
  };
}
