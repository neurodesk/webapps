// DOM builders for the calcium-imaging Traces report view.
import { shiftSvg, traceSvg } from "./outputs.js";

/**
 * Wraps a standalone chart SVG in a `<figure>` with `<figcaption>`, removing any redundant
 * top `<text>` header inside the SVG that merely repeats the figure caption.
 */
export function buildChartFigure(caption, svg, doc = globalThis.document) {
  const element = doc.createElement("figure");
  element.className = "nd-chart-figure";
  const title = doc.createElement("figcaption");
  title.textContent = caption;
  element.append(title);
  element.insertAdjacentHTML("beforeend", svg);
  const svgHeader = element.querySelector("svg > text");
  if (svgHeader) {
    const headerText = svgHeader.textContent.trim();
    if (headerText === caption) {
      svgHeader.remove();
    } else if (headerText.startsWith(`${caption} (`)) {
      title.textContent = headerText;
      svgHeader.remove();
    }
  }
  return element;
}

/** Builds the Traces tab report children for a completed calcium-imaging run. */
export function buildTraceReportNodes({ cells, frames, frameRate, motion, shifts }, doc = globalThis.document) {
  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  const flagged = cells.filter((cell) => cell.undefinedSamples > 0).length;
  lead.textContent = `${cells.length} ROIs${flagged ? ` · ${flagged} with a non-positive baseline (ΔF/F undefined)` : ""}`;
  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent = "Grey: ΔF/F. Green: OASIS denoised calcium. Each row has its own scale, given at the left.";
  const children = [lead, buildChartFigure("ΔF/F per ROI", traceSvg(cells, frames, frameRate), doc)];
  if (motion !== "none") children.push(buildChartFigure("Rigid shifts", shiftSvg(shifts, frameRate), doc));
  children.push(notes);
  return children;
}
