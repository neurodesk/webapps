export function renderRootResorptionReport(container, result) {
  container.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-stack';

  const heading = document.createElement('div');
  heading.className = 'nd-report-heading';
  const h3 = document.createElement('h3');
  h3.textContent = 'External Apical Root Resorption (EARR) Report';
  heading.append(h3);
  wrap.append(heading);

  const note = document.createElement('p');
  note.className = 'nd-report-lead';
  note.textContent = result.calibrated
    ? `Linge & Linge (1983) crown-ratio correction · Calibrated T1 scale ${result.t1MmPerPx} mm/px`
    : 'Linge & Linge (1983) crown-ratio correction · Uncalibrated (scale-invariant % shortening only)';
  wrap.append(note);

  if (result.warnings.length) {
    const warn = document.createElement('div');
    warn.className = 'nd-message warning';
    warn.textContent = result.warnings.join(' ');
    wrap.append(warn);
  }

  if (result.teeth.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'nd-report-notes';
    empty.textContent = 'Not measured — place Incisal, CEJ, and Root Apex landmarks on both T1 and T2 radiographs for at least one tooth.';
    wrap.append(empty);
    container.append(wrap);
    return;
  }

  const scroll = document.createElement('div');
  scroll.className = 'nd-table-scroll';
  const table = document.createElement('table');
  table.className = 'nd-data-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  const numericCols = new Set([1, 2, 3]);
  const headers = ['Tooth (FDI)', 'T2 Mag.', 'Shortening (%)', 'Shortening (mm)', 'Malmgren Grade'];
  headers.forEach((h, idx) => {
    const th = document.createElement('th');
    th.scope = 'col';
    if (numericCols.has(idx)) th.className = 'nd-numeric';
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const t of result.teeth) {
    const tr = document.createElement('tr');
    const cells = [
      t.toothId,
      `${t.t2MagnificationRatio.toFixed(2)}× (CF ${t.correctionFactor.toFixed(3)})`,
      `${t.shorteningPct}%`,
      t.shorteningMm !== null ? `${t.shorteningMm} mm` : 'Not calibrated',
      t.malmgren.label,
    ];
    cells.forEach((text, idx) => {
      const td = document.createElement('td');
      if (numericCols.has(idx)) td.className = 'nd-numeric';
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  scroll.append(table);
  wrap.append(scroll);
  container.append(wrap);
}
