// Output artifact serializers for Ceph Tracer:
// metrics CSV, landmarks JSON, annotated PNG, and provenance JSON.
import {
  baseStem,
  buildMetricsCsv,
  buildProvenanceReport,
} from "@neurodesk/dental-core/report";
import { isCalibrated, pxToMm } from "@neurodesk/dental-core/calibration";
import { APP, LANDMARK_DEFS } from "./config.js";

export function buildLandmarksPayload(landmarks, analysis, { inputName, width, height }) {
  const cal = analysis.calibration;
  const calibrated = isCalibrated(cal);
  const entries = {};
  for (const def of LANDMARK_DEFS) {
    const pt = landmarks?.[def.id];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    entries[def.id] = {
      name: def.name,
      group: def.group,
      xPx: Number(pt.x.toFixed(2)),
      yPx: Number(pt.y.toFixed(2)),
      ...(calibrated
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
    settings,
    annotatedPngBytes,
  },
) {
  const stem = baseStem(inputName);
  const csvText = buildMetricsCsv(analysis.measures, { decimals: 2 });
  const landmarksPayload = buildLandmarksPayload(landmarks, analysis, {
    inputName,
    width,
    height,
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
