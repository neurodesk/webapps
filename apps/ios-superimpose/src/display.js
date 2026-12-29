// Structured HTML report renderer for IOS Superimpose (`#report`).
function fmtOpt(val, digits = 2, suffix = "") {
  return val !== null && val !== undefined && Number.isFinite(val)
    ? `${val.toFixed(digits)}${suffix}`
    : "Withheld";
}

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
  lead.textContent = w.quantificationValid
    ? `ICP RMS ${r.trimmedRmsUm.toFixed(1)} µm (det=${r.det.toFixed(3)}) · Max loss ${w.maxLossUm.toFixed(0)} µm (${w.maxLossMm.toFixed(2)} mm) · Volume loss ${w.volumeLossMm3.toFixed(2)} mm³`
    : r.unitRangeSuspicious
      ? `Scan extent outside plausible mm range (T1 ${r.t1ExtentMm} mm, T2 ${r.t2ExtentMm} mm) · Quantitative wear withheld (verify scan units)`
      : `ICP RMS ${r.trimmedRmsUm.toFixed(1)} µm (converged=${r.converged}) · Quantitative wear withheld due to registration tolerance`;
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
  table.className = "nd-data-table nd-wrap-words";
  const cap = doc.createElement("caption");
  cap.textContent = `Longitudinal 3D scan registration & wear metrics (${t1Name} vs ${t2Name})`;
  const thead = doc.createElement("thead");
  const hr = doc.createElement("tr");
  ["Metric", "Value", "Unit", "Details"].forEach((h, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (index === 1) th.className = "nd-numeric";
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);

  const withheldDetail = r.unitRangeSuspicious
    ? "Withheld pending scan unit verification"
    : "Withheld pending verified convergence";
  const rows = [
    ["Trimmed ICP RMS", r.trimmedRmsUm.toFixed(1), "µm", `${r.trimmedRmsMm.toFixed(4)} mm · ${r.iterations} iters · converged=${r.converged} · det(R)=${r.det.toFixed(4)}`],
    ["Euler rotation (Yaw Z / Pitch X / Roll Y)", `${r.yawDeg} / ${r.pitchDeg} / ${r.rollDeg}`, "deg", `Translation (${r.translationMm.join(", ")}) mm · ${r.eulerConvention}`],
    ["Matched interior overlap", r.matchedFractionPct.toFixed(1), "%", "Open-border hits and out-of-range vertices excluded"],
    ["Maximum shortest signed loss", fmtOpt(w.maxLossUm, 1), "µm", w.quantificationValid ? `${w.maxLossMm.toFixed(3)} mm peak shortest signed distance` : withheldDetail],
    ["Mean worn-region depth", fmtOpt(w.meanWornLossUm, 1), "µm", w.quantificationValid ? `Threshold > ${result.settings.wearThresholdMm.toFixed(2)} mm` : withheldDetail],
    ["Baseline-projected worn area", fmtOpt(w.wornAreaMm2, 2), "mm²", w.quantificationValid ? "Exact sub-triangle clipped & baseline-normal projected" : withheldDetail],
    ["Integrated wear volume loss", fmtOpt(w.volumeLossMm3, 3), "mm³", w.quantificationValid ? "Baseline-projected negative deviation volume integral" : withheldDetail],
    ["Max positive deviation / gain", fmtOpt(w.maxGainUm, 1), "µm", w.quantificationValid ? `Gain area ${w.gainAreaMm2.toFixed(2)} mm² (${w.volumeGainMm3.toFixed(3)} mm³)` : withheldDetail],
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
    "Diverging color scale: blue = negative deviation (tissue loss / wear), neutral = stable (0 mm), red = positive deviation (eruption / gain), grey = outside matched overlap. Citations: Horn BKP (1987) JOSA A 4(4):629–642; Besl PJ & McKay ND (1992) IEEE TPAMI 14(2):239–256; O'Toole S et al. (2019) Dent Mater 35(3):495–502. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(wrap, notes);
  container.replaceChildren(stack);
}
