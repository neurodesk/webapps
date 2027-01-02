// Structured HTML PA frontal cephalometry report renderer for `#report` (.nd-viewer-report).
import { formatMeasureStatus, formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { LANDMARK_DEFS } from "./config.js";

function fmtSigned(val, digits = 2) {
  if (!Number.isFinite(val)) return "—";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(digits)}`;
}

export function renderPaCephReport(container, run, inputName) {
  const { analysis, landmarks } = run;
  const { summary, calibration } = analysis;
  const u = analysis.linearUnit;
  const au = analysis.areaUnit;

  const meStr = Number.isFinite(summary.mentonDeviation)
    ? `${fmtSigned(summary.mentonDeviation, 2)} ${summary.mentonUnit} (${summary.mentonDirection})`
    : "—";
  const occStr = Number.isFinite(summary.occlusalCantDeg)
    ? `${fmtSigned(summary.occlusalCantDeg, 2)}°`
    : "—";
  const mandStr = Number.isFinite(summary.mandibularCantDeg)
    ? `${fmtSigned(summary.mandibularCantDeg, 2)}°`
    : "—";
  const asymStr = formatOpt(summary.maxTriangleAsymmetryPct, 1, "%");
  const calStr = analysis.calibrated
    ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
    : "Uncalibrated (linear measures in px, areas in px²; mm not fabricated)";
  const orientStr = analysis.viewerLeftIsPatientRight
    ? "Standard PA (viewer left = Patient Right)"
    : "Mirrored PA (viewer left = Patient Left)";

  const triRows = analysis.triangles.map((t) => ({
    cells: [
      t.label,
      `${formatOpt(t.legRight, 2)} ${u}`,
      `${formatOpt(t.legLeft, 2)} ${u}`,
      `${formatOpt(t.asymmetryIndexPct, 2)}%`,
      `${formatOpt(t.perpRight, 2)} ${u}`,
      `${formatOpt(t.perpLeft, 2)} ${u}`,
      `${fmtSigned(t.deltaZ, 2)} ${u}`,
      `${formatOpt(t.area, 1)} ${au}`,
      formatMeasureStatus(t.status),
    ],
    flag: Number.isFinite(t.asymmetryIndexPct) && t.asymmetryIndexPct >= 5 ? "outlier" : undefined,
  }));

  const cantRows = analysis.cants.map((c) => ({
    cells: [
      c.label,
      `${fmtSigned(c.angleDeg, 2)}°`,
      c.higherSide,
      formatMeasureStatus(c.status),
      c.citation,
    ],
    flag: Number.isFinite(c.angleDeg) && Math.abs(c.angleDeg) >= 2 ? "outlier" : undefined,
  }));

  const midlineRows = analysis.midline.map((m) => ({
    cells: [
      m.label,
      fmtSigned(m.value, 2),
      m.unit,
      m.direction,
      formatMeasureStatus(m.status),
      m.citation,
    ],
    flag:
      Number.isFinite(m.value) &&
      ((analysis.calibrated && Math.abs(m.value) >= 2) ||
        (!analysis.calibrated && Math.abs(m.value) >= 8))
        ? "outlier"
        : undefined,
  }));

  const rickettsRows = analysis.ricketts.map((r) => ({
    cells: [
      r.label,
      formatOpt(r.value, 2),
      r.unit,
      formatMeasureStatus(r.status),
      r.note || "—",
      r.citation,
    ],
  }));

  const landmarkRows = LANDMARK_DEFS.map((def) => {
    const pt = landmarks?.[def.id];
    const hasPt = pt && Number.isFinite(pt.x) && Number.isFinite(pt.y);
    return {
      cells: [
        def.id,
        def.name,
        def.group,
        hasPt ? pt.x.toFixed(1) : "—",
        hasPt ? pt.y.toFixed(1) : "—",
      ],
    };
  });

  renderDentalReport(container, {
    disclaimer: analysis.disclaimer,
    warnings: analysis.warnings,
    lead: [
      `Menton ${meStr}`,
      `Occlusal cant ${occStr}`,
      `Mandibular cant ${mandStr}`,
      `Max triangle asymmetry ${asymStr}`,
      calStr,
    ],
    banners: [
      {
        text: `MSR: ${analysis.msrMode === "cg-ans" ? "Cg–ANS axis" : "Grummons Z-perpendicular (Cg ⊥ ZR–ZL)"} · Orientation: ${orientStr}`,
        kind: "info",
      },
    ],
    tables: [
      {
        caption: `Grummons Paired Triangles (1987) — ${inputName}`,
        headers: [
          "Triangle",
          "Right leg",
          "Left leg",
          "Asymmetry %",
          "dR (MSR)",
          "dL (MSR)",
          "Δz (zR − zL)",
          "Area",
          "Status",
        ],
        rows: triRows,
        numeric: [1, 2, 3, 4, 5, 6, 7],
      },
      {
        caption: "Horizontal Plane Cants (relative to Z-plane ZR–ZL; + = Patient Left higher)",
        headers: ["Plane", "Signed cant", "Tilt direction", "Status", "Citation"],
        rows: cantRows,
        numeric: [1],
      },
      {
        caption: "Midline Linear Deviations from MSR (+ = Patient Left, − = Patient Right)",
        headers: ["Midline landmark", "Signed deviation", "Unit", "Direction", "Status", "Citation"],
        rows: midlineRows,
        numeric: [1],
      },
      {
        caption: "Ricketts Frontal Transverse Widths & Maxillomandibular Relation (1978, 1981)",
        headers: ["Measure", "Value", "Unit", "Status", "Reference note", "Citation"],
        rows: rickettsRows,
        numeric: [1],
      },
      {
        caption: `Traced PA frontal landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks})`,
        headers: ["ID", "Landmark", "Region", "X (px)", "Y (px)"],
        rows: landmarkRows,
        numeric: [3, 4],
      },
    ],
    notes:
      "Ricketts Frontal Maxillomandibular Width (JR to ZR–AgR and JL to ZL–AgL) is age-dependent (~10 mm at age 9, ~12–14 mm in adults) and varies with age and sex. Citations: Grummons DC & Kappeyne van de Coppello MA (1987) J Clin Orthod 21(7):448–465; Ricketts RM (1978) Aust Orthod J 5(3):89–104; Ricketts RM (1981) Angle Orthod 51(2):115–150. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
