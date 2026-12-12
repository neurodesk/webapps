function fmt(v, unit = '') {
  if (v === null || v === undefined || v === '') return 'Not measured';
  return unit ? `${v} ${unit}` : String(v);
}

export function renderSmileDesignReport(container, result) {
  container.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-content';

  const h3 = document.createElement('h3');
  h3.textContent = 'Frontal Smile Esthetics Report';
  wrap.append(h3);

  const sub = document.createElement('p');
  sub.className = 'nd-help';
  sub.textContent = result.referencePlane
    ? `Reference: ${result.referencePlane} · ${result.placedCount} landmarks · ${result.calibrated ? `Calibrated ${result.mmPerPx} mm/px` : 'Uncalibrated (ratios & angles only)'}`
    : 'Not measured — place landmarks on the frontal smile photograph.';
  wrap.append(sub);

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

  const table = document.createElement('table');
  table.className = 'nd-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['Esthetic Parameter', 'Measured', 'Reference / Note']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.append(th);
  }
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
    for (const text of [k, v, ref]) {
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
