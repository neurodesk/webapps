// Structured HTML report renderer for Prep Checker (`#report`).
export function renderPrepCheckerReport(container, result, prepName, opposingName) {
  const doc = container.ownerDocument;
  const { metrics: m, clearance: c, quadrants: q } = result;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warn = doc.createElement("p");
  warn.className = "nd-message warning";
  warn.textContent = result.disclaimer;
  stack.append(warn);

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  const clearText = c.evaluated ? ` · Min clearance ${c.minClearanceMm.toFixed(2)} mm` : "";
  lead.textContent = `Opposing TOC ${m.totalOcclusalConvergenceDeg.toFixed(1)}° (BL ${m.buccolingualTocDeg ?? "—"}° / MD ${m.mesiodistalTocDeg ?? "—"}°) · Undercuts ${m.undercutAreaMm2.toFixed(2)} mm² (${m.undercutPct.toFixed(1)}%)${clearText}`;
  stack.append(lead);

  for (const msg of result.warnings) {
    const p = doc.createElement("p");
    p.className = "nd-message info";
    p.textContent = msg;
    stack.append(p);
  }

  const wrap = doc.createElement("div");
  wrap.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = `Crown preparation geometry (${prepName}${opposingName ? ` vs ${opposingName}` : ""})`;
  const thead = doc.createElement("thead");
  const hr = doc.createElement("tr");
  ["Metric", "Value", "Unit", "Reference / Notes"].forEach((h, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (index === 1) th.className = "nd-numeric";
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);

  const rows = [
    ["Mean opposing-wall TOC estimate", m.totalOcclusalConvergenceDeg.toFixed(2), "deg", `Goodacre (2001) target: ${result.settings.idealTocMinDeg}–${result.settings.idealTocMaxDeg}°`],
    ["Buccolingual opposing-wall TOC", m.buccolingualTocDeg !== null ? m.buccolingualTocDeg.toFixed(2) : "—", "deg", `Buccal ${q.buccal.meanWallTaperDeg ?? "—"}° + Lingual ${q.lingual.meanWallTaperDeg ?? "—"}°`],
    ["Mesiodistal opposing-wall TOC", m.mesiodistalTocDeg !== null ? m.mesiodistalTocDeg.toFixed(2) : "—", "deg", `Mesial ${q.mesial.meanWallTaperDeg ?? "—"}° + Distal ${q.distal.meanWallTaperDeg ?? "—"}° (${result.settings.toothSide} side)`],
    ["Mean signed axial-wall taper", m.meanWallTaperDeg.toFixed(2), "deg", "Area-weighted signed axial walls (-45° to +65°)"],
    ["Undercut surface area", m.undercutAreaMm2.toFixed(2), "mm²", `${m.undercutPct.toFixed(1)}% of ROI (worst ${m.worstUndercutDeg.toFixed(1)}°, includes overhangs down to -90°)`],
    [
      "Occlusal clearance (min / mean)",
      c.evaluated ? `${c.minClearanceMm.toFixed(2)} / ${c.meanClearanceMm.toFixed(2)}` : "—",
      "mm",
      c.evaluated ? `${c.insufficientReductionPct.toFixed(1)}% below ${result.settings.minClearanceMm.toFixed(2)} mm` : "Load opposing arch to evaluate",
    ],
  ];

  const tbody = doc.createElement("tbody");
  for (const cells of rows) {
    const tr = doc.createElement("tr");
    cells.forEach((text, i) => {
      const td = doc.createElement("td");
      if (i === 1) td.className = "nd-numeric";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  wrap.append(table);

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Color map: red = undercut (< -0.5° draft), green = ideal wall taper (0–12°), amber = over-tapered (12–20°), blue = occlusal table (> 20°). Citation: Goodacre CJ, Campagni WV, Aquilino SA (2001) J Prosthet Dent 85(4):363–376. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(wrap, notes);
  container.replaceChildren(stack);
}
