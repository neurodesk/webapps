export function renderDentalSegReport(container, result, runMeta = {}) {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const stack = doc.createElement('div');
  stack.className = 'nd-report-stack';

  const notice = doc.createElement('p');
  notice.className = 'nd-message warning';
  notice.textContent = 'Research and educational use only — not a cleared clinical diagnostic device. Verify all segmented masks on 3-plane MPR.';
  stack.append(notice);

  const lead = doc.createElement('p');
  lead.className = 'nd-report-lead';
  const timing = runMeta.inferenceMs ? ` · ${(runMeta.inferenceMs / 1000).toFixed(1)} s (${runMeta.backend || 'wasm'})` : '';
  lead.textContent = `Model: nnU-Net v2 3d_fullres · ${result.patchCount} patch(es) · Step ${result.options.stepSize}${timing}`;
  stack.append(lead);

  if (result.warnings.length) {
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
  cap.textContent = 'DentalSegmentator 3D CBCT Volumetric Report';
  const thead = doc.createElement('thead');
  const hr = doc.createElement('tr');
  const numericCols = new Set([0, 2, 3]);
  ['Label', 'Anatomical Structure', 'Voxels', 'Volume (cm³)', 'Centroid RAS (mm)', 'Extents (mm)'].forEach((h, index) => {
    const th = doc.createElement('th');
    th.scope = 'col';
    if (numericCols.has(index)) th.className = 'nd-numeric';
    th.textContent = h;
    hr.append(th);
  });
  thead.append(hr);

  const tbody = doc.createElement('tbody');
  for (const s of result.structures) {
    const tr = doc.createElement('tr');
    const cells = [
      String(s.id),
      s.name,
      s.voxelCount.toLocaleString(),
      s.present ? `${s.volumeCm3} cm³` : 'Not detected',
      s.centroidRasMm ? s.centroidRasMm.join(', ') : '—',
      s.extentsMm ? s.extentsMm.join(' × ') : '—',
    ];
    cells.forEach((text, index) => {
      const td = doc.createElement('td');
      if (numericCols.has(index)) td.className = 'nd-numeric';
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  scroll.append(table);
  stack.append(scroll);

  const notes = doc.createElement('p');
  notes.className = 'nd-report-notes';
  notes.textContent = '5-class 3D nnU-Net v2 dental CBCT segmentation (maxilla, mandible, upper teeth, lower teeth, mandibular canal). Exported masks and STL meshes retain scanner RAS mm coordinates.';
  stack.append(notes);

  container.append(stack);
}
