// Structured HTML cephalometric report renderer for `#report` (.nd-viewer-report).
import { formatMeasureStatus, formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { LANDMARK_DEFS } from "./config.js";

export function renderCephReport(container, run, inputName) {
  const { analysis, landmarks } = run;
  const { summary, calibration } = analysis;

  const calStr = calibration?.anisotropic
    ? `Calibrated (anisotropic DICOM ${calibration.rowMmPerPx.toFixed(4)}×${calibration.colMmPerPx.toFixed(4)} mm/px)`
    : analysis.calibrated
      ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
      : "Uncalibrated (linear measures in px; mm not fabricated)";

  const measureRows = analysis.measures.map((m) => {
    const normStr =
      m.norm !== null && m.norm !== undefined && m.sd !== null && m.sd !== undefined
        ? `${m.norm.toFixed(1)} ± ${m.sd.toFixed(1)}`
        : "—";
    const zStr = Number.isFinite(m.zScore)
      ? `${m.zScore >= 0 ? "+" : ""}${m.zScore.toFixed(2)}`
      : "—";
    return {
      cells: [
        m.label,
        m.group || "",
        formatOpt(m.value, 2),
        m.unit || "",
        normStr,
        zStr,
        formatMeasureStatus(m.status),
        m.citation || "",
      ],
      flag: m.status === "above-2sd" || m.status === "below-2sd" ? "outlier" : undefined,
    };
  });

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
      `SNA ${formatOpt(summary.sna, 1, "°")}`,
      `SNB ${formatOpt(summary.snb, 1, "°")}`,
      `ANB ${formatOpt(summary.anb, 1, "°")}`,
      `${summary.skeletalClass} (${summary.skeletalRangeLabel})`,
      calStr,
    ],
    banners: [{ text: summary.skeletalNote, kind: "info" }],
    tables: [
      {
        caption: `Cephalometric analysis (${inputName} · preset: ${analysis.preset})`,
        headers: ["Measure", "School", "Value", "Unit", "Norm ± SD", "Z-score", "Status", "Citation"],
        rows: measureRows,
        numeric: [2, 4, 5],
      },
      {
        caption: `Traced lateral cephalometric landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks})`,
        headers: ["ID", "Landmark", "Region", "X (px)", "Y (px)"],
        rows: landmarkRows,
        numeric: [3, 4],
      },
    ],
    notes:
      "Built-in adult reference norms (including Wits, LAFH, N-Perp–Pg, Co–A, Co–Gn, and Co–Gn − Co–A) are pooled adult approximations; sex- and age-specific norms vary. Citations: Steiner CC (1953) Am J Orthod 39:729–755; Downs WB (1948) Am J Orthod 34:812–840; Tweed CH (1954) Angle Orthod 24:121–169; McNamara JA Jr (1984) Am J Orthod 86:449–469; Jarabak JR & Fizzell JA (1972); Jacobson A (1975) Am J Orthod 67:125–138. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
