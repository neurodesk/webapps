function fmt(val, unit = '') {
  if (val == null || val === '') return 'Not measured';
  return unit ? `${val} ${unit}` : String(val);
}

export function renderFusionReport(container, result) {
  const doc = container.ownerDocument;
  container.replaceChildren();

  const stack = doc.createElement('div');
  stack.className = 'nd-report-stack';

  const lead = doc.createElement('p');
  lead.className = 'nd-report-lead';
  lead.textContent = `CBCT-IOS Rigid Registration · Mode: ${result.options.effectiveMode} · CBCT isosurface: ${result.cbctIsoSummary.triangleCount.toLocaleString()} triangles @ ${result.cbctIsoSummary.thresholdHu} HU`;
  stack.append(lead);

  if (result.warnings.length > 0) {
    for (const w of result.warnings) {
      const warn = doc.createElement('p');
      warn.className = 'nd-message warning';
      warn.textContent = w;
      stack.append(warn);
    }
  }

  const scroll = doc.createElement('div');
  scroll.className = 'nd-table-scroll';
  const table = doc.createElement('table');
  table.className = 'nd-data-table';
  const cap = doc.createElement('caption');
  cap.textContent = 'CBCT-IOS Rigid Registration Summary';
  const thead = doc.createElement('thead');
  const hr = doc.createElement('tr');
  ['Metric', 'Value'].forEach((h, index) => {
    const th = doc.createElement('th');
    th.scope = 'col';
    if (index === 1) th.className = 'nd-numeric';
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);

  const tbody = doc.createElement('tbody');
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
    const tr = doc.createElement('tr');
    const td1 = doc.createElement('td');
    td1.textContent = k;
    const td2 = doc.createElement('td');
    td2.className = 'nd-numeric';
    td2.textContent = v;
    tr.append(td1, td2);
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  scroll.append(table);
  stack.append(scroll);

  const notes = doc.createElement('p');
  notes.className = 'nd-report-notes';
  notes.textContent = 'Rigid Horn/ICP registration in CBCT RAS mm coordinates. Visually inspect the fused IOS contour overlay across axial, coronal, and sagittal planes. Research and educational tool only.';
  stack.append(notes);

  container.append(stack);
}
