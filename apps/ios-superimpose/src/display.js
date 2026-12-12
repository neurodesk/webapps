// Structured HTML report renderer for IOS Superimpose (`#report`).
export function renderIosSuperimposeReport(container, result, t1Name, t2Name) {
  const doc = container.ownerDocument;
  const { registration: r, wear: w } = result;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warn = doc.createElement("p");
  warn.className = "nd-message warning";
  warn.textContent = result.disclaimer;
  stack.append(warn);

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `ICP RMS ${r.trimmedRmsUm.toFixed(1)} µm (det=${r.det.toFixed(3)}) · Max wear ${w.maxLossUm.toFixed(0)} µm (${w.maxLossMm.toFixed(2)} mm) · Volume loss ${w.volumeLossMm3.toFixed(2)} mm³`;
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
  cap.textContent = `Longitudinal 3D scan registration & wear metrics (${t1Name} vs ${t2Name})`;
  const thead = doc.createElement("thead");
  const hr = doc.createElement("tr");
  for (const h of ["Metric", "Value", "Unit", "Details"]) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);

  const rows = [
    ["Trimmed ICP RMS", r.trimmedRmsUm.toFixed(1), "µm", `${r.trimmedRmsMm.toFixed(4)} mm · ${r.iterations} iters · det(R)=${r.det.toFixed(4)}`],
    ["Euler rotation (Y / P / R)", `${r.yawDeg} / ${r.pitchDeg} / ${r.rollDeg}`, "deg", `Translation (${r.translationMm.join(", ")}) mm`],
    ["Maximum vertical loss", w.maxLossUm.toFixed(1), "µm", `${w.maxLossMm.toFixed(3)} mm peak wear depth`],
    ["Mean worn-region depth", w.meanWornLossUm.toFixed(1), "µm", `Threshold > ${result.settings.wearThresholdMm.toFixed(2)} mm`],
    ["Worn surface area", w.wornAreaMm2.toFixed(2), "mm²", "Integrated over triangles exceeding loss threshold"],
    ["Integrated volume loss", w.volumeLossMm3.toFixed(3), "mm³", "Area-weighted negative signed deviation integral"],
    ["Max positive deviation / gain", w.maxGainUm.toFixed(1), "µm", `Gain area ${w.gainAreaMm2.toFixed(2)} mm² (${w.volumeGainMm3.toFixed(3)} mm³)`],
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
    "Diverging color scale: blue = negative deviation (tissue loss / wear), neutral = stable (0 mm), red = positive deviation (eruption / gain). Citations: Horn BKP (1987) JOSA A 4(4):629–642; Besl PJ & McKay ND (1992) IEEE TPAMI 14(2):239–256; O'Toole S et al. (2019) Dent Mater 35(3):495–502. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(wrap, notes);
  container.replaceChildren(stack);
}
