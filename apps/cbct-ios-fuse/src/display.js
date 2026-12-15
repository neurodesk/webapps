function fmt(val, unit = '') {
  if (val == null || val === '') return 'Not measured';
  return unit ? `${val} ${unit}` : String(val);
}

export function renderFusionReport(container, result) {
  container.replaceChildren();

  const wrap = document.createElement('div');
  wrap.className = 'nd-report-content';

  const heading = document.createElement('h3');
  heading.textContent = 'CBCT-IOS Rigid Registration Report';
  wrap.append(heading);

  const note = document.createElement('p');
  note.className = 'nd-help';
  note.textContent = `Mode: ${result.options.effectiveMode} · CBCT isosurface: ${result.cbctIsoSummary.triangleCount.toLocaleString()} triangles @ ${result.cbctIsoSummary.thresholdHu} HU`;
  wrap.append(note);

  if (result.warnings.length > 0) {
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
  for (const h of ['Metric', 'Value']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  const rows = [
    ['Paired fiducials', `${result.fiducials.pairedCount} pairs`],
    ['Initial fiducial RMS (FRE)', fmt(result.fiducials.initialFreMm, 'mm')],
    ['Final fiducial RMS (FRE)', fmt(result.fiducials.finalFreMm, 'mm')],
    ['Surface-to-CBCT RMS', fmt(result.surfaceDiscrepancy.rmsMm, 'mm')],
    ['Surface median / P95', `${fmt(result.surfaceDiscrepancy.medianMm, 'mm')} / ${fmt(result.surfaceDiscrepancy.p95Mm, 'mm')}`],
    ['ICP iterations / converged', result.icp ? `${result.icp.iterations} (${result.icp.converged ? 'Yes' : 'No'})` : 'Skipped'],
    ['Rotation (Yaw / Pitch / Roll)', `${result.transform.yawDeg}° / ${result.transform.pitchDeg}° / ${result.transform.rollDeg}°`],
    ['Translation (X / Y / Z)', `${result.transform.txMm} / ${result.transform.tyMm} / ${result.transform.tzMm} mm`],
    ['Translation magnitude', fmt(result.transform.translationNormMm, 'mm')],
  ];
  for (const [k, v] of rows) {
    const tr = document.createElement('tr');
    const td1 = document.createElement('td');
    td1.textContent = k;
    const td2 = document.createElement('td');
    td2.textContent = v;
    tr.append(td1, td2);
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  container.append(wrap);
}
