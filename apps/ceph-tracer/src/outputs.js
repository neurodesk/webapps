// Output artifact serializers for Ceph Tracer:
// metrics CSV, landmarks JSON, annotated PNG, and provenance JSON.
import {
  baseStem,
  buildMetricsCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { isCalibrated, pxToMm } from "@neurodesk/dental-core/calibration";
import { APP, LANDMARK_DEFS } from "./config.js";

export function buildLandmarksPayload(
  landmarks,
  analysis,
  { inputName, width, height, landmarkReview = null },
) {
  const cal = analysis.calibration;
  const calibrated = isCalibrated(cal);
  const isAnisotropic = Boolean(
    cal?.anisotropic
      && Number.isFinite(cal.rowMmPerPx)
      && Number.isFinite(cal.colMmPerPx),
  );
  const untouchedSet = new Set(landmarkReview?.untouchedLandmarks ?? []);
  const entries = {};
  for (const def of LANDMARK_DEFS) {
    const pt = landmarks?.[def.id];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    entries[def.id] = {
      name: def.name,
      group: def.group,
      xPx: Number(pt.x.toFixed(2)),
      yPx: Number(pt.y.toFixed(2)),
      ...(landmarkReview ? { reviewed: !untouchedSet.has(def.id) } : {}),
      ...(isAnisotropic
        ? {
            xMm: Number((pt.x * cal.colMmPerPx).toFixed(3)),
            yMm: Number((pt.y * cal.rowMmPerPx).toFixed(3)),
          }
        : calibrated
          ? {
              xMm: Number(pxToMm(pt.x, cal).toFixed(3)),
              yMm: Number(pxToMm(pt.y, cal).toFixed(3)),
            }
          : {}),
    };
  }
  return {
    schema: "neurodesk-ceph-landmarks-v1",
    app: APP.id,
    version: APP.version,
    disclaimer: APP.disclaimer,
    input: {
      name: inputName || "",
      width,
      height,
    },
    calibration: cal,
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
    landmarks: entries,
  };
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
  const csvMeasures = landmarkReview?.hasUntouched
    ? [
        ...analysis.measures,
        {
          id: "landmark_review",
          label: "Landmark review status",
          group: "Provenance",
          value: null,
          unit: "",
          valuePx: null,
          norm: null,
          sd: null,
          zScore: null,
          status: landmarkReview.status,
          citation: landmarkReview.warning,
        },
      ]
    : analysis.measures;
  const csvText = buildMetricsCsv(csvMeasures, { decimals: 2 });
  const landmarksPayload = buildLandmarksPayload(landmarks, analysis, {
    inputName,
    width,
    height,
    landmarkReview,
  });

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
      allMeasures: analysis.allMeasures,
    },
    warnings: analysis.warnings,
  });

  const metricsFile = new File([csvText], `${stem}_ceph_metrics.csv`, {
    type: "text/csv;charset=utf-8",
  });
  const landmarksFile = new File(
    [`${JSON.stringify(landmarksPayload, null, 2)}\n`],
    `${stem}_landmarks.json`,
    { type: "application/json" },
  );
  const annotatedFile = new File(
    [annotatedPngBytes ?? new Uint8Array()],
    `${stem}_annotated.png`,
    { type: "image/png" },
  );
  const provenanceFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    `${stem}_provenance.json`,
    { type: "application/json" },
  );

  return {
    record,
    landmarksPayload,
    csvText,
    files: {
      metrics: {
        description: "Cephalometric metrics (CSV)",
        file: metricsFile,
      },
      landmarks: {
        description: "Traced landmarks (JSON)",
        file: landmarksFile,
      },
      annotated: {
        description: "Annotated cephalogram (PNG)",
        file: annotatedFile,
      },
      provenance: {
        description: "Provenance report (JSON)",
        file: provenanceFile,
      },
    },
  };
}
