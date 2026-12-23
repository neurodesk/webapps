// Structured HTML report renderer for Ceph 3D (`#report`).
function fmtOpt(v, digits = 2, suffix = "") {
  return v !== null && v !== undefined && Number.isFinite(v) ? `${v.toFixed(digits)}${suffix}` : "Not measured";
}

export function renderCeph3dReport(container, result, scanName) {
  const doc = container.ownerDocument;
  const { sagittal: s, bilateral: b, transverse: t, asymmetry: a, cants: c } = result;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warn = doc.createElement("p");
  warn.className = "nd-message warning";
  warn.textContent = result.disclaimer;
  stack.append(warn);

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `SNA ${fmtOpt(s.snaDeg, 1, "°")} · SNB ${fmtOpt(s.snbDeg, 1, "°")} · ANB ${fmtOpt(s.anbDeg, 1, "°")} · Menton dev ${fmtOpt(a.mentonDeviationMm, 2, " mm")} · Occlusal cant ${fmtOpt(c.occlusalRollCantDeg, 2, "°")}`;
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
  cap.textContent = `3D CBCT cephalometry summary (${scanName} · ${result.provenanceStatus.placedCount} landmarks · ${result.provenanceStatus.landmarkSource})`;
  const thead = doc.createElement("thead");
  const hr = doc.createElement("tr");
  ["Measurement", "Value", "Unit", "Reference / Details"].forEach((h, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (index === 1) th.className = "nd-numeric";
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);

  const rows = [
    ["SNA / SNB / ANB (3D MSP)", `${fmtOpt(s.snaDeg, 1)} / ${fmtOpt(s.snbDeg, 1)} / ${fmtOpt(s.anbDeg, 1)}`, "deg", "Norm 82° / 80° / 2°"],
    ["SN–FH / FMA", `${fmtOpt(s.snFhDeg, 1)} / ${fmtOpt(s.fmaDeg, 1)}`, "deg", "Cranial base & mandibular plane vs FH"],
    ["Ramal height (R / L / diff)", `${fmtOpt(b.ramalHeight.rightMm, 2)} / ${fmtOpt(b.ramalHeight.leftMm, 2)} / ${fmtOpt(b.ramalHeight.diffMm, 2)}`, "mm", b.ramalHeight.asymmetryPct !== null ? `Asymmetry ${b.ramalHeight.asymmetryPct.toFixed(1)}%` : "Place CoR/GoR & CoL/GoL"],
    ["Mandibular body (R / L / diff)", `${fmtOpt(b.mandibularBody.rightMm, 2)} / ${fmtOpt(b.mandibularBody.leftMm, 2)} / ${fmtOpt(b.mandibularBody.diffMm, 2)}`, "mm", "Go–Me bilateral 3D length"],
    ["Bicondylar / Bigonial / U6 width", `${fmtOpt(t.bicondylarWidthMm, 1)} / ${fmtOpt(t.bigonialWidthMm, 1)} / ${fmtOpt(t.intermolarWidthMm, 1)}`, "mm", "Transverse 3D widths"],
    ["Menton / B-point / U1 MSP shift", `${fmtOpt(a.mentonDeviationMm, 2)} / ${fmtOpt(a.bPointDeviationMm, 2)} / ${fmtOpt(a.dentalMidlineDeviationMm, 2)}`, "mm", "+Right / -Left from midsagittal plane"],
    ["Occlusal roll cant / pitch", `${fmtOpt(c.occlusalRollCantDeg, 2)} / ${fmtOpt(c.occlusalPitchDeg, 2)}`, "deg", "U6R–U6L roll & U6Mid–U1 pitch vs FH"],
    ["Bigonial roll cant / yaw", `${fmtOpt(c.bigonialRollCantDeg, 2)} / ${fmtOpt(c.bigonialYawDeg, 2)}`, "deg", "GoR–GoL orientation vs anatomical frame"],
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
    "Citation: Swennen GRJ, Schutyser FAC, Hausamen JE (2006) Three-Dimensional Cephalometry, Springer. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(wrap, notes);
  container.replaceChildren(stack);
}
