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
  lead.textContent = `TOC ${m.totalOcclusalConvergenceDeg.toFixed(1)}° (wall ${m.meanWallTaperDeg.toFixed(1)}°) · Undercuts ${m.undercutAreaMm2.toFixed(2)} mm² (${m.undercutPct.toFixed(1)}%)${clearText}`;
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
  for (const h of ["Metric", "Value", "Unit", "Reference / Notes"]) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);

  const rows = [
    ["Total occlusal convergence (TOC)", m.totalOcclusalConvergenceDeg.toFixed(2), "deg", `Goodacre (2001) target: ${result.settings.idealTocMinDeg}–${result.settings.idealTocMaxDeg}°`],
    ["Mean single-wall axial taper", m.meanWallTaperDeg.toFixed(2), "deg", "Area-weighted positive axial walls"],
    ["Undercut surface area", m.undercutAreaMm2.toFixed(2), "mm²", `${m.undercutPct.toFixed(1)}% of axial wall (worst ${m.worstUndercutDeg.toFixed(1)}°)`],
    ["Buccal / Lingual wall taper", `${q.buccal.meanWallTaperDeg ?? "—"} / ${q.lingual.meanWallTaperDeg ?? "—"}`, "deg", `Undercut ${q.buccal.undercutAreaMm2} / ${q.lingual.undercutAreaMm2} mm²`],
    ["Mesial / Distal wall taper", `${q.mesial.meanWallTaperDeg ?? "—"} / ${q.distal.meanWallTaperDeg ?? "—"}`, "deg", `Undercut ${q.mesial.undercutAreaMm2} / ${q.distal.undercutAreaMm2} mm²`],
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
    "Color map: red = undercut (< 0° draft), green = ideal wall taper (0–12°), amber = over-tapered (12–20°), blue = occlusal table (> 20°). Citation: Goodacre CJ, Campagni WV, Aquilino SA (2001) J Prosthet Dent 85(4):363–376. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(wrap, notes);
  container.replaceChildren(stack);
}
