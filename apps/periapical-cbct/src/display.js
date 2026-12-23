export function renderPeriapicalReport(container, result) {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const stack = doc.createElement('div');
  stack.className = 'nd-report-stack';

  const lead = doc.createElement('p');
  lead.className = 'nd-report-lead';
  lead.textContent = `Periapical CBCT & Estrela CBCTPAI · Threshold [${result.options.lowerHu}, ${result.options.upperHu}] HU · Leak guard ${result.options.maxRadiusMm} mm · Canal opening ${result.options.detachCanal ? 'On' : 'Off'}`;
  stack.append(lead);

  const allWarnings = [...(result.warnings || []), ...result.t1.warnings, ...(result.t2?.warnings || [])];
  if (allWarnings.length) {
    for (const w of allWarnings) {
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
  cap.textContent = 'Periapical Lesion Volumetry & Estrela CBCTPAI';
  const thead = doc.createElement('thead');
  const hr = doc.createElement('tr');
  const headers = result.t2 ? ['Metric', 'Baseline (T1)', 'Follow-up (T2)'] : ['Metric', 'Baseline (T1)'];
  for (const h of headers) {
    const th = doc.createElement('th');
    th.scope = 'col';
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);

  const tbody = doc.createElement('tbody');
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
    const tr = doc.createElement('tr');
    const td0 = doc.createElement('td');
    td0.textContent = label;
    const td1 = doc.createElement('td');
    td1.textContent = v1;
    tr.append(td0, td1);
    if (result.t2) {
      const td2 = doc.createElement('td');
      td2.textContent = v2 ?? '—';
      tr.append(td2);
    }
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  scroll.append(table);
  stack.append(scroll);

  if (result.comparison) {
    const heading = doc.createElement('div');
    heading.className = 'nd-report-heading';
    const h3 = doc.createElement('h3');
    h3.textContent = 'Serial T1 → T2 Healing Assessment';
    heading.append(h3);
    stack.append(heading);

    const p = doc.createElement('p');
    p.className = 'nd-message info';
    p.textContent = result.comparison.blocked
      ? result.comparison.healingCategory
      : `${result.comparison.healingCategory}: volume change ${result.comparison.volumeDeltaMm3} mm³ (${result.comparison.healingReductionPct ?? '—'}% reduction), max diameter change ${result.comparison.diameterDeltaMm} mm, CBCTPAI score delta ${result.comparison.cbctpaiDelta}.`;
    stack.append(p);
  }

  const notes = doc.createElement('p');
  notes.className = 'nd-report-notes';
  notes.textContent = 'Estrela et al. (2008) CBCTPAI volumetric assessment. Visually inspect segmented lesion boundaries across axial, coronal, and sagittal MPR slices. Research and educational tool only.';
  stack.append(notes);

  container.append(stack);
}
