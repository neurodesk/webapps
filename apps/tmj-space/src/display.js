// Structured HTML report renderer for `#report` (.nd-viewer-report).
import { JOINT_SPACE_KEYS } from "./config.js";

function formatMm(val, decimals = 2) {
  return Number.isFinite(val) ? val.toFixed(decimals) : "—";
}

export function formatNormStatus(status, distanceMm) {
  if (distanceMm !== undefined && !Number.isFinite(distanceMm)) {
    return "Not detected";
  }
  switch (status) {
    case "within-1sd":
      return "Within ±1 SD";
    case "within-2sd":
      return "Within ±2 SD";
    case "above-2sd":
      return "Above +2 SD";
    case "below-2sd":
      return "Below −2 SD";
    case "unavailable":
      return "Bite undocumented";
    default:
      return "Not detected";
  }
}

function makeTable(doc, caption, headers, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table nd-wrap-words";
  const cap = doc.createElement("caption");
  cap.textContent = caption;

  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  headers.forEach((label, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (numeric.includes(index)) th.className = "nd-numeric";
    th.textContent = label;
    headRow.append(th);
  });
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

function sideSummaryText(sideRes) {
  const tag = sideRes.side === "right" ? "Right" : "Left";
  const ajs = formatMm(sideRes.spaces.ajs.distanceMm);
  const sjs = formatMm(sideRes.spaces.sjs.distanceMm);
  const pjs = formatMm(sideRes.spaces.pjs.distanceMm);
  const pct = Number.isFinite(sideRes.pullinger.linearRatioPct)
    ? `${sideRes.pullinger.linearRatioPct >= 0 ? "+" : ""}${sideRes.pullinger.linearRatioPct.toFixed(1)}%`
    : "—";
  const logR = Number.isFinite(sideRes.pullinger.logRatio)
    ? sideRes.pullinger.logRatio.toFixed(3)
    : "—";
  return `${tag}: AJS ${ajs} · SJS ${sjs} · PJS ${pjs} mm · Pullinger ${pct} (ln ${logR})`;
}

export function renderTmjReport(container, analysis, inputName) {
  const doc = container.ownerDocument;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = analysis.disclaimer;

  const leadParts = [];
  if (analysis.right) leadParts.push(sideSummaryText(analysis.right));
  if (analysis.left) leadParts.push(sideSummaryText(analysis.left));
  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = leadParts.join("  |  ");

  const normBanner = doc.createElement("p");
  normBanner.className = "nd-message info";
  normBanner.textContent = `${analysis.normCaveat} ${analysis.pullingerNote}`;

  stack.append(warning, lead, normBanner);

  // Pullinger & Hollender (1986) concentricity summary table
  const pullingerRows = [];
  for (const sideRes of [analysis.right, analysis.left]) {
    if (!sideRes) continue;
    const p = sideRes.pullinger;
    const pctStr = Number.isFinite(p.linearRatioPct)
      ? `${p.linearRatioPct >= 0 ? "+" : ""}${p.linearRatioPct.toFixed(1)}%`
      : "—";
    const logStr = Number.isFinite(p.logRatio) ? p.logRatio.toFixed(3) : "—";
    pullingerRows.push({
      cells: [
        sideRes.side === "right" ? "Right TMJ" : "Left TMJ",
        formatMm(sideRes.spaces.ajs.distanceMm),
        formatMm(sideRes.spaces.pjs.distanceMm),
        pctStr,
        logStr,
        p.bandLabel,
      ],
      flag: p.category === "anterior" || p.category === "posterior" ? "outlier" : undefined,
    });
  }
  stack.append(
    makeTable(
      doc,
      `Pullinger & Hollender (1986) Condylar Concentricity (${inputName})`,
      [
        "Side",
        "AJS (mm)",
        "PJS (mm)",
        "Linear Ratio ((PJS−AJS)/(PJS+AJS))",
        "Exploratory symmetric log ratio (ln(PJS/AJS))",
        "Pullinger & Hollender (1986) Reference Band",
      ],
      pullingerRows,
      { numeric: [1, 2, 3, 4] },
    ),
  );

  // Per-side Ikeda & Kawamura (2009, 2011) joint space & condylar dimension tables
  for (const sideRes of [analysis.right, analysis.left]) {
    if (!sideRes) continue;
    const label = sideRes.side === "right" ? "Right TMJ" : "Left TMJ";
    const spaceRows = JOINT_SPACE_KEYS.map((key) => {
      const sp = sideRes.spaces[key];
      const zStr = Number.isFinite(sp.zScore)
        ? `${sp.zScore >= 0 ? "+" : ""}${sp.zScore.toFixed(2)}`
        : "—";
      return {
        cells: [
          sp.label,
          sp.plane,
          formatMm(sp.distanceMm),
          `${sp.normMeanMm.toFixed(1)} ± ${sp.normSdMm.toFixed(1)}`,
          zStr,
          formatNormStatus(sp.status, sp.distanceMm),
          sp.source === "manual"
            ? "Manual pair"
            : sp.source === "zenith-tangent"
              ? "SF tangent"
              : sp.source === "zenith-vertical"
                ? "SF vertical"
                : "Ray cast",
          sp.citation,
        ],
        flag:
          sp.status === "above-2sd" || sp.status === "below-2sd" ? "outlier" : undefined,
      };
    });

    spaceRows.push({
      cells: [
        "Condylar Mediolateral Width",
        "Oblique Coronal",
        formatMm(sideRes.condyle.mediolateralWidthMm),
        "—",
        "—",
        "Measured",
        "Ray cast",
        "Ikeda, Kawamura & Ikeda (2011)",
      ],
    });

    spaceRows.push({
      cells: [
        "Condylar Anteroposterior Depth",
        "Oblique Sagittal",
        formatMm(sideRes.condyle.anteroposteriorDepthMm),
        "—",
        "—",
        "Measured",
        "Ray cast",
        "Ikeda & Kawamura (2009)",
      ],
    });

    stack.append(
      makeTable(
        doc,
        `${label} — Ikeda & Kawamura (2009) / Ikeda, Kawamura & Ikeda (2011) Joint Spaces & Condylar Dimensions (center [${sideRes.centerMm.map((v) => v.toFixed(1)).join(", ")}] mm, angle ${sideRes.horizontalAngleDeg.toFixed(1)}°)`,
        [
          "Measurement",
          "Plane",
          "Value (mm)",
          "Lit. Ref. Mean ± SD (mm)",
          "Z-score",
          "Ref. Position",
          "Method",
          "Citation",
        ],
        spaceRows,
        { numeric: [2, 3, 4] },
      ),
    );
  }

  // Bilateral Right-Left Asymmetry table
  if (analysis.asymmetry) {
    const asymRows = analysis.asymmetry.rows.map((item) => {
      const dec = item.unit === "%" ? 1 : 2;
      const rStr = Number.isFinite(item.rightValue) ? item.rightValue.toFixed(dec) : "—";
      const lStr = Number.isFinite(item.leftValue) ? item.leftValue.toFixed(dec) : "—";
      const dStr = Number.isFinite(item.signedDiff)
        ? `${item.signedDiff >= 0 ? "+" : ""}${item.signedDiff.toFixed(dec)}`
        : "—";
      const aStr = Number.isFinite(item.absDiff) ? item.absDiff.toFixed(dec) : "—";
      const pStr = Number.isFinite(item.asymmetryPct)
        ? `${item.asymmetryPct.toFixed(1)}%`
        : "—";
      return {
        cells: [item.label, item.unit, rStr, lStr, dStr, aStr, pStr],
      };
    });

    stack.append(
      makeTable(
        doc,
        "Bilateral Right–Left Joint Space Asymmetry",
        [
          "Measurement",
          "Unit",
          "Right",
          "Left",
          "Right − Left",
          "|Right − Left|",
          "Rel. Asymmetry",
        ],
        asymRows,
        { numeric: [2, 3, 4, 5, 6] },
      ),
    );
  }

  if (analysis.warnings.length > 0) {
    const warnNote = doc.createElement("p");
    warnNote.className = "nd-message warning";
    warnNote.textContent = `Notes: ${analysis.warnings.join(" · ")}`;
    stack.append(warnNote);
  }

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Automated condyle-center refinement and superior-fossa-zenith (SF) ray/tangent measurements are a CBCT approximation of the Ikeda & Kawamura (2009, Am J Orthod Dentofacial Orthop 135:495–501) and Ikeda, Kawamura & Ikeda (2011, J Prosthodont 20:432–438) manual tangent methodology; literature means represent adolescent/young-adult CBCT optimal-position reference samples and are not diagnostic cutoffs. Pullinger & Hollender (1986, Oral Surg Oral Med Oral Pathol 1986;62(6):719–727) concentricity bands (−12% to +12% concentric, > +12% anterior, < −12% posterior) are reference bands only (note that Ikeda's optimal-position means AJS 1.3 / PJS 2.1 mm correspond to Pullinger +23.5%, outside Pullinger's ±12% band because the two frameworks use different reference cohorts and definitions); ln(PJS/AJS) is an exploratory symmetric log ratio. Research and educational tool only; not a medical device or clinical diagnosis.";
  stack.append(notes);

  container.replaceChildren(stack);
}
