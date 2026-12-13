function fmtVal(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'Not measured';
  return `${value}${unit === '°' ? '°' : ` ${unit}`}`;
}

export function renderCephAiReport(container, result, runMeta = {}) {
  container.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-content';

  const h3 = document.createElement('h3');
  h3.textContent = 'Automatic 29-Landmark Cephalometric Analysis';
  wrap.append(h3);

  const notice = document.createElement('p');
  notice.className = 'nd-message warning';
  notice.textContent = 'Research and educational use only — not a medical device. Visually verify all AI-detected landmarks (drag markers on the tracing view to refine).';
  wrap.append(notice);

  const sub = document.createElement('p');
  sub.className = 'nd-help';
  const calLabel = result.calibrated ? `Calibrated (${result.mmPerPixel} mm/px)` : 'Uncalibrated (angular only)';
  const timing = runMeta.inferenceMs ? ` · ${runMeta.inferenceMs} ms (${runMeta.backend || 'wasm'})` : '';
  sub.textContent = `Model: ${result.model.architecture} · ${calLabel} · Facing ${result.facingDirection}${timing}`;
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
  table.className = 'nd-table nd-data-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['Domain', 'Measurement', 'Value', 'Norm', 'Interpretation']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const m of result.measurements) {
    const tr = document.createElement('tr');
    for (const text of [m.domain, m.label, fmtVal(m.value, m.unit), m.norm, m.interpretation]) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);

  const h4 = document.createElement('h4');
  h4.textContent = 'Detected CEPHA29 Landmarks (29 Points)';
  wrap.append(h4);

  const lt = document.createElement('table');
  lt.className = 'nd-table';
  const lth = document.createElement('thead');
  const lhr = document.createElement('tr');
  for (const h of ['Symbol', 'Anatomical Landmark', 'X (px)', 'Y (px)', 'Peak Conf.', 'Status']) {
    const th = document.createElement('th');
    th.textContent = h;
    lhr.append(th);
  }
  lth.append(lhr);
  lt.append(lth);

  const ltb = document.createElement('tbody');
  for (const lm of Object.values(result.landmarks)) {
    const tr = document.createElement('tr');
    const st = lm.refined ? 'Refined' : lm.lowConfidence ? 'Low conf — verify' : 'Detected';
    for (const text of [lm.symbol, lm.name, String(lm.x), String(lm.y), String(lm.confidence), st]) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    ltb.append(tr);
  }
  lt.append(ltb);
  wrap.append(lt);

  container.append(wrap);
}
