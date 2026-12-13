export function renderDentalSegReport(container, result, runMeta = {}) {
  container.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'nd-report-content';

  const h3 = document.createElement('h3');
  h3.textContent = 'DentalSegmentator 3D CBCT Volumetric Report';
  wrap.append(h3);

  const notice = document.createElement('p');
  notice.className = 'nd-message warning';
  notice.textContent = 'Research and educational use only — not a cleared clinical diagnostic device. Verify all segmented masks on 3-plane MPR.';
  wrap.append(notice);

  const sub = document.createElement('p');
  sub.className = 'nd-help';
  const timing = runMeta.inferenceMs ? ` · ${(runMeta.inferenceMs / 1000).toFixed(1)} s (${runMeta.backend || 'wasm'})` : '';
  sub.textContent = `Model: nnU-Net v2 3d_fullres · ${result.patchCount} patch(es) · Step ${result.options.stepSize}${timing}`;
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
  for (const h of ['Label', 'Anatomical Structure', 'Voxels', 'Volume (cm³)', 'Centroid RAS (mm)', 'Extents (mm)']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const s of result.structures) {
    const tr = document.createElement('tr');
    const cells = [
      String(s.id),
      s.name,
      s.voxelCount.toLocaleString(),
      s.present ? `${s.volumeCm3} cm³` : 'Not detected',
      s.centroidRasMm ? s.centroidRasMm.join(', ') : '—',
      s.extentsMm ? s.extentsMm.join(' × ') : '—',
    ];
    for (const text of cells) {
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
