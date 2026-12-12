export function renderPeriapicalReport(container, result) {
  container.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-content';

  const h3 = document.createElement('h3');
  h3.textContent = 'Periapical CBCT & Estrela CBCTPAI Report';
  wrap.append(h3);

  const sub = document.createElement('p');
  sub.className = 'nd-help';
  sub.textContent = `Threshold [${result.options.lowerHu}, ${result.options.upperHu}] HU · Leak guard ${result.options.maxRadiusMm} mm · Canal opening ${result.options.detachCanal ? 'On' : 'Off'}`;
  wrap.append(sub);

  const allWarnings = [...(result.warnings || []), ...result.t1.warnings, ...(result.t2?.warnings || [])];
  if (allWarnings.length) {
    const ul = document.createElement('ul');
    ul.className = 'nd-warning-list';
    for (const w of allWarnings) {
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
  const headers = result.t2 ? ['Metric', 'Baseline (T1)', 'Follow-up (T2)'] : ['Metric', 'Baseline (T1)'];
  for (const h of headers) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  const rows = [
    ['Estrela CBCTPAI score (0–5)', result.t1.cbctpai.label, result.t2?.cbctpai.label],
    ['CBCTPAI description', result.t1.cbctpai.description, result.t2?.cbctpai.description],
    ['Max 3D Feret diameter', `${result.t1.maxDiameterMm} mm`, result.t2 ? `${result.t2.maxDiameterMm} mm` : null],
    ['3D lesion volume', `${result.t1.volumeMm3} mm³`, result.t2 ? `${result.t2.volumeMm3} mm³` : null],
    [
      'World extents (X × Y × Z)',
      `${result.t1.extentsMm.x} × ${result.t1.extentsMm.y} × ${result.t1.extentsMm.z} mm`,
      result.t2 ? `${result.t2.extentsMm.x} × ${result.t2.extentsMm.y} × ${result.t2.extentsMm.z} mm` : null,
    ],
    ['Mean attenuation', `${result.t1.meanHu ?? '—'} HU`, result.t2 ? `${result.t2.meanHu ?? '—'} HU` : null],
    [
      'Cortical E / D modifiers',
      'Not assessed automatically (review MPR)',
      result.t2 ? 'Not assessed automatically (review MPR)' : null,
    ],
    [
      'Exterior air contact voxels',
      String(result.t1.cortical.exteriorAirContactVoxels),
      result.t2 ? String(result.t2.cortical.exteriorAirContactVoxels) : null,
    ],
  ];
  for (const [label, v1, v2] of rows) {
    const tr = document.createElement('tr');
    const td0 = document.createElement('td');
    td0.textContent = label;
    const td1 = document.createElement('td');
    td1.textContent = v1;
    tr.append(td0, td1);
    if (result.t2) {
      const td2 = document.createElement('td');
      td2.textContent = v2 ?? '—';
      tr.append(td2);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);

  if (result.comparison) {
    const h4 = document.createElement('h4');
    h4.textContent = 'Serial T1 → T2 Healing Assessment';
    wrap.append(h4);

    const p = document.createElement('p');
    p.textContent = result.comparison.blocked
      ? result.comparison.healingCategory
      : `${result.comparison.healingCategory}: volume change ${result.comparison.volumeDeltaMm3} mm³ (${result.comparison.healingReductionPct ?? '—'}% reduction), max diameter change ${result.comparison.diameterDeltaMm} mm, CBCTPAI score delta ${result.comparison.cbctpaiDelta}.`;
    wrap.append(p);
  }

  container.append(wrap);
}
