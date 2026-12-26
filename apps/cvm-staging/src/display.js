// Structured HTML CVM staging report renderer for `#report` (.nd-viewer-report).
import { LANDMARK_DEFS } from "./config.js";

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const label of header) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = doc.createElement("tbody");
  for (const { cells, flag } of rows) {
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
    cells.forEach((text, index) => {
      const td = doc.createElement("td");
      if (numeric.includes(index)) td.className = "nd-numeric";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  wrapper.append(table);
  return wrapper;
}

function fmtNum(val, digits = 2, suffix = "") {
  if (!Number.isFinite(val)) return "—";
  return `${val.toFixed(digits)}${suffix}`;
}

export function renderCvmReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { analysis, landmarks } = run;
  const { staging, vertebrae, mitoCvba, calibration, thresholds } = analysis;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const disclaimer = doc.createElement("p");
  disclaimer.className = "nd-message warning";
  disclaimer.textContent = analysis.disclaimer;

  const calStr = analysis.calibrated
    ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
    : "Uncalibrated (concavity evaluated by % inferior chord width; mm not fabricated)";

  const stageLabel = staging.clinicianConfirmedStage
    ? `${staging.finalStage} (Clinician confirmed · Rule-based: ${staging.ruleStage})`
    : staging.ambiguous
      ? `${staging.finalStage} (Provisional — ambiguous morphology)`
      : `${staging.finalStage} (Canonical Baccetti match)`;

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `Stage: ${stageLabel} · ${staging.growthTiming} · ${calStr}`;

  const elements = [disclaimer];

  if (run.landmarkReview?.hasUntouched) {
    const reviewBanner = doc.createElement("p");
    reviewBanner.className = "nd-message warning";
    reviewBanner.textContent = run.landmarkReview.warning;
    elements.push(reviewBanner);
  }
  for (const msg of analysis.warnings ?? []) {
    if (msg === run.landmarkReview?.warning) continue;
    if (msg === mitoCvba.sexWarning) continue;
    if (staging.ambiguous && staging.mismatchReasons.some((r) => msg.startsWith(r))) continue;
    const warnBanner = doc.createElement("p");
    warnBanner.className = "nd-message warning";
    warnBanner.textContent = msg;
    elements.push(warnBanner);
  }

  elements.push(lead);

  if (staging.ambiguous) {
    const ambigBanner = doc.createElement("p");
    ambigBanner.className = "nd-message warning";
    ambigBanner.textContent = `Ambiguous / non-canonical morphology: ${staging.mismatchReasons.join(" ")} Provisional stage ${staging.provisionalStage} requires clinician visual confirmation.`;
    elements.push(ambigBanner);
  }

  // Mito (2002) CVBA callout with explicit female-cohort label & sex disclaimer
  const cvbaVal = fmtNum(mitoCvba.cvbaYears, 2, " years");
  const mitoInfo = doc.createElement("p");
  mitoInfo.className = mitoCvba.applicableToSex ? "nd-message info" : "nd-message warning";
  const mitoBase = `CVBA: ${cvbaVal} — ${mitoCvba.formulaLabel}.`;
  mitoInfo.textContent = mitoCvba.sexWarning ? `${mitoBase} ${mitoCvba.sexWarning}` : mitoBase;
  elements.push(mitoInfo);

  // Quantitative proxy note
  const proxyNote = doc.createElement("p");
  proxyNote.className = "nd-message info";
  proxyNote.textContent = `${thresholds.concavityAidNote} ${thresholds.shapeThresholds.note}`;
  elements.push(proxyNote);

  // Vertebral morphometry table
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
        fmtNum(conc.concavityPct, 1, "%"),
        conc.concave ? "Concave" : "Flat",
        isBody ? (analysis.calibrated ? fmtNum(v.ahMm, 2, " mm") : fmtNum(v.ahPx, 1, " px")) : "—",
        isBody ? (analysis.calibrated ? fmtNum(v.phMm, 2, " mm") : fmtNum(v.phPx, 1, " px")) : "—",
        isBody ? (analysis.calibrated ? fmtNum(v.apMm, 2, " mm") : fmtNum(v.apPx, 1, " px")) : "—",
        isBody ? fmtNum(v.taperRatio, 2) : "—",
        isBody ? fmtNum(v.aspectRatio, 2) : "—",
        isBody ? (v.shape || "—") : "Inferior border only",
      ],
    };
  });

  const vertTable = makeTable(
    doc,
    `C2–C4 cervical vertebral morphometry (${inputName})`,
    [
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
    vertRows,
    { numeric: [1, 2, 4, 5, 6, 7, 8] },
  );
  elements.push(vertTable);

  // Rule trace table
  const traceRows = staging.ruleTrace.map((entry) => ({
    cells: [entry.step, entry.observed, entry.outcome],
    flag: staging.ambiguous && entry.step.includes("canonical") ? "outlier" : undefined,
  }));
  const traceTable = makeTable(
    doc,
    "Baccetti, Franchi & McNamara (2005) decision rule trace",
    ["Step", "Observed criteria", "Outcome"],
    traceRows,
  );
  elements.push(traceTable);

  // Landmarks table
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
  const landmarksTable = makeTable(
    doc,
    `Traced cervical landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks})`,
    ["ID", "Landmark", "Vertebra", "X (px)", "Y (px)"],
    landmarkRows,
    { numeric: [3, 4] },
  );
  elements.push(landmarksTable);

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Quantitative concavity thresholds (calibrated mm or uncalibrated % chord) and body shape ratios (taper AH/PH, aspect H/AP) are geometric proxies supporting visual clinical staging. Citations: Baccetti T, Franchi L, McNamara JA Jr (2005) Semin Orthod 11(3):119–129; Mito T, Sato K, Mitani H (2002) Am J Orthod Dentofacial Orthop 122(4):380–385. Research and educational tool only; not a medical device or clinical diagnosis.";
  elements.push(notes);

  stack.append(...elements);
  container.replaceChildren(stack);
}
