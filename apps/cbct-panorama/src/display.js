// Structured HTML report renderer for `#report` (.nd-viewer-report).
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  header.forEach((label, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (numeric.includes(index)) th.className = "nd-numeric";
    th.textContent = label;
    headRow.append(th);
  });
  thead.append(headRow);
  const tbody = doc.createElement("tbody");
  for (const cells of rows) {
    const tr = doc.createElement("tr");
    cells.forEach((text, index) => {
      const td = doc.createElement("td");
      if (numeric.includes(index)) td.className = "nd-numeric";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  wrapper.append(table);
  return wrapper;
}

export function renderPanoramaReport(container, run, activeIndex = null) {
  const doc = container.ownerDocument;
  const { reconstruction, inputName } = run;
  const { metrics, controlPointsMm, crossSections } = reconstruction;
  const idx =
    activeIndex !== null && activeIndex >= 0 && activeIndex < crossSections.length
      ? activeIndex
      : metrics.activeCrossSectionIndex;
  const activeSec = crossSections[idx] ?? crossSections[0];

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = DENTAL_DISCLAIMER;

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `Arch length ${metrics.totalArchLengthMm.toFixed(1)} mm · ${metrics.crossSectionCount} cross-sections (${metrics.effectiveCrossSectionSpacingMm} mm interval) · Active #${idx + 1} at ${activeSec.arcMm.toFixed(1)} mm · ${metrics.slabMode.toUpperCase()} ${metrics.slabThicknessMm} mm slab`;

  const provenanceNote = doc.createElement("p");
  provenanceNote.className = "nd-message info";
  provenanceNote.textContent = `Arch provenance: ${metrics.archProvenanceNote} Volume spacing: ${metrics.volumeSpacingMm.map((v) => v.toFixed(2)).join(" × ")} mm (${metrics.affineSource}).`;

  const summaryRows = [
    ["Total arch length", `${metrics.totalArchLengthMm.toFixed(2)} mm`],
    ["Cross-section count", `${metrics.crossSectionCount}`],
    ["Active cross-section", `#${idx + 1} / ${metrics.crossSectionCount}`],
    ["Active arc position", `${activeSec.arcMm.toFixed(2)} mm`],
    ["Cross-section BL extent", `${metrics.crossSectionWidthMm.toFixed(1)} mm`],
    ["Cross-section SI extent", `${metrics.crossSectionHeightMm.toFixed(1)} mm`],
    ["Panoramic slab", `${metrics.slabThicknessMm.toFixed(1)} mm (${metrics.slabMode})`],
    ["Panoramic resolution", `${metrics.panoramaDims[0]} × ${metrics.panoramaDims[1]} px (${metrics.resampleStepMm} mm step)`],
    ["Volume dimensions", `${metrics.volumeDims.join(" × ")} voxels`],
    ["Volume spacing", `${metrics.volumeSpacingMm.map((v) => v.toFixed(3)).join(" × ")} mm`],
    ["Affine source", metrics.affineSource],
    ["Arch spline origin", metrics.archOrigin],
  ];

  const summaryTable = makeTable(
    doc,
    `CBCT panoramic reconstruction metrics (${inputName})`,
    ["Metric", "Value"],
    summaryRows,
    { numeric: [1] },
  );

  const archRows = controlPointsMm.map((pt, index) => [
    `P${index + 1}`,
    pt[0].toFixed(2),
    pt[1].toFixed(2),
    pt[2].toFixed(2),
  ]);

  const archTable = makeTable(
    doc,
    `Arch spline control points (${controlPointsMm.length} points, patient-space mm)`,
    ["Point", "X (mm)", "Y (mm)", "Z (mm)"],
    archRows,
    { numeric: [1, 2, 3] },
  );

  const sectionRows = crossSections.map((sec) => [
    `#${sec.index + 1}`,
    sec.arcMm.toFixed(1),
    `${sec.centerMm[0].toFixed(1)}, ${sec.centerMm[1].toFixed(1)}, ${sec.centerMm[2].toFixed(1)}`,
    `${sec.widthMm.toFixed(0)} × ${sec.heightMm.toFixed(0)}`,
    sec.stats.meanHu.toFixed(0),
    sec.stats.maxHu.toFixed(0),
    `${(sec.stats.boneFraction * 100).toFixed(1)}%`,
  ]);

  const sectionsTable = makeTable(
    doc,
    `Perpendicular buccal-lingual cross-sections (${crossSections.length})`,
    ["Section", "Arc (mm)", "Center (mm)", "BL × SI (mm)", "Mean HU", "Max HU", "Bone ≥300 HU"],
    sectionRows,
    { numeric: [1, 4, 5, 6] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Citations: Angelopoulos C et al. (2008) J Oral Maxillofac Surg 66(10):2130–2135; Scarfe WC & Farman AG (2014) Oral Radiology: Principles and Interpretation, 7th ed., Mosby. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(warning, lead, provenanceNote, summaryTable, archTable, sectionsTable, notes);
  container.replaceChildren(stack);
}
