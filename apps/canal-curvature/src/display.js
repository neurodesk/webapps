// Viewer overlay builders and HTML report renderer for Canal Curvature.
import { dist2d, sub2d, unit2d } from "@neurodesk/dental-core/geometry2d";
import { describeTooth, formatTooth } from "@neurodesk/dental-core/notation";
import { renderDentalReport } from "@neurodesk/dental-core/report";
import { APP, LANDMARK_DEFS, SCHNEIDER_BAND_EXTENSION_NOTE } from "./config.js";

export function formatCanalLength(mm, px, cal, decimals = 2) {
  if (cal?.calibrated && Number.isFinite(mm)) {
    return `${mm.toFixed(decimals)} mm`;
  }
  if (Number.isFinite(px)) {
    return `${px.toFixed(1)} px`;
  }
  return "—";
}

function isPoint(pt) {
  return Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

export function buildViewerLandmarks(landmarks) {
  const out = [];
  for (const def of LANDMARK_DEFS) {
    const pt = landmarks?.[def.id];
    if (!isPoint(pt)) continue;
    out.push({
      id: def.id,
      x: pt.x,
      y: pt.y,
      label: def.shortLabel,
      color: def.color,
    });
  }
  return out;
}

export function buildViewerOverlays({ landmarks, analysis, showAnnotations = true, knownFileLengthMm = 21 }) {
  if (!showAnnotations) return [];
  const overlays = [];

  const A = landmarks?.orifice;
  const B = landmarks?.curveStart;
  const M = landmarks?.midCurve;
  const C = landmarks?.apex;
  const F1 = landmarks?.fileStart;
  const F2 = landmarks?.fileEnd;

  // Reference endodontic file ruler (F1 -> F2)
  if (isPoint(F1) && isPoint(F2) && dist2d(F1, F2) > 1e-3) {
    overlays.push({
      type: "segment",
      a: F1,
      b: F2,
      color: "#a855f7",
      width: 2,
      label: Number.isFinite(knownFileLengthMm) ? `File ${knownFileLengthMm.toFixed(1)} mm` : "File ref",
    });
  }

  // Straight coronal reference line (A -> B) and dashed extension past B (Schneider axis)
  if (isPoint(A) && isPoint(B) && dist2d(A, B) > 1e-3) {
    overlays.push({
      type: "segment",
      a: A,
      b: B,
      color: "#22c55e",
      width: 2,
    });
    const dirAB = unit2d(sub2d(B, A));
    const extLen = isPoint(C) ? Math.max(40, dist2d(B, C)) : 60;
    if (dirAB) {
      overlays.push({
        type: "segment",
        a: B,
        b: { x: B.x + dirAB.x * extLen, y: B.y + dirAB.y * extLen },
        color: "#94a3b8",
        width: 1.5,
        dash: [5, 4],
      });
    }
  }

  // Schneider chord (B -> C)
  if (isPoint(B) && isPoint(C) && dist2d(B, C) > 1e-3) {
    overlays.push({
      type: "segment",
      a: B,
      b: C,
      color: "#38bdf8",
      width: 1.5,
      dash: [6, 4],
      label: analysis ? `Schneider ${analysis.schneider.angleDeg.toFixed(1)}°` : undefined,
    });
  }

  // Weine apical direction line (M -> C)
  if (isPoint(M) && isPoint(C) && dist2d(M, C) > 1e-3) {
    overlays.push({
      type: "segment",
      a: M,
      b: C,
      color: "#fb7185",
      width: 1.5,
      dash: [3, 3],
    });
  }

  // Pruett fitted circular arc and radius segment
  if (analysis?.pruett && !analysis.pruett.isInfinite && analysis.pruett.arcPoints.length >= 2) {
    overlays.push({
      type: "polyline",
      points: analysis.pruett.arcPoints,
      color: "#f59e0b",
      width: 2.25,
    });
    if (analysis.pruett.center && isPoint(M)) {
      const rLabel = analysis.calibration.calibrated && Number.isFinite(analysis.pruett.radiusMm)
        ? `R ${analysis.pruett.radiusMm.toFixed(1)} mm`
        : `R ${analysis.pruett.radiusPx.toFixed(1)} px`;
      overlays.push({
        type: "segment",
        a: analysis.pruett.center,
        b: M,
        color: "#f59e0b",
        width: 1.25,
        dash: [4, 4],
        label: rLabel,
      });
    }
  }

  // Catmull-Rom curved canal centerline spline (A -> B -> M -> C)
  if (analysis?.fullSpline?.length >= 2) {
    overlays.push({
      type: "polyline",
      points: analysis.fullSpline,
      color: "#22c55e",
      width: 2.25,
    });
  }

  return overlays;
}

export function renderCurvatureReport(container, run, inputName) {
  const { analysis, settings } = run;
  const cal = analysis.calibration;

  const radiusSummary = analysis.pruett.isInfinite
    ? "Pruett R = ∞ (straight)"
    : `Pruett R = ${formatCanalLength(analysis.pruett.radiusMm, analysis.pruett.radiusPx, cal, 2)}`;
  const wlSummary = `WL = ${formatCanalLength(analysis.lengths.workingLengthMm, analysis.lengths.workingLengthPx, cal, 2)}`;
  const toothSuffix = settings.toothFdi
    ? ` · Tooth ${formatTooth(settings.toothFdi, settings.notation)} (${describeTooth(settings.toothFdi).name})`
    : "";

  const calRows = [
    {
      cells: [
        "Calibration source",
        cal.kind,
        cal.note || "—",
      ],
    },
    {
      cells: [
        "Spatial scale",
        cal.anisotropic && Number.isFinite(cal.rowMmPerPx) && Number.isFinite(cal.colMmPerPx)
          ? `${cal.rowMmPerPx.toFixed(4)}×${cal.colMmPerPx.toFixed(4)} mm/px`
          : cal.calibrated && Number.isFinite(cal.pixelsPerMm)
            ? `${cal.pixelsPerMm.toFixed(3)} px/mm`
            : "Uncalibrated",
        cal.anisotropic && Number.isFinite(cal.rowMmPerPx) && Number.isFinite(cal.colMmPerPx)
          ? `Anisotropic row×col (${(1 / cal.rowMmPerPx).toFixed(2)}×${(1 / cal.colMmPerPx).toFixed(2)} px/mm; ${cal.plane || "DICOM pixel spacing"})`
          : cal.calibrated && Number.isFinite(cal.mmPerPixel)
            ? `${cal.mmPerPixel.toFixed(4)} mm/px (${cal.plane || "object plane"})`
            : "Set F1–F2 file reference or px/mm",
      ],
    },
  ];
  if (analysis.pruett.center) {
    calRows.push({
      cells: [
        "Pruett circle center",
        `(${analysis.pruett.center.x.toFixed(1)}, ${analysis.pruett.center.y.toFixed(1)}) px`,
        `Arc sweep ${analysis.pruett.sweepAngleDeg.toFixed(2)}°`,
      ],
    });
  }

  const landmarkRows = LANDMARK_DEFS.map((def) => {
    const pt = analysis.landmarks[def.id];
    return {
      cells: [
        def.label,
        pt ? pt.x.toFixed(1) : "—",
        pt ? pt.y.toFixed(1) : "—",
        pt ? "Placed" : def.required ? "Missing" : "Optional",
      ],
    };
  });

  renderDentalReport(container, {
    disclaimer: APP.disclaimer,
    lead: `Schneider ${analysis.schneider.angleDeg.toFixed(1)}° (${analysis.schneider.category.label}) · Weine ${analysis.weine.angleDeg.toFixed(1)}° · ${radiusSummary} · ${wlSummary}${toothSuffix}`,
    banners: analysis.warnings.map((text) => ({
      text,
      kind: text.includes("S-shaped") ? "warning" : "info",
    })),
    tables: [
      {
        caption: `Canal curvature & working-length measurements (${inputName})`,
        headers: ["Measurement", "Value", "Pixels", "Status / reference"],
        numeric: [1, 2],
        rows: [
          {
            cells: [
              "Schneider curvature angle",
              `${analysis.schneider.angleDeg.toFixed(2)}°`,
              "—",
              analysis.schneider.category.label,
            ],
            flag: analysis.schneider.category.id === "severe" ? "warning" : undefined,
          },
          {
            cells: [
              "Weine curvature angle",
              `${analysis.weine.angleDeg.toFixed(2)}°`,
              "—",
              "Weine 1982 (A→B vs M→C)",
            ],
          },
          {
            cells: [
              "Pruett radius (3-point B–M–C)",
              analysis.pruett.isInfinite
                ? "∞ (straight)"
                : formatCanalLength(analysis.pruett.radiusMm, analysis.pruett.radiusPx, cal, 2),
              analysis.pruett.isInfinite
                ? "∞"
                : Number.isFinite(analysis.pruett.radiusPx)
                  ? `${analysis.pruett.radiusPx.toFixed(1)} px`
                  : "—",
              analysis.pruett.isInfinite
                ? "Collinear curved segment"
                : `Arc sweep ${analysis.pruett.sweepAngleDeg.toFixed(1)}° · Pruett et al. 1997`,
            ],
          },
          {
            cells: [
              "Spline least-squares radius",
              analysis.pruett.leastSquares
                ? formatCanalLength(analysis.pruett.leastSquares.radiusMm, analysis.pruett.leastSquares.radiusPx, cal, 2)
                : "∞ (straight)",
              analysis.pruett.leastSquares && Number.isFinite(analysis.pruett.leastSquares.radiusPx)
                ? `${analysis.pruett.leastSquares.radiusPx.toFixed(1)} px`
                : "—",
              analysis.pruett.leastSquares
                ? Number.isFinite(analysis.pruett.leastSquares.rmsErrorMm)
                  ? `RMS fit residual ${analysis.pruett.leastSquares.rmsErrorMm.toFixed(3)} mm`
                  : Number.isFinite(analysis.pruett.leastSquares.rmsErrorPx)
                    ? `RMS fit residual ${analysis.pruett.leastSquares.rmsErrorPx.toFixed(2)} px`
                    : "Fitted circle"
                : "Collinear curved segment",
            ],
          },
          {
            cells: [
              "Curved working length (A→B→M→C)",
              formatCanalLength(analysis.lengths.workingLengthMm, analysis.lengths.workingLengthPx, cal, 2),
              `${analysis.lengths.workingLengthPx.toFixed(1)} px`,
              cal.calibrated ? "Calibrated Catmull-Rom path" : "Uncalibrated pixels",
            ],
          },
          {
            cells: [
              "Coronal straight segment (A→B)",
              formatCanalLength(analysis.lengths.coronalMm, analysis.lengths.coronalPx, cal, 2),
              `${analysis.lengths.coronalPx.toFixed(1)} px`,
              "Straight coronal axis",
            ],
          },
          {
            cells: [
              "Curved apical segment (B→M→C)",
              formatCanalLength(analysis.lengths.curvedMm, analysis.lengths.curvedPx, cal, 2),
              `${analysis.lengths.curvedPx.toFixed(1)} px`,
              "Catmull-Rom arc length",
            ],
          },
          {
            cells: [
              "Straight-line chord (A→C)",
              formatCanalLength(analysis.lengths.chordMm, analysis.lengths.chordPx, cal, 2),
              `${analysis.lengths.chordPx.toFixed(1)} px`,
              "Euclidean orifice-to-apex",
            ],
          },
          {
            cells: [
              "Tortuosity ratio (arc / chord)",
              analysis.lengths.tortuosityRatio !== null
                ? analysis.lengths.tortuosityRatio.toFixed(4)
                : "—",
              "—",
              "1.000 = straight canal",
            ],
          },
        ],
      },
      {
        caption: "Calibration & geometric provenance",
        headers: ["Property", "Value", "Details"],
        rows: calRows,
        numeric: [1],
      },
      {
        caption: "Landmark coordinates (image pixels)",
        headers: ["Landmark", "X (px)", "Y (px)", "State"],
        rows: landmarkRows,
        numeric: [1, 2],
      },
    ],
    notes:
      `${SCHNEIDER_BAND_EXTENSION_NOTE} Reference methods: Schneider (1971) Oral Surg Oral Med Oral Pathol 32:271–275; Weine (1982) Endodontic Therapy; Pruett, Clement & Carnes (1997) J Endod 23:77–85.`,
  });
}
