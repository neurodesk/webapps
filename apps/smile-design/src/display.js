function fmt(v, unit = '') {
  if (v === null || v === undefined || v === '') return 'Not measured';
  return unit ? `${v} ${unit}` : String(v);
}

export function renderSmileDesignReport(container, result) {
  container.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-stack';

  const heading = document.createElement('div');
  heading.className = 'nd-report-heading';
  const h3 = document.createElement('h3');
  h3.textContent = 'Frontal Smile Esthetics Report';
  heading.append(h3);
  wrap.append(heading);

  const sub = document.createElement('p');
  sub.className = 'nd-report-lead';
  sub.textContent = result.referencePlane
    ? `Reference: ${result.referencePlane} · ${result.placedCount} landmarks · ${result.calibrated ? `Calibrated ${result.mmPerPx} mm/px` : 'Uncalibrated (ratios & angles only)'}`
    : 'Not measured — place landmarks on the frontal smile photograph.';
  wrap.append(sub);

  if (result.warnings.length) {
    const warn = document.createElement('div');
    warn.className = 'nd-message warning';
    warn.textContent = result.warnings.join(' ');
    wrap.append(warn);
  }

  const scroll = document.createElement('div');
  scroll.className = 'nd-table-scroll';
  const table = document.createElement('table');
  table.className = 'nd-data-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  const numericCols = new Set([1]);
  const headers = ['Esthetic Parameter', 'Measured', 'Reference / Note'];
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
  const rows = [
    ['Central incisor W/H ratio', fmt(result.proportions.centralWhRatioPct, '%'), '75–85%'],
    ['Ward RED (Lateral / Central)', fmt(result.proportions.redLateralCentralPct, '%'), '68–72%'],
    ['Ward RED (Canine / Lateral)', fmt(result.proportions.redCanineLateralPct, '%'), '68–72%'],
    ['Intercommissural cant angle', fmt(result.cant.commissureCantDeg, '°'), '0° ± 2°'],
    [
      'Facial-to-dental midline shift',
      result.midline.shiftMm !== null
        ? `${result.midline.shiftMm} mm (${result.midline.direction})`
        : result.midline.shiftPctCentralWidth !== null
          ? `${result.midline.shiftPctCentralWidth}% central width (${result.midline.direction})`
          : 'Not measured',
      'Coincident (< 2 mm)',
    ],
    [
      'Gingival zenith asymmetry (11 vs 21)',
      result.gingival.zenithAsymmetryMm !== null
        ? `${result.gingival.zenithAsymmetryMm} mm`
        : result.gingival.zenithAsymmetryPx !== null
          ? `${result.gingival.zenithAsymmetryPx} px (uncalibrated)`
          : 'Not measured',
      '< 1.0 mm',
    ],
    ['Anterior buccal corridor (13–23 vs commissures)', fmt(result.buccalCorridor.ratioPct, '%'), 'Canine-to-canine anterior proxy'],
    ['Incisal vertical display proxy', fmt(result.incisalDisplayProxy.dropRatioPct, '%'), 'Vertical offset vs commissures (not Sarver arc)'],
    [
      'Sarver (2001) smile arc',
      result.smileArc.sarverClassification || 'Not assessed (place 13/23 tips & lower lip)',
      'Incisal arc vs lower-lip curvature',
    ],
  ];
  for (const [k, v, ref] of rows) {
    const tr = document.createElement('tr');
    [k, v, ref].forEach((text, idx) => {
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
