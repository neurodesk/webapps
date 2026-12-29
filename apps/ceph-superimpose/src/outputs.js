// Frozen-snapshot output artifact serializers for Ceph Superimpose:
// - ceph-superimpose-overlay.png (composite registered T1/T2 overlay with displacement vectors)
// - ceph-superimpose-report.json (rigid transform, Pancherz SO, angular deltas, vectors, provenance)
// - ceph-superimpose-pancherz.csv (Pancherz SO table, decomposition, angular deltas & landmark vectors)
import { buildCsv, buildProvenanceReport } from "@neurodesk/dental-core";
import { APP } from "./config.js";

function roundNum(val, decimals = 3) {
  return Number.isFinite(val) ? Number(val.toFixed(decimals)) : null;
}

function serializeRegistration(reg) {
  return {
    method: reg.method,
    label: reg.label,
    citation: reg.citation,
    landmarksUsed: [...reg.landmarksUsed],
    scaleRatio: roundNum(reg.scaleRatio, 6),
    rotationDeg: roundNum(reg.rotationDeg, 4),
    thetaRad: roundNum(reg.thetaRad, 6),
    det: roundNum(reg.det, 6),
    txPx: roundNum(reg.txPx, 3),
    tyPx: roundNum(reg.tyPx, 3),
    tx: roundNum(reg.tx, 3),
    ty: roundNum(reg.ty, 3),
    rmsPx: roundNum(reg.rmsPx, 4),
    rms: roundNum(reg.rms, 4),
    unit: reg.unit,
    status: reg.status,
    perLandmarkResiduals: reg.perLandmarkResiduals,
    canvasMatrix: {
      a: roundNum(reg.canvasMatrix.a, 6),
      b: roundNum(reg.canvasMatrix.b, 6),
      c: roundNum(reg.canvasMatrix.c, 6),
      d: roundNum(reg.canvasMatrix.d, 6),
      e: roundNum(reg.canvasMatrix.e, 4),
      f: roundNum(reg.canvasMatrix.f, 4),
    },
  };
}

export function buildPancherzCsv(
  analysis,
  landmarkReview = null,
  { t2FlippedHorizontal = false } = {},
) {
  const headers = [
    "section",
    "id",
    "label",
    "category",
    "t1",
    "t2",
    "delta",
    "delta_anterior",
    "delta_inferior",
    "magnitude",
    "unit",
    "status",
    "citation",
  ];
  const rows = [];

  for (const m of analysis.pancherz?.measures ?? []) {
    rows.push([
      "pancherz",
      m.id,
      m.label,
      m.category,
      roundNum(m.t1, 3) ?? "",
      roundNum(m.t2, 3) ?? "",
      roundNum(m.delta, 3) ?? "",
      "",
      "",
      "",
      m.unit,
      m.status,
      m.citation,
    ]);
  }

  const decompPairs = [
    ["overjet_decomposition", "Overjet change decomposition", analysis.pancherz?.overjetDecomposition],
    ["molar_decomposition", "Molar relation change decomposition", analysis.pancherz?.molarDecomposition],
  ];
  for (const [id, label, d] of decompPairs) {
    if (!d) continue;
    rows.push([
      "decomposition",
      `${id}_skeletal`,
      `${label} — Skeletal ((A−Pg)/OLp)`,
      "Skeletal",
      "",
      "",
      roundNum(d.skeletalDelta, 3) ?? "",
      "",
      "",
      "",
      d.unit,
      d.status,
      "Pancherz (1982)",
    ]);
    rows.push([
      "decomposition",
      `${id}_dental`,
      `${label} — Dental`,
      "Dental",
      "",
      "",
      roundNum(d.dentalDelta, 3) ?? "",
      "",
      "",
      "",
      d.unit,
      d.status,
      "Pancherz (1982)",
    ]);
    rows.push([
      "decomposition",
      `${id}_total`,
      `${label} — Total (Skeletal + Dental)`,
      "Occlusal",
      "",
      "",
      roundNum(d.totalDelta, 3) ?? "",
      "",
      "",
      "",
      d.unit,
      d.status,
      "Pancherz (1982)",
    ]);
  }

  for (const a of analysis.angularDeltas ?? []) {
    rows.push([
      "angular",
      a.id,
      a.label,
      "Angular",
      roundNum(a.t1Deg, 2) ?? "",
      roundNum(a.t2Deg, 2) ?? "",
      roundNum(a.deltaDeg, 2) ?? "",
      "",
      "",
      "",
      a.unit,
      a.status,
      a.citation,
    ]);
  }

  for (const lm of analysis.landmarkDisplacements ?? []) {
    rows.push([
      "landmark",
      lm.id,
      lm.name,
      lm.group,
      "",
      "",
      "",
      roundNum(lm.deltaAnterior, 3) ?? "",
      roundNum(lm.deltaInferior, 3) ?? "",
      roundNum(lm.magnitude, 3) ?? "",
      lm.unit,
      lm.status,
      analysis.registration.citation,
    ]);
  }

  if (t2FlippedHorizontal) {
    rows.push([
      "provenance",
      "t2_orientation",
      "Follow-up T2 horizontal orientation",
      "Provenance",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "flipped-horizontal",
      "Follow-up T2 was flipped horizontally before registration; exported T2 coordinates are in flipped image space (x_flipped = width - 1 - x_file).",
    ]);
  }

  if (landmarkReview?.hasUntouched) {
    rows.push([
      "provenance",
      "landmark_review",
      "Landmark review status",
      "Provenance",
      "",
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
    t1Info,
    t2Info,
    landmarksT1,
    landmarksT2,
    landmarkReview = null,
    settings,
    overlayPngBytes,
  },
) {
  const t2FlippedHorizontal = Boolean(t2Info?.flippedHorizontal);
  const csvText = buildPancherzCsv(analysis, landmarkReview, { t2FlippedHorizontal });

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName: `${t1Info.name} -> ${t2Info.name}`,
    imageWidth: t1Info.width,
    imageHeight: t1Info.height,
    calibration: {
      calibrated: analysis.calibrated,
      unit: analysis.unit,
      status: analysis.status,
      scaleRatio: roundNum(analysis.calibration.scaleRatio, 6),
      note: analysis.calibration.note,
      t1: analysis.calibration.t1,
      t2: analysis.calibration.t2,
    },
    notation: "cephalometric",
    parameters: {
      method: settings.method,
      pxPerMmT1: settings.pxPerMmT1,
      pxPerMmT2: settings.pxPerMmT2,
      t2FlippedHorizontal,
    },
    landmarks: {
      t1: landmarksT1,
      t2: landmarksT2,
      t2Registered: analysis.registration.registeredT2Landmarks,
      ...(t2FlippedHorizontal
        ? {
            t2CoordinateSpace: "horizontally-flipped (x_flipped = width - 1 - x_file)",
          }
        : {}),
    },
    results: {
      baseline: {
        name: t1Info.name,
        sha256: t1Info.sha256,
        width: t1Info.width,
        height: t1Info.height,
        format: t1Info.format,
        flippedHorizontal: Boolean(t1Info.flippedHorizontal),
      },
      followup: {
        name: t2Info.name,
        sha256: t2Info.sha256,
        width: t2Info.width,
        height: t2Info.height,
        format: t2Info.format,
        flippedHorizontal: t2FlippedHorizontal,
        coordinateSpace: t2FlippedHorizontal
          ? "horizontally-flipped (x_flipped = width - 1 - x_file)"
          : "original file coordinates",
      },
      facing: analysis.facing,
      calibrated: analysis.calibrated,
      unit: analysis.unit,
      status: analysis.status,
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
      registration: serializeRegistration(analysis.registration),
      cranialBaseRegistration: serializeRegistration(analysis.cranialBaseRegistration),
      pancherz: {
        available: analysis.pancherz.available,
        unit: analysis.pancherz.unit,
        status: analysis.pancherz.status,
        transferMethod: analysis.pancherz.transferMethod,
        measures: analysis.pancherz.measures,
        overjetDecomposition: analysis.pancherz.overjetDecomposition,
        molarDecomposition: analysis.pancherz.molarDecomposition,
      },
      angularDeltas: analysis.angularDeltas,
      landmarkDisplacements: analysis.landmarkDisplacements,
    },
    warnings: analysis.warnings,
  });

  const overlayFile = new File(
    [overlayPngBytes ?? new Uint8Array()],
    "ceph-superimpose-overlay.png",
    { type: "image/png" },
  );
  const reportFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    "ceph-superimpose-report.json",
    { type: "application/json" },
  );
  const pancherzFile = new File(
    [csvText],
    "ceph-superimpose-pancherz.csv",
    { type: "text/csv;charset=utf-8" },
  );

  return {
    record,
    csvText,
    files: {
      overlay: {
        description: "Superimposition overlay (PNG)",
        file: overlayFile,
      },
      provenance: {
        description: "Superimposition report (JSON)",
        file: reportFile,
      },
      pancherz: {
        description: "Pancherz & displacements (CSV)",
        file: pancherzFile,
      },
    },
  };
}
