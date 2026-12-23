// Structured HTML report renderer for Arch Analysis (`#report`).
import { LOWER_FDIS, UPPER_FDIS } from "./config.js";

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const hr = doc.createElement("tr");
  header.forEach((h, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (numeric.includes(index)) th.className = "nd-numeric";
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);
  const tbody = doc.createElement("tbody");
  for (const { cells, flag } of rows) {
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
    cells.forEach((text, i) => {
      const td = doc.createElement("td");
      if (numeric.includes(i)) td.className = "nd-numeric";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  wrapper.append(table);
  return wrapper;
}

function fmtOpt(val, digits = 2, suffix = "") {
  return val !== null && val !== undefined && Number.isFinite(val)
    ? `${val.toFixed(digits)}${suffix}`
    : "Not measured";
}

export function renderArchAnalysisReport(container, result, upperName, lowerName) {
  const doc = container.ownerDocument;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const disclaimer = doc.createElement("p");
  disclaimer.className = "nd-message warning";
  disclaimer.textContent = result.disclaimer;
  stack.append(disclaimer);

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `Bolton Ant ${fmtOpt(result.bolton.anteriorRatioPct, 2, "%")} · Overall ${fmtOpt(result.bolton.overallRatioPct, 2, "%")} · Little's Index ${fmtOpt(result.little.indexMm, 2, " mm")} · Curve of Spee ${fmtOpt(result.lower.speeMeanMm, 2, " mm")}`;
  stack.append(lead);

  for (const w of result.warnings) {
    const el = doc.createElement("p");
    el.className = "nd-message info";
    el.textContent = w;
    stack.append(el);
  }

  const summaryTable = makeTable(
    doc,
    `3D digital model orthodontic summary (${upperName} + ${lowerName})`,
    ["Metric", "Value", "Unit", "Norm / Reference", "Interpretation"],
    [
      {
        cells: [
          "Bolton Anterior Ratio (33–43 / 13–23)",
          fmtOpt(result.bolton.anteriorRatioPct, 2),
          "%",
          "77.2 ± 1.65%",
          result.bolton.anteriorRatioPct !== null
            ? `${result.bolton.anteriorExcessMm.toFixed(2)} mm ${result.bolton.anteriorExcessArch} excess (z = ${result.bolton.anteriorZScore.toFixed(2)})`
            : "Place M/D contacts or enter widths for 13–23 & 43–33",
        ],
        flag: result.bolton.anteriorZScore !== null && Math.abs(result.bolton.anteriorZScore) > 2 ? "outlier" : undefined,
      },
      {
        cells: [
          "Bolton Overall Ratio (36–46 / 16–26)",
          fmtOpt(result.bolton.overallRatioPct, 2),
          "%",
          "91.3 ± 1.91%",
          result.bolton.overallRatioPct !== null
            ? `${result.bolton.overallExcessMm.toFixed(2)} mm ${result.bolton.overallExcessArch} excess (z = ${result.bolton.overallZScore.toFixed(2)})`
            : "Place M/D contacts or enter widths for all 12+12 teeth",
        ],
        flag: result.bolton.overallZScore !== null && Math.abs(result.bolton.overallZScore) > 2 ? "outlier" : undefined,
      },
      {
        cells: [
          "Little's Irregularity Index (43–33)",
          fmtOpt(result.little.indexMm, 2),
          "mm",
          "0–1 mm ideal",
          result.little.category,
        ],
      },
      {
        cells: [
          "Maxillary intercanine / intermolar width",
          `${fmtOpt(result.upper.intercanineWidthMm, 2)} / ${fmtOpt(result.upper.intermolarWidthMm, 2)}`,
          "mm",
          "—",
          result.upper.archLengthDiscrepancyMm !== null
            ? `ALD: ${result.upper.archLengthDiscrepancyMm >= 0 ? "+" : ""}${result.upper.archLengthDiscrepancyMm.toFixed(2)} mm`
            : "ALD: Not measured",
        ],
      },
      {
        cells: [
          "Mandibular intercanine / intermolar width",
          `${fmtOpt(result.lower.intercanineWidthMm, 2)} / ${fmtOpt(result.lower.intermolarWidthMm, 2)}`,
          "mm",
          "—",
          result.lower.archLengthDiscrepancyMm !== null
            ? `ALD: ${result.lower.archLengthDiscrepancyMm >= 0 ? "+" : ""}${result.lower.archLengthDiscrepancyMm.toFixed(2)} mm`
            : "ALD: Not measured",
        ],
      },
      {
        cells: [
          "Curve of Spee depth (L / R / Mean)",
          result.lower.speeMeanMm !== null
            ? `${result.lower.speeLeftMm.toFixed(2)} / ${result.lower.speeRightMm.toFixed(2)} / ${result.lower.speeMeanMm.toFixed(2)}`
            : "Not measured",
          "mm",
          "1.5–2.0 mm",
          result.lower.speeReference
            ? `Anatomical occlusal frame (${result.lower.speeReference})`
            : "Place lower incisor, premolar, and molar cusps",
        ],
      },
    ],
    { numeric: [1] },
  );

  const widthRows = UPPER_FDIS.map((uFdi, idx) => {
    const lFdi = LOWER_FDIS[idx];
    const uSrc = result.provenanceStatus.widthSources[uFdi];
    const lSrc = result.provenanceStatus.widthSources[lFdi];
    return {
      cells: [
        uFdi,
        fmtOpt(result.toothWidths[uFdi], 2),
        uSrc,
        lFdi,
        fmtOpt(result.toothWidths[lFdi], 2),
        lSrc,
      ],
    };
  });
  const widthsTable = makeTable(
    doc,
    "Mesiodistal tooth widths (mm) & provenance",
    ["Upper FDI", "Upper Width", "Source", "Lower FDI", "Lower Width", "Source"],
    widthRows,
    { numeric: [1, 4] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Citations: Bolton WA (1958) Angle Orthod 28(3):113–130; Little RM (1975) Am J Orthod 68(5):554–563; Andrews LF (1972) Am J Orthod 62(3):296–309. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(summaryTable, widthsTable, notes);
  container.replaceChildren(stack);
}
