// Structured HTML soft-tissue profile report renderer for `#report` (.nd-viewer-report).
import { formatMeasureStatus, formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { LANDMARK_DEFS } from "./config.js";

function statusLabel(status) {
  return status === "missing-landmarks" ? "Skipped (omitted)" : formatMeasureStatus(status);
}

export function renderSoftProfileReport(container, run, inputName) {
  const { analysis, landmarks } = run;
  const { summary, calibration } = analysis;

  const hStr = formatOpt(summary.hAngle, 1, "°");
  const zStr = Number.isFinite(summary.zAngle)
    ? `${summary.zAngle.toFixed(1)}° (${summary.merrifieldTangentLip})`
    : "— (FH omitted)";
  const eLsStr = Number.isFinite(summary.eLineLs)
    ? `${summary.eLineLs >= 0 ? "+" : ""}${summary.eLineLs.toFixed(1)} ${summary.linearUnit}`
    : "—";
  const eLiStr = Number.isFinite(summary.eLineLi)
    ? `${summary.eLineLi >= 0 ? "+" : ""}${summary.eLineLi.toFixed(1)} ${summary.linearUnit}`
    : "—";
  const calStr = analysis.calibrated
    ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
    : "Uncalibrated (linear measures in px; mm norms suppressed)";

  const measureRows = analysis.measures.map((m) => {
    const normStr =
      m.norm !== null && m.norm !== undefined && m.sd !== null && m.sd !== undefined
        ? `${m.norm.toFixed(2)} ± ${m.sd.toFixed(2)}`
        : "—";
    const zScoreStr = Number.isFinite(m.zScore)
      ? `${m.zScore >= 0 ? "+" : ""}${m.zScore.toFixed(2)}`
      : "—";
    const flag =
      m.status === "above-2sd" || m.status === "below-2sd" ? "outlier" : undefined;
    return {
      cells: [
        m.label,
        m.group || "",
        formatOpt(m.value, 2),
        m.unit || "",
        normStr,
        zScoreStr,
        statusLabel(m.status),
        m.citation || "",
      ],
      flag,
    };
  });

  const landmarkRows = LANDMARK_DEFS.map((def) => {
    const pt = landmarks?.[def.id];
    const hasPt = pt && Number.isFinite(pt.x) && Number.isFinite(pt.y);
    return {
      cells: [
        `${def.id} (${def.symbol})`,
        def.name,
        def.group,
        hasPt ? pt.x.toFixed(1) : "Omitted",
        hasPt ? pt.y.toFixed(1) : "Omitted",
      ],
    };
  });

  renderDentalReport(container, {
    disclaimer: analysis.disclaimer,
    warnings: analysis.warnings,
    lead: [
      `Facing ${analysis.facing}`,
      `H-angle ${hStr}`,
      `Z-angle ${zStr}`,
      `E-line Ls ${eLsStr}, Li ${eLiStr}`,
      calStr,
    ],
    tables: [
      {
        caption: `Soft-tissue facial profile analysis (${inputName} · Merrifield tangent lip: ${analysis.merrifieldTangentLip ?? "—"})`,
        headers: ["Measure", "Analysis", "Value", "Unit", "Norm ± SD", "Z-score", "Status", "Reference"],
        rows: measureRows,
        numeric: [2, 4, 5],
      },
      {
        caption: `Traced profile landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks} · ${analysis.softTissueCount}/12 soft-tissue, ${analysis.skeletalCount}/4 skeletal)`,
        headers: ["ID", "Landmark", "Category", "X (px)", "Y (px)"],
        rows: landmarkRows,
        numeric: [3, 4],
      },
    ],
    notes:
      "Signed lip distances to E-line, S-line (approximated via Sn–Pn chord midpoint), and H-line are positive (+) anteriorly/protrusively and negative (−) posteriorly/retrusively regardless of patient facing direction. Holdaway superior sulcus depth (A') is measured posterior to the line perpendicular to Frankfort Horizontal through Ls (ideal 3.0 ± 1.0 mm, range 1–4 mm); inferior sulcus depth (B') is measured posterior to the H-line. Citations: Holdaway RA (1983) Am J Orthod 84:1–28; Ricketts RM (1968) Am J Orthod 54:272–289; Steiner CC (1960) Am J Orthod 46:721–735; Merrifield LL (1966) Am J Orthod 52:804–822. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
