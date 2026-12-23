function fmtVal(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'Not measured';
  return `${value}${unit === '°' ? '°' : ` ${unit}`}`;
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

export function renderCephAiReport(container, result, runMeta = {}) {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const stack = doc.createElement('div');
  stack.className = 'nd-report-stack';

  const notice = doc.createElement('p');
  notice.className = 'nd-message warning';
  notice.textContent = 'Research and educational use only — not a medical device. Visually verify all AI-detected landmarks (drag markers on the tracing view to refine).';
  stack.append(notice);

  const lead = doc.createElement('p');
  lead.className = 'nd-report-lead';
  const calLabel = result.calibrated ? `Calibrated (${result.mmPerPixel} mm/px)` : 'Uncalibrated (angular only)';
  const timing = runMeta.inferenceMs ? ` · ${runMeta.inferenceMs} ms (${runMeta.backend || 'wasm'})` : '';
  lead.textContent = `Model: ${result.model.architecture} · ${calLabel} · Facing ${result.facingDirection}${timing}`;
  stack.append(lead);

  if (result.warnings.length) {
    for (const w of result.warnings) {
      const warn = doc.createElement('p');
      warn.className = 'nd-message warning';
      warn.textContent = w;
      stack.append(warn);
    }
  }

  const measureRows = result.measurements.map((m) => [
    m.domain,
    m.label,
    fmtVal(m.value, m.unit),
    m.norm,
    m.interpretation,
  ]);
  stack.append(
    makeTable(
      doc,
      'Automatic 29-Landmark Cephalometric Analysis',
      ['Domain', 'Measurement', 'Value', 'Norm', 'Interpretation'],
      measureRows,
      { numeric: [2] },
    ),
  );

  const landmarkRows = Object.values(result.landmarks).map((lm) => [
    lm.symbol,
    lm.name,
    String(lm.x),
    String(lm.y),
    String(lm.confidence),
    lm.refined ? 'Refined' : lm.lowConfidence ? 'Low conf — verify' : 'Detected',
  ]);
  stack.append(
    makeTable(
      doc,
      'Detected CEPHA29 Landmarks (29 Points)',
      ['Symbol', 'Anatomical Landmark', 'X (px)', 'Y (px)', 'Peak Conf.', 'Status'],
      landmarkRows,
      { numeric: [2, 3, 4] },
    ),
  );

  const notes = doc.createElement('p');
  notes.className = 'nd-report-notes';
  notes.textContent = 'Drag any detected marker in the Tracing view to refine coordinates and recompute Steiner, Tweed, and McNamara measurements.';
  stack.append(notes);

  container.append(stack);
}
