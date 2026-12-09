// Renders the SamSrf Inspect report (.nd-viewer-report) using pure SVG charts from
// charts.js and the shared imaging-workspace vocabulary (zero app CSS, zero inline styles).
import { cfProfileSvg, profileHeatmapSvg, scatterSvg, timecourseSvg } from "./charts.js";
import { mapLabel, thresholdRowLabel } from "./display.js";

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1000 || (abs > 0 && abs < 1e-3)) return value.toExponential(3);
  return Number(value.toPrecision(4)).toString();
}

function sizeRowFor(inspector) {
  const names = inspector.rowNames();
  for (const candidate of ["Sigma", "Fwhm", "Centre", "Sigma1"]) {
    if (names.includes(candidate)) return candidate;
  }
  return null;
}

function heatmapLegendHtml() {
  return [
    '<ul class="nd-chart-legend">',
    '<li><svg viewBox="0 0 12 10" aria-hidden="true"><rect class="nd-chart-band-inner" x="1" y="1" width="10" height="8" opacity="0.9"/></svg>Positive</li>',
    '<li><svg viewBox="0 0 12 10" aria-hidden="true"><rect class="nd-chart-note" x="1" y="1" width="10" height="8" opacity="0.45"/></svg>Negative</li>',
    "</ul>",
  ].join("");
}

function legendHtml(predictedLabel) {
  return [
    '<ul class="nd-chart-legend">',
    '<li><svg viewBox="0 0 18 10" aria-hidden="true"><line class="nd-chart-range" x1="0" y1="5" x2="18" y2="5" stroke-width="1.5"/></svg>Observed</li>',
    predictedLabel
      ? `<li><svg viewBox="0 0 18 10" aria-hidden="true"><line class="nd-chart-median" x1="0" y1="5" x2="18" y2="5"/></svg>${escapeHtml(predictedLabel)}</li>`
      : "",
    "</ul>",
  ].join("");
}

/**
 * Mounts and updates the interactive inspection report inside `container` (`.nd-viewer-report`).
 */
export function createInspectView(container, { onVertexChange, onPeakClick, onComparisonChange, onCompareMapChange, onDownloadCsv }) {
  container.innerHTML = [
    '<div class="nd-report-controls">',
    '  <div class="nd-field"><label id="inspectVertexLabel" for="inspectVertex">Vertex <small>0-based</small></label><input id="inspectVertex" type="number" min="0" step="1" /></div>',
    '  <button id="inspectPeak" class="nd-btn nd-btn-secondary nd-btn-sm" type="button">Peak R²</button>',
    '  <div class="nd-field"><label for="inspectComparison">Comparison</label><select id="inspectComparison">',
    '    <option value="visual-field">Visual field (x0 vs y0)</option>',
    '    <option value="ecc-size">Eccentricity vs size</option>',
    '    <option value="r2-ceiling">R² vs noise ceiling</option>',
    '    <option value="compare-results">Compare two results</option>',
    "  </select></div>",
    '  <div class="nd-field" id="inspectCompareMapField" hidden><label for="inspectCompareMap">Map</label><select id="inspectCompareMap"></select></div>',
    '  <button id="downloadTimecourse" class="nd-btn nd-btn-secondary nd-btn-sm" type="button" disabled>Download time series (.csv)</button>',
    "</div>",
    '<p id="inspectLead" class="nd-report-lead"></p>',
    '<p id="inspectNotes" class="nd-report-notes"></p>',
    '<div id="inspectCharts" class="nd-chart-grid"></div>',
    '<div class="nd-table-scroll"><table id="inspectTable" class="nd-data-table"></table></div>',
  ].join("\n");

  const vertexLabelEl = container.querySelector("#inspectVertexLabel");
  const vertexEl = container.querySelector("#inspectVertex");
  const peakBtn = container.querySelector("#inspectPeak");
  const comparisonEl = container.querySelector("#inspectComparison");
  const compareMapField = container.querySelector("#inspectCompareMapField");
  const compareMapEl = container.querySelector("#inspectCompareMap");
  const csvBtn = container.querySelector("#downloadTimecourse");
  const leadEl = container.querySelector("#inspectLead");
  const notesEl = container.querySelector("#inspectNotes");
  const chartsEl = container.querySelector("#inspectCharts");
  const tableEl = container.querySelector("#inspectTable");

  vertexEl.addEventListener("change", () => {
    const value = Number.parseInt(vertexEl.value, 10);
    if (Number.isInteger(value) && value >= 0) onVertexChange?.(value);
  });
  peakBtn.addEventListener("click", () => onPeakClick?.());
  comparisonEl.addEventListener("change", () => onComparisonChange?.(comparisonEl.value));
  compareMapEl.addEventListener("change", () => onCompareMapChange?.(compareMapEl.value));
  csvBtn.addEventListener("click", () => onDownloadCsv?.());

  function render({ inspector, compareInspector, compareLabel, outName, vertex, r2Threshold, comparison, compareMap, nvertLh = null }) {
    if (!inspector) {
      vertexEl.value = "";
      vertexEl.disabled = true;
      peakBtn.disabled = true;
      comparisonEl.disabled = true;
      compareMapField.hidden = true;
      csvBtn.disabled = true;
      leadEl.textContent = "Run an analysis or load saved SamSrf results in Inspect.";
      notesEl.textContent = "Load runs and apertures (or CF seed and template) for time series.";
      chartsEl.innerHTML = "";
      tableEl.innerHTML = "";
      return null;
    }

    vertexEl.disabled = false;
    vertexEl.max = String(inspector.vertexCount - 1);
    vertexEl.value = String(vertex);
    peakBtn.disabled = false;
    comparisonEl.disabled = false;

    const compareOption = comparisonEl.querySelector('option[value="compare-results"]');
    compareOption.disabled = !compareInspector;
    const activeComparison = comparison === "compare-results" && !compareInspector ? "visual-field" : comparison;
    comparisonEl.value = activeComparison;

    const sharedRows = compareInspector
      ? inspector.rowNames().filter((name) => compareInspector.rowValues(name) && inspector.rowUnit(name) === compareInspector.rowUnit(name))
      : [];
    compareMapField.hidden = activeComparison !== "compare-results" || !sharedRows.length;
    if (sharedRows.length) {
      const current = sharedRows.includes(compareMap) ? compareMap : (inspector.rawR2Name && sharedRows.includes(inspector.rawR2Name) ? inspector.rawR2Name : sharedRows[0]);
      compareMapEl.replaceChildren(...sharedRows.map((name) => new Option(mapLabel(name), name, false, name === current)));
      compareMap = current;
    } else if (activeComparison === "compare-results") {
      compareMapEl.replaceChildren();
      compareMap = null;
    }

    const params = inspector.parameters(vertex);
    const tc = inspector.timecourse(vertex);
    const prof = inspector.profile(vertex);
    csvBtn.disabled = !tc?.observed;

    const isVolume = inspector.space === "volume";
    const unitTitle = isVolume ? "Voxel" : "Vertex";
    vertexLabelEl.innerHTML = `${unitTitle} <small>0-based</small>`;
    const r2Val = inspector.rawR2Name ? params.values[inspector.rawR2Name] : NaN;
    const bilateralSide = !isVolume && Number.isInteger(nvertLh) && nvertLh > 0 && nvertLh < inspector.vertexCount
      ? (vertex < nvertLh ? `LH #${vertex + 1}` : `RH #${vertex - nvertLh + 1}`)
      : null;
    const leadParts = [
      outName,
      isVolume && params.ijk
        ? `Voxel ${vertex} (${params.ijk.join(", ")})`
        : bilateralSide
          ? `Vertex ${vertex} (${bilateralSide})`
          : `Vertex ${vertex} (MATLAB #${params.matlabIndex})`,
    ];
    if (inspector.rawR2Name) leadParts.push(`R² = ${formatNumber(r2Val)}`);
    if (Number.isFinite(params.values.Polar)) leadParts.push(`Polar = ${formatNumber(params.values.Polar)}°`);
    if (Number.isFinite(params.values.Eccentricity)) leadParts.push(`Ecc = ${formatNumber(params.values.Eccentricity)}°`);
    if (params.seedMatlabIndex !== null) leadParts.push(`Peak seed Vx = ${params.seedMatlabIndex}`);
    leadEl.textContent = leadParts.join(" · ");
    notesEl.textContent = tc?.note ?? "";

    const figures = [];
    // 1. Time series figure
    const tcCaption = tc?.analysis === "cf"
      ? `Observed vs. peak seed time series${Number.isFinite(tc.traceR2) ? ` · r² = ${formatNumber(tc.traceR2)}` : ""}`
      : `Observed vs. predicted time series${Number.isFinite(tc?.traceR2) ? ` · r² = ${formatNumber(tc.traceR2)}` : ""}`;
    figures.push([
      '<figure class="nd-chart-figure">',
      `  <figcaption>${escapeHtml(tcCaption)}</figcaption>`,
      tc?.observed
        ? timecourseSvg({
          times: tc.times,
          observed: tc.observed,
          predicted: tc.predicted,
          predictedLabel: tc.predictedLabel ?? "Predicted",
          xLabel: tc.analysis === "cf" ? "Volume" : "Time (s)",
          ariaLabel: tcCaption,
        }) + legendHtml(tc.predicted ? (tc.predictedLabel ?? "Predicted") : null)
        : `<p class="nd-report-notes">${escapeHtml(tc?.note ?? "No time series available.")}</p>`,
      "</figure>",
    ].join(""));

    // 2. Spatial profile figure
    if (prof.kind === "2d-prf") {
      const hasNegative = prof.grid.some((value) => Number.isFinite(value) && value < 0);
      figures.push([
        '<figure class="nd-chart-figure">',
        `  <figcaption>${escapeHtml(prof.note)}</figcaption>`,
        profileHeatmapSvg({ grid: prof.grid, side: prof.side, height: prof.height ?? prof.side, extent: prof.extent, peak: prof.peak, ariaLabel: prof.note }),
        hasNegative ? heatmapLegendHtml() : "",
        "</figure>",
      ].join(""));
    } else if (prof.kind === "cf-seed-profile") {
      figures.push([
        '<figure class="nd-chart-figure">',
        `  <figcaption>${escapeHtml(prof.note)}</figcaption>`,
        cfProfileSvg({ points: prof.points, peakIndex: prof.peakIndex, extent: prof.extent, ariaLabel: prof.note }),
        "</figure>",
      ].join(""));
    }

    const filterLabel = thresholdRowLabel(inspector.thresholdR2Name ?? inspector.rawR2Name);
    // 3. Comparison scatter figure
    let scatterCaption = "";
    let scatterMarkup = "";
    if (activeComparison === "compare-results" && compareInspector && compareMap) {
      try {
        const cmp = inspector.compareWith(compareInspector, compareMap, { r2Threshold, selectedVertex: vertex });
        const stats = Number.isFinite(cmp.mae)
          ? (cmp.circular
            ? `${Number.isFinite(cmp.pearsonR) ? `, r_circ = ${formatNumber(cmp.pearsonR)}` : ""}, circular MAE = ${formatNumber(cmp.mae)}°`
            : `${Number.isFinite(cmp.pearsonR) ? `, r = ${formatNumber(cmp.pearsonR)}` : ""}, MAE = ${formatNumber(cmp.mae)}`)
          : "";
        const compareFilter = thresholdRowLabel(compareInspector.thresholdR2Name ?? compareInspector.rawR2Name);
        const cmpFilter = filterLabel && compareFilter && filterLabel !== compareFilter
          ? `${filterLabel} / ${compareFilter}`
          : (filterLabel ?? compareFilter);
        scatterCaption = `${mapLabel(compareMap)}: ${outName} vs ${compareLabel}${cmpFilter ? ` (${cmpFilter} > ${r2Threshold.toFixed(2)})` : ""} · n = ${cmp.count}${stats}`;
        scatterMarkup = scatterSvg({
          points: cmp.points,
          xLabel: outName,
          yLabel: compareLabel,
          identity: true,
          selectedVertex: vertex,
          ariaLabel: scatterCaption,
        });
      } catch (error) {
        scatterCaption = "Result comparison unavailable";
        scatterMarkup = `<p class="nd-report-notes">${escapeHtml(error.message)}</p>`;
      }
    } else if (activeComparison === "compare-results" && compareInspector && !compareMap) {
      scatterCaption = "Result comparison unavailable";
      scatterMarkup = '<p class="nd-report-notes">No unit-compatible shared maps exist between these two results.</p>';
    } else if (activeComparison === "ecc-size") {
      const sizeRow = sizeRowFor(inspector);
      if (sizeRow && inspector.rowValues("Eccentricity")) {
        const sc = inspector.scatter("Eccentricity", sizeRow, { r2Threshold, selectedVertex: vertex });
        const sizeLabel = sizeRow === "Fwhm" && inspector.analysis === "cf" ? "CF FWHM (mm)" : mapLabel(sizeRow);
        scatterCaption = `Eccentricity vs. ${sizeLabel}${filterLabel ? ` (${filterLabel} > ${r2Threshold.toFixed(2)})` : ""} · n = ${sc.count}${Number.isFinite(sc.pearsonR) ? `, r = ${formatNumber(sc.pearsonR)}` : ""}`;
        scatterMarkup = scatterSvg({
          points: sc.points,
          xLabel: "Eccentricity (°)",
          yLabel: sizeLabel,
          selectedVertex: vertex,
          ariaLabel: scatterCaption,
        });
      } else {
        scatterCaption = "Eccentricity vs. size unavailable";
        scatterMarkup = '<p class="nd-report-notes">This result does not contain both eccentricity and a size map.</p>';
      }
    } else if (activeComparison === "r2-ceiling") {
      if (inspector.rowValues("Noise Ceiling") && inspector.rawR2Name) {
        const sc = inspector.scatter("Noise Ceiling", inspector.rawR2Name, { r2Threshold, selectedVertex: vertex });
        scatterCaption = `R² vs. Noise Ceiling${filterLabel ? ` (${filterLabel} > ${r2Threshold.toFixed(2)})` : ""} · n = ${sc.count}${Number.isFinite(sc.pearsonR) ? `, r = ${formatNumber(sc.pearsonR)}` : ""}`;
        scatterMarkup = scatterSvg({
          points: sc.points,
          xLabel: "Noise Ceiling",
          yLabel: "R²",
          identity: true,
          selectedVertex: vertex,
          ariaLabel: scatterCaption,
        });
      } else {
        scatterCaption = "R² vs. Noise Ceiling unavailable";
        scatterMarkup = '<p class="nd-report-notes">Noise Ceiling requires two or more averaged runs.</p>';
      }
    } else {
      const sc = inspector.scatter("x0", "y0", { r2Threshold, selectedVertex: vertex });
      scatterCaption = `Visual field coverage${filterLabel ? ` (${filterLabel} > ${r2Threshold.toFixed(2)})` : ""} · n = ${sc.count}`;
      scatterMarkup = scatterSvg({
        points: sc.points,
        xLabel: "x0 (°)",
        yLabel: "y0 (°)",
        symmetric: true,
        selectedVertex: vertex,
        ariaLabel: scatterCaption,
      });
    }
    figures.push(`<figure class="nd-chart-figure"><figcaption>${escapeHtml(scatterCaption)}</figcaption>${scatterMarkup}</figure>`);
    chartsEl.innerHTML = figures.join("");

    // 4. Parameter table
    const rows = [
      [`${unitTitle} (0-based)`, String(vertex)],
      [isVolume ? "Linear index (MATLAB 1-based)" : "Vertex (MATLAB 1-based)", String(params.matlabIndex)],
      ...(bilateralSide ? [["Hemisphere vertex (1-based)", bilateralSide]] : []),
      ...(params.ijk ? [["Voxel (i, j, k)", params.ijk.join(", ")]] : []),
      ...(params.mm ? [["World (mm)", params.mm.map((v) => Number(v.toFixed(2))).join(", ")]] : []),
      ["Analysed in ROI", params.analysed ? "Yes" : "No"],
    ];
    for (const [name, value] of Object.entries(params.values)) {
      rows.push([mapLabel(name), formatNumber(value)]);
    }
    if (params.seedTemplate) {
      rows.push(["Seed template x0 (°)", formatNumber(params.seedTemplate.x0)]);
      rows.push(["Seed template y0 (°)", formatNumber(params.seedTemplate.y0)]);
      if (Number.isFinite(params.seedTemplate.Polar)) rows.push(["Seed template Polar (°)", formatNumber(params.seedTemplate.Polar)]);
      if (Number.isFinite(params.seedTemplate.Eccentricity)) rows.push(["Seed template Ecc (°)", formatNumber(params.seedTemplate.Eccentricity)]);
    }
    if (Number.isFinite(tc?.traceR2)) {
      rows.push([tc.analysis === "cf" ? "Pairwise trace r²" : "Replayed trace r²", formatNumber(tc.traceR2)]);
    }
    tableEl.innerHTML = [
      `<caption>${unitTitle} ${vertex} parameters (${escapeHtml(inspector.analysis ?? "results")})</caption>`,
      "<thead><tr><th>Parameter</th><th class=\"nd-numeric\">Value</th></tr></thead>",
      "<tbody>",
      ...rows.map(([label, val]) => `<tr><td>${escapeHtml(label)}</td><td class="nd-numeric">${escapeHtml(val)}</td></tr>`),
      "</tbody>",
    ].join("");

    return tc;
  }

  return { render };
}
