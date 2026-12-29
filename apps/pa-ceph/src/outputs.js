// Frozen snapshot output serializers for PA Ceph:
// pa-ceph-tracing.png, pa-ceph-report.json, and pa-ceph-measurements.csv.
import { buildCsv, buildProvenanceReport } from "@neurodesk/dental-core/report";
import { isCalibrated, pxToMm } from "@neurodesk/dental-core/calibration";
import { APP, LANDMARK_DEFS } from "./config.js";

export function buildLandmarksSnapshot(landmarks, calibration) {
  const calibrated = isCalibrated(calibration);
  const entries = {};
  for (const def of LANDMARK_DEFS) {
    const pt = landmarks?.[def.id];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    entries[def.id] = {
      name: def.name,
      group: def.group,
      side: def.side,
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
  const rows = measures.map((m) => [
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
      "",
    ]);
  }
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
      triangles: analysis.triangles,
      cants: analysis.cants,
      midline: analysis.midline,
      ricketts: analysis.ricketts,
      measures: analysis.measures,
    },
    warnings: analysis.warnings,
  });

  const tracingFile = new File(
    [annotatedPngBytes ?? new Uint8Array()],
    "pa-ceph-tracing.png",
    { type: "image/png" },
  );
  const reportFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    "pa-ceph-report.json",
    { type: "application/json" },
  );
  const measurementsFile = new File([csvText], "pa-ceph-measurements.csv", {
    type: "text/csv;charset=utf-8",
  });

  return {
    record,
    csvText,
    landmarksPayload,
    files: {
      tracing: {
        description: "Annotated PA tracing (PNG)",
        file: tracingFile,
      },
      provenance: {
        description: "PA asymmetry report (JSON)",
        file: reportFile,
      },
      measurements: {
        description: "PA measurements table (CSV)",
        file: measurementsFile,
      },
    },
  };
}
