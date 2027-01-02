// Structured HTML CVM staging report renderer for `#report` (.nd-viewer-report).
import { formatOpt, renderDentalReport } from "@neurodesk/dental-core/report";
import { LANDMARK_DEFS } from "./config.js";

export function renderCvmReport(container, run, inputName) {
  const { analysis, landmarks } = run;
  const { staging, vertebrae, mitoCvba, calibration, thresholds } = analysis;

  const calStr = analysis.calibrated
    ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
    : "Uncalibrated (concavity evaluated by % inferior chord width; mm not fabricated)";

  const stageLabel = staging.clinicianConfirmedStage
    ? `${staging.finalStage} (Clinician confirmed · Rule-based: ${staging.ruleStage})`
    : staging.ambiguous
      ? `${staging.finalStage} (Provisional — ambiguous morphology)`
      : `${staging.finalStage} (Canonical Baccetti match)`;

  const warnings = [];
  if (run.landmarkReview?.hasUntouched && run.landmarkReview.warning) {
    warnings.push(run.landmarkReview.warning);
  }
  for (const msg of analysis.warnings ?? []) {
    if (msg === run.landmarkReview?.warning) continue;
    if (msg === mitoCvba.sexWarning) continue;
    if (staging.ambiguous && staging.mismatchReasons.some((r) => msg.startsWith(r))) continue;
    warnings.push(msg);
  }

  const banners = [];
  if (staging.ambiguous) {
    banners.push({
      text: `Ambiguous / non-canonical morphology: ${staging.mismatchReasons.join(" ")} Provisional stage ${staging.provisionalStage} requires clinician visual confirmation.`,
      kind: "warning",
    });
  }

  const cvbaVal = formatOpt(mitoCvba.cvbaYears, 2, " years");
  const mitoBase = `CVBA: ${cvbaVal} — ${mitoCvba.formulaLabel}.`;
  banners.push({
    text: mitoCvba.sexWarning ? `${mitoBase} ${mitoCvba.sexWarning}` : mitoBase,
    kind: mitoCvba.applicableToSex ? "info" : "warning",
  });
  banners.push({
    text: `${thresholds.concavityAidNote} ${thresholds.shapeThresholds.note}`,
    kind: "info",
  });

  const vertRows = ["C2", "C3", "C4"].map((id) => {
    const v = vertebrae[id];
    const conc = v.concavity;
    const depthStr =
      conc.depthMm !== null
        ? `${conc.depthMm.toFixed(2)} mm`
        : `${conc.depthPx.toFixed(1)} px`;
    const isBody = id !== "C2";
    return {
      cells: [
        id,
        depthStr,
        formatOpt(conc.concavityPct, 1, "%"),
        conc.concave ? "Concave" : "Flat",
        isBody ? (analysis.calibrated ? formatOpt(v.ahMm, 2, " mm") : formatOpt(v.ahPx, 1, " px")) : "—",
        isBody ? (analysis.calibrated ? formatOpt(v.phMm, 2, " mm") : formatOpt(v.phPx, 1, " px")) : "—",
        isBody ? (analysis.calibrated ? formatOpt(v.apMm, 2, " mm") : formatOpt(v.apPx, 1, " px")) : "—",
        isBody ? formatOpt(v.taperRatio, 2) : "—",
        isBody ? formatOpt(v.aspectRatio, 2) : "—",
        isBody ? (v.shape || "—") : "Inferior border only",
      ],
    };
  });

  const traceRows = staging.ruleTrace.map((entry) => ({
    cells: [entry.step, entry.observed, entry.outcome],
    flag: staging.ambiguous && entry.step.includes("canonical") ? "outlier" : undefined,
  }));

  const landmarkRows = LANDMARK_DEFS.map((def) => {
    const pt = landmarks?.[def.id];
    const hasPt = pt && Number.isFinite(pt.x) && Number.isFinite(pt.y);
    return {
      cells: [
        def.id,
        def.name,
        def.vertebra,
        hasPt ? pt.x.toFixed(1) : "—",
        hasPt ? pt.y.toFixed(1) : "—",
      ],
    };
  });

  renderDentalReport(container, {
    disclaimer: analysis.disclaimer,
    warnings,
    lead: `Stage: ${stageLabel} · ${staging.growthTiming} · ${calStr}`,
    banners,
    tables: [
      {
        caption: `C2–C4 cervical vertebral morphometry (${inputName})`,
        headers: [
          "Vertebra",
          "Concavity",
          "Concavity (%)",
          "Border",
          "AH",
          "PH",
          "AP",
          "AH/PH",
          "H/AP",
          "Shape proxy",
        ],
        rows: vertRows,
        numeric: [1, 2, 4, 5, 6, 7, 8],
      },
      {
        caption: "Baccetti, Franchi & McNamara (2005) decision rule trace",
        headers: ["Step", "Observed criteria", "Outcome"],
        rows: traceRows,
      },
      {
        caption: `Traced cervical landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks})`,
        headers: ["ID", "Landmark", "Vertebra", "X (px)", "Y (px)"],
        rows: landmarkRows,
        numeric: [3, 4],
      },
    ],
    notes:
      "Quantitative concavity thresholds (calibrated mm or uncalibrated % chord) and body shape ratios (taper AH/PH, aspect H/AP) are geometric proxies supporting visual clinical staging. Citations: Baccetti T, Franchi L, McNamara JA Jr (2005) Semin Orthod 11(3):119–129; Mito T, Sato K, Mitani H (2002) Am J Orthod Dentofacial Orthop 122(4):380–385. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
