// DOM builders for Microscope QC PSF and Field illumination reports.
import { MICROSCOPES } from "./core/optics.js";
import { beadStatus, fieldProfileLegend, fieldProfileSvg } from "./outputs.js";

const formatNumber = (value, digits = 3) => (value === null || value === undefined || !Number.isFinite(value) ? "–" : Number(value).toFixed(digits));

function table(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const element = doc.createElement("table");
  element.className = "nd-data-table";
  const title = doc.createElement("caption");
  title.textContent = caption;
  const head = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const name of header) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = name;
    headRow.append(th);
  }
  head.append(headRow);
  const body = doc.createElement("tbody");
  for (const { cells, flag } of rows) {
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
    cells.forEach((value, k) => {
      const td = doc.createElement("td");
      if (numeric.includes(k)) td.className = "nd-numeric";
      td.textContent = value;
      tr.append(td);
    });
    body.append(tr);
  }
  element.append(title, head, body);
  wrapper.append(element);
  return wrapper;
}

function paragraph(doc, className, text) {
  const p = doc.createElement("p");
  p.className = className;
  p.textContent = text;
  return p;
}

export function buildPsfReportNodes({ summary, beads, settings, halfBox, prominence }, doc = globalThis.document) {
  const lead = paragraph(doc, "nd-report-lead", `${summary.used} of ${summary.beads} beads used · lateral ${formatNumber(summary.x.mean)} / ${formatNumber(summary.y.mean)} µm, axial ${formatNumber(summary.z.mean)} µm (FWHM, mean)`);
  const axes = [["x", "Lateral x"], ["y", "Lateral y"], ["z", "Axial z"]];
  const summaryTable = table(doc, "FWHM summary (µm)", ["Axis", "Beads", "Mean", "SD", "Median", "Theory", "Mean / theory"], axes.map(([axis, label]) => {
    const s = summary[axis];
    return { cells: [label, String(s.n), formatNumber(s.mean), formatNumber(s.sd), formatNumber(s.median), formatNumber(s.theoretical), formatNumber(s.ratio, 2)], flag: s.ratio > 1.5 ? "above 1.5 × theory" : undefined };
  }).concat([{ cells: ["Lateral asymmetry", String(summary.lar.n), formatNumber(summary.lar.mean, 2), formatNumber(summary.lar.sd, 2), formatNumber(summary.lar.median, 2), "1", ""] }]), { numeric: [1, 2, 3, 4, 5, 6] });
  const beadTable = table(doc, "Beads", ["Bead", "Status", "x, y, z (px)", "FWHM x", "FWHM y", "FWHM z", "R² x", "R² y", "R² z"], beads.map((bead) => ({
    cells: [String(bead.id), beadStatus(bead), bead.z === undefined ? `${bead.peakX}, ${bead.peakY}` : `${bead.x}, ${bead.y}, ${bead.z}`, formatNumber(bead.fwhm?.x), formatNumber(bead.fwhm?.y), formatNumber(bead.fwhm?.z), formatNumber(bead.r2?.x), formatNumber(bead.r2?.y), formatNumber(bead.r2?.z)],
    flag: bead.rejection || !bead.goodFit ? "excluded" : undefined,
  })), { numeric: [3, 4, 5, 6, 7, 8] });
  const notes = paragraph(doc, "nd-report-notes", `${MICROSCOPES[settings.microscope]}, NA ${settings.na}, n ${settings.refractiveIndex}, theory ${formatNumber(settings.theory.lateral)} µm lateral and ${formatNumber(settings.theory.axial)} µm axial. Box ±${halfBox} px, prominence ${formatNumber(prominence, 1)}, minimum R² ${settings.minR2}. Bold rows are flagged or left out.`);
  return [lead, summaryTable, beadTable, notes];
}

/**
 * Builds the Field illumination report nodes with the profile legend nested inside `<figure>`.
 */
export function buildFieldReportNodes({ field, settings }, doc = globalThis.document) {
  const lead = paragraph(doc, "nd-report-lead", `Uniformity ${formatNumber(field.uniformity, 1)} % · field uniformity ${formatNumber(field.fieldUniformity, 1)} % · centering accuracy ${formatNumber(field.centeringAccuracy, 1)} %`);
  const metrics = table(doc, "Field illumination", ["Metric", "Value (%)"], [
    { cells: ["Uniformity", formatNumber(field.uniformity, 1)], flag: field.uniformity < 50 ? "below 50 %" : undefined },
    { cells: ["Field uniformity", formatNumber(field.fieldUniformity, 1)] },
    { cells: ["Centering accuracy", formatNumber(field.centeringAccuracy, 1)], flag: field.centeringAccuracy < 50 ? "below 50 %" : undefined },
  ], { numeric: [1] });
  const points = table(doc, "Reference points", ["Point", "x, y (px)", "Intensity", "Relative", "To centre (px)"], field.points.map((point) => ({
    cells: [point.name, `${formatNumber(point.x, 1)}, ${formatNumber(point.y, 1)}`, formatNumber(point.intensity, 1), formatNumber(point.relative, 3), formatNumber(point.distanceToCentre, 1)],
  })), { numeric: [2, 3, 4] });
  const figure = doc.createElement("figure");
  figure.className = "nd-chart-figure";
  const caption = doc.createElement("figcaption");
  caption.textContent = "Intensity profiles, relative to the maximum";
  figure.append(caption);
  figure.insertAdjacentHTML("beforeend", fieldProfileSvg(field));
  const legend = doc.createElement("ul");
  legend.className = "nd-chart-legend";
  for (const { label, dash } of fieldProfileLegend()) {
    const item = doc.createElement("li");
    item.insertAdjacentHTML("beforeend", `<svg viewBox="0 0 18 10" aria-hidden="true"><line x1="0" x2="18" y1="5" y2="5" stroke="currentColor" stroke-width="1.5"${dash ? ` stroke-dasharray="${dash}"` : ""}/></svg>`);
    item.append(label);
    legend.append(item);
  }
  figure.append(legend);
  const notes = paragraph(doc, "nd-report-notes", `${settings.blur ? "Gaussian blur σ = 2 px. " : ""}Reference: ${settings.referenceZone ? `${100 - settings.step}–100 % zone, ${field.referencePixels} pixels` : "brightest pixel"}. Bold rows are below MetroloJ_QC's 50 % tolerance.${field.saturatedPixels ? ` ${field.saturatedPixels} pixels are saturated.` : ""}`);
  return [lead, metrics, figure, points, notes];
}
