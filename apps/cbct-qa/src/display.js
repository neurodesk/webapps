function fmt(v, unit = '') {
  if (v === null || v === undefined || v === '') return 'Not measured';
  return unit ? `${v} ${unit}` : String(v);
}

export function renderCbctQaReport(container, result) {
  container.replaceChildren();
  const unit = result.intensityUnit ?? 'HU';
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-content';

  const h3 = document.createElement('h3');
  h3.textContent = 'CBCT Physics QA Report';
  wrap.append(h3);

  const sub = document.createElement('p');
  sub.className = 'nd-help';
  sub.textContent = result.protocolName
    ? `Protocol: ${result.protocolName}` + (result.mtf ? ` · ESF bin ${result.options.binWidthMm} mm` : '')
    : 'No QA ROI protocol active.';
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
  for (const h of ['QA Domain', 'Metric', 'Measured Value']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  const rows = [
    ['Spatial Resolution', 'Presampled MTF50 (Samei 1998)', fmt(result.mtf?.mtf50LpMm, 'lp/mm')],
    ['Spatial Resolution', 'Presampled MTF10 (Samei 1998)', fmt(result.mtf?.mtf10LpMm, 'lp/mm')],
    ['HU Linearity', 'Linear regression R² (Pauwels 2011)', fmt(result.contrast?.linearity?.rSquared)],
    ['HU Linearity', 'Slope / Intercept', result.contrast?.linearity ? `${result.contrast.linearity.slope} / ${result.contrast.linearity.interceptHu} HU` : 'Not measured'],
    ['Uniformity & Noise', 'Center mean / Noise SD', result.uniformity ? `${result.uniformity.centerMeanHu} ${unit} / ${result.uniformity.noiseSdHu} ${unit}` : 'Not measured'],
    ['Uniformity & Noise', 'Radial cupping (rim − center)', fmt(result.uniformity?.cuppingHu, unit)],
    ['3D Geometry', 'Bead spacing X / Y / Z', result.geometry ? `${result.geometry.measuredXMm} / ${result.geometry.measuredYMm} / ${result.geometry.measuredZMm} mm` : 'Not measured'],
    ['3D Geometry', 'Max absolute geometric error', result.geometry ? `${result.geometry.maxAbsErrorMm} mm (${result.geometry.maxErrorPct}%)` : 'Not measured'],
  ];
  for (const r of rows) {
    const tr = document.createElement('tr');
    for (const text of r) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);

  if (result.contrast?.inserts?.length) {
    const h4 = document.createElement('h4');
    h4.textContent = 'Material Insert CNR Breakdown';
    wrap.append(h4);

    const t2 = document.createElement('table');
    t2.className = 'nd-table';
    const th2 = document.createElement('thead');
    const hr2 = document.createElement('tr');
    for (const h of ['Material', 'Nominal (HU)', `Measured Mean ± SD (${unit})`, 'CNR']) {
      const th = document.createElement('th');
      th.textContent = h;
      hr2.append(th);
    }
    th2.append(hr2);
    t2.append(th2);

    const tb2 = document.createElement('tbody');
    for (const ins of result.contrast.inserts) {
      const tr = document.createElement('tr');
      for (const text of [ins.name, fmt(ins.nominalHu), `${ins.meanHu} ± ${ins.sdHu}`, fmt(ins.cnr)]) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.append(td);
      }
      tb2.append(tr);
    }
    t2.append(tb2);
    wrap.append(t2);
  }

  container.append(wrap);
}
