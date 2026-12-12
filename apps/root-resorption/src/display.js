export function renderRootResorptionReport(container, result) {
  container.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-content';

  const h3 = document.createElement('h3');
  h3.textContent = 'External Apical Root Resorption (EARR) Report';
  wrap.append(h3);

  const note = document.createElement('p');
  note.className = 'nd-help';
  note.textContent = result.calibrated
    ? `Linge & Linge (1983) crown-ratio correction · Calibrated T1 scale ${result.t1MmPerPx} mm/px`
    : 'Linge & Linge (1983) crown-ratio correction · Uncalibrated (scale-invariant % shortening only)';
  wrap.append(note);

  if (result.warnings.length) {
    const ul = document.createElement('ul');
    ul.className = 'nd-warning-list';
    for (const w of result.warnings) {
      const li = document.createElement('li');
      li.textContent = w;
      ul.append(li);
    }
    wrap.append(ul);
  }

  if (result.teeth.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'Not measured — place Incisal, CEJ, and Root Apex landmarks on both T1 and T2 radiographs for at least one tooth.';
    wrap.append(empty);
    container.append(wrap);
    return;
  }

  const table = document.createElement('table');
  table.className = 'nd-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['Tooth (FDI)', 'T2 Mag.', 'Shortening (%)', 'Shortening (mm)', 'Malmgren Grade']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.append(th);
  }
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
    for (const text of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  container.append(wrap);
}
