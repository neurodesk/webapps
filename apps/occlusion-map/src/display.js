// Structured HTML report renderer for Occlusion Map (`#report`).
export function renderOcclusionReport(container, result, upperName, lowerName) {
  const doc = container.ownerDocument;
  const m = result.metrics;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warn = doc.createElement("p");
  warn.className = "nd-message warning";
  warn.textContent = result.disclaimer;
  stack.append(warn);

  const minLabel = m.minClearanceMm !== null
    ? `${m.minClearanceMm.toFixed(3)} mm (${m.minClearanceUm.toFixed(0)} µm)`
    : "No overlap";
  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `Contact area ${m.contactAreaMm2.toFixed(2)} mm² · Min clearance ${minLabel} · Balance R ${m.rightBalancePct.toFixed(1)}% / L ${m.leftBalancePct.toFixed(1)}%`;
  stack.append(lead);

  for (const w of result.warnings) {
    const p = doc.createElement("p");
    p.className = "nd-message info";
    p.textContent = w;
    stack.append(p);
  }

  const wrap = doc.createElement("div");
  wrap.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = `3D occlusal contact & clearance summary (${upperName} vs ${lowerName}; target: ${result.settings.targetArch})`;
  const thead = doc.createElement("thead");
  const hr = doc.createElement("tr");
  ["Metric", "Value", "Unit", "Threshold / Notes"].forEach((h, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (index === 1) th.className = "nd-numeric";
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);

  const rows = [
    ["Minimum clearance", m.minClearanceMm !== null ? m.minClearanceMm.toFixed(3) : "—", "mm", m.minClearanceUm !== null ? `${m.minClearanceUm.toFixed(1)} µm (negative = penetration)` : "No matched interior points"],
    ["Matched overlap fraction", m.matchedFractionPct.toFixed(1), "%", `Interior points within ${result.settings.maxDistanceMm.toFixed(1)} mm`],
    ["Contact area", m.contactAreaMm2.toFixed(2), "mm²", `<= ${result.settings.contactThresholdMm.toFixed(2)} mm (exact clipped)`],
    ["Near-contact area", m.nearContactAreaMm2.toFixed(2), "mm²", `<= ${result.settings.nearThresholdMm.toFixed(2)} mm`],
    ["Interpenetration area", m.penetrationAreaMm2.toFixed(2), "mm²", "< 0.00 mm within matched overlap"],
    ["Right / Left contact area", `${m.rightContactAreaMm2.toFixed(2)} / ${m.leftContactAreaMm2.toFixed(2)}`, "mm²", `Balance R ${m.rightBalancePct.toFixed(1)}% / L ${m.leftBalancePct.toFixed(1)}% (asym ${m.bilateralAsymmetryPct.toFixed(1)}%, ${result.settings.xAxisConvention})`],
    ["Anterior / Posterior contact", `${m.anteriorContactAreaMm2.toFixed(2)} / ${m.posteriorContactAreaMm2.toFixed(2)}`, "mm²", "Exact clip across arch anteroposterior midpoint (+Y anterior)"],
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
    "Heatmap scale: magenta (< 0 mm penetration), red (0 mm contact), orange/amber (near contact), green/blue (open clearance), grey (outside matched overlap). Exact BVH Voronoi closest-point signed distances with open-border exclusion. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(wrap, notes);
  container.replaceChildren(stack);
}
