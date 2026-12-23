function fmt(v, unit = '') {
  if (v === null || v === undefined || v === '') return 'Not measured';
  return unit ? `${v} ${unit}` : String(v);
}

function makeTable(doc, caption, headers, rows, { numeric = [] } = {}) {
  const scroll = doc.createElement('div');
  scroll.className = 'nd-table-scroll';
  const table = doc.createElement('table');
  table.className = 'nd-data-table';
  const cap = doc.createElement('caption');
  cap.textContent = caption;

  const thead = doc.createElement('thead');
  const hr = doc.createElement('tr');
  headers.forEach((h, index) => {
    const th = doc.createElement('th');
    th.scope = 'col';
    if (numeric.includes(index)) th.className = 'nd-numeric';
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);

  const tbody = doc.createElement('tbody');
  for (const row of rows) {
    const tr = doc.createElement('tr');
    row.forEach((text, index) => {
      const td = doc.createElement('td');
      if (numeric.includes(index)) td.className = 'nd-numeric';
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }

  table.append(cap, thead, tbody);
  scroll.append(table);
  return scroll;
}

export function renderCbctQaReport(container, result) {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const unit = result.intensityUnit ?? 'HU';
  const stack = doc.createElement('div');
  stack.className = 'nd-report-stack';

  const lead = doc.createElement('p');
  lead.className = 'nd-report-lead';
  lead.textContent = result.protocolName
    ? `CBCT Physics QA · ${result.protocolName}` + (result.mtf ? ` · ESF bin ${result.options.binWidthMm} mm` : '')
    : 'CBCT Physics QA · No QA ROI protocol active.';
  stack.append(lead);

  if (result.warnings.length) {
    for (const w of result.warnings) {
      const warn = doc.createElement('p');
      warn.className = 'nd-message warning';
      warn.textContent = w;
      stack.append(warn);
    }
  }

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
  stack.append(
    makeTable(
      doc,
      'CBCT Physics QA Summary',
      ['QA Domain', 'Metric', 'Measured Value'],
      rows,
      { numeric: [2] },
    ),
  );

  if (result.contrast?.inserts?.length) {
    const insertRows = result.contrast.inserts.map((ins) => [
      ins.name,
      fmt(ins.nominalHu),
      `${ins.meanHu} ± ${ins.sdHu}`,
      fmt(ins.cnr),
    ]);
    stack.append(
      makeTable(
        doc,
        'Material Insert CNR Breakdown',
        ['Material', 'Nominal (HU)', `Measured Mean ± SD (${unit})`, 'CNR'],
        insertRows,
        { numeric: [1, 2, 3] },
      ),
    );
  }

  const notes = doc.createElement('p');
  notes.className = 'nd-report-notes';
  notes.textContent = 'Pauwels et al. (2011) SEDENTEXCT CNR and Samei et al. (1998) presampled slanted-edge MTF. Research and educational physics QA tool only; not a medical device.';
  stack.append(notes);

  container.append(stack);
}
