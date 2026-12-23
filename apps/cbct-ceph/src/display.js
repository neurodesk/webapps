// Structured HTML report renderer for `#report` (.nd-viewer-report).
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core";
import { CITATIONS } from "./config.js";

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

export function renderCephReport(container, run) {
  const doc = container.ownerDocument;
  const { synthesis, inputName, record } = run;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = DENTAL_DISCLAIMER;

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  const geometryText = synthesis.geometryLabel.includes("×")
    ? synthesis.geometryLabel
    : `${synthesis.geometryLabel} (${synthesis.magnificationFactor.toFixed(4)}×)`;
  lead.textContent = `${synthesis.viewLabel} · ${geometryText} · ${synthesis.modeLabel} · ${synthesis.width}×${synthesis.height} px · midsagittal ${synthesis.midplaneMmPerPx.toFixed(4)} mm/px`;

  const scaleInfo = doc.createElement("p");
  scaleInfo.className = "nd-message info";
  scaleInfo.textContent = `${synthesis.scaleBar.calibrationNote} Export cbct-ceph-raw.png for downstream import into ceph-tracer, pa-ceph, cvm-staging, or soft-profile (${(1 / synthesis.midplaneMmPerPx).toFixed(4)} px/mm at patient midsagittal plane).`;

  const geomRows = [
    ["View", synthesis.viewLabel],
    ["Projection geometry", synthesis.geometryLabel],
    ["Projection mode", synthesis.modeLabel],
    ["Output dimensions", `${synthesis.width} × ${synthesis.height} px`],
    ["Magnification factor (midsagittal)", `${synthesis.magnificationFactor.toFixed(4)}×`],
    ["Detector pixel pitch", `${synthesis.detectorMmPerPx.toFixed(4)} mm/px`],
    ["Midsagittal pixel pitch", `${synthesis.midplaneMmPerPx.toFixed(4)} mm/px`],
    ["Midsagittal calibration", `${(1 / synthesis.midplaneMmPerPx).toFixed(4)} px/mm`],
    [
      "Source-to-midplane distance",
      synthesis.sourceToMidplaneMm !== null ? `${synthesis.sourceToMidplaneMm} mm` : "N/A (orthogonal)",
    ],
    [
      "Midplane-to-detector distance",
      synthesis.midplaneToDetectorMm !== null ? `${synthesis.midplaneToDetectorMm} mm` : "N/A (orthogonal)",
    ],
    [
      "50 mm midsagittal scale bar",
      `${synthesis.scaleBar.bar50MmPx.toFixed(2)} px (${synthesis.scaleBar.bar10MmPx.toFixed(2)} px per 10 mm tick)`,
    ],
    [
      "Euler reorientation (yaw / pitch / roll)",
      `${synthesis.reorientationDeg.yaw.toFixed(2)}° / ${synthesis.reorientationDeg.pitch.toFixed(2)}° / ${synthesis.reorientationDeg.roll.toFixed(2)}°`,
    ],
    ["Half-skull slab overlap", `${synthesis.slabOverlapMm} mm`],
    ["Display gamma / polarity", `γ = ${synthesis.gamma.toFixed(2)} · ${synthesis.invertPolarity ? "Inverted" : "Standard"}`],
    [
      "Orientation labels",
      `L: ${synthesis.orientationLabels.left} · R: ${synthesis.orientationLabels.right} · T: ${synthesis.orientationLabels.top} · B: ${synthesis.orientationLabels.bottom}`,
    ],
    [
      "Attenuation dynamic range",
      `raw [${synthesis.dynamicRange.min}, ${synthesis.dynamicRange.max}] · window [${synthesis.dynamicRange.windowMin}, ${synthesis.dynamicRange.windowMax}]`,
    ],
    ["Input CBCT dimensions", `${synthesis.volumeInfo.dims.join(" × ")} voxels`],
    [
      "Input CBCT spacing",
      `${synthesis.volumeInfo.spacingMm.map((v) => v.toFixed(3)).join(" × ")} mm (${synthesis.volumeInfo.affineSource})`,
    ],
    [
      "Frankfort demo landmarks",
      record.results.isVerifiedPhantom ? "Verified synthetic skull phantom" : "Not auto-applied (user scan)",
    ],
  ];

  const geomTable = makeTable(
    doc,
    `CBCT-to-Ceph projection geometry & calibration (${inputName})`,
    ["Parameter", "Value"],
    geomRows,
    { numeric: [1] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent = `Citations: ${CITATIONS.map((c) => c.reference).join(" ")} ${DENTAL_DISCLAIMER}`;

  stack.append(warning, lead, scaleInfo, geomTable, notes);
  container.replaceChildren(stack);
}
