// Renders before-vs-after B0 inhomogeneity metrics, slice-by-slice comparison SVG plots,
// and shim current tables using only shared imaging-workspace.css classes.

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function fmt(v, digits = 2) {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(digits);
}

/**
 * Dual-series SVG comparison chart (unshimmed dashed vs. shimmed primary green)
 * over the full slice index range so empty slices leave clean breaks instead of
 * connecting nonadjacent slices.
 */
function buildComparisonChart({ title, sliceIndices, beforeVals, afterVals, yUnit = "Hz" }) {
  const figure = el("figure", null, "nd-chart-figure");
  figure.append(el("figcaption", title));

  const validBefore = beforeVals.filter(Number.isFinite);
  const validAfter = afterVals.filter(Number.isFinite);
  const allValid = [...validBefore, ...validAfter];
  if (!allValid.length) {
    figure.append(el("p", "No masked slices to plot.", "nd-report-notes"));
    return figure;
  }

  const width = 480;
  const height = 148;
  const left = 52;
  const right = 14;
  const top = 12;
  const bottom = 26;
  const plotW = width - left - right;
  const plotH = height - top - bottom;

  const yMin = 0;
  const yMax = Math.max(1, ...allValid) * 1.08;
  const n = sliceIndices.length;
  const xPos = (i) => (n <= 1 ? left + plotW / 2 : left + (plotW * i) / (n - 1));
  const yPos = (v) => top + plotH - (plotH * (v - yMin)) / (yMax - yMin);

  const svg = svgEl("svg", {
    class: "nd-chart",
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": title,
  });

  // Horizontal gridlines & Y labels
  for (const frac of [0, 0.5, 1]) {
    const val = yMin + frac * (yMax - yMin);
    const py = yPos(val);
    svg.append(
      svgEl("line", {
        class: frac === 0 ? "nd-chart-axis" : "nd-chart-gridline",
        x1: left,
        x2: width - right,
        y1: py,
        y2: py,
      })
    );
    const tick = svgEl("text", { x: left - 6, y: py + 3, "text-anchor": "end" });
    tick.textContent = `${val.toFixed(1)}`;
    svg.append(tick);
  }
  const unitLabel = svgEl("text", { x: left - 6, y: top - 2, "text-anchor": "end" });
  unitLabel.textContent = yUnit;
  svg.append(unitLabel);

  // Build polylines breaking cleanly across NaN/empty slices
  const makePath = (vals, cls) => {
    let d = "";
    for (let i = 0; i < n; i += 1) {
      if (!Number.isFinite(vals[i])) continue;
      const cmd = d === "" || !Number.isFinite(vals[i - 1]) ? "M" : "L";
      d += `${cmd}${xPos(i).toFixed(1)},${yPos(vals[i]).toFixed(1)} `;
    }
    if (d) svg.append(svgEl("path", { class: cls, d: d.trim(), fill: "none" }));
  };

  makePath(beforeVals, "nd-chart-level");
  makePath(afterVals, "nd-chart-median");

  // Interactive markers with native SVG tooltips
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(afterVals[i])) {
      const dot = svgEl("circle", {
        class: "nd-chart-marker",
        cx: xPos(i).toFixed(1),
        cy: yPos(afterVals[i]).toFixed(1),
        r: 2.8,
      });
      const tip = svgEl("title");
      tip.textContent = `Slice ${sliceIndices[i]}: unshimmed ${fmt(beforeVals[i])} ${yUnit} → shimmed ${fmt(afterVals[i])} ${yUnit}`;
      dot.append(tip);
      svg.append(dot);
    }
  }

  // X ticks
  const tickStep = Math.max(1, Math.ceil(n / 8));
  for (let i = 0; i < n; i += tickStep) {
    const t = svgEl("text", { x: xPos(i).toFixed(1), y: height - 8, "text-anchor": "middle" });
    t.textContent = `z=${sliceIndices[i]}`;
    svg.append(t);
  }
  if (n > 1 && (n - 1) % tickStep !== 0) {
    const t = svgEl("text", { x: xPos(n - 1).toFixed(1), y: height - 8, "text-anchor": "middle" });
    t.textContent = `z=${sliceIndices[n - 1]}`;
    svg.append(t);
  }

  figure.append(svg);

  // Legend (each swatch carries .nd-chart so shared CSS stroke rules apply)
  const legend = el("ul", null, "nd-chart-legend");
  const addLegend = (label, lineClass) => {
    const li = el("li");
    const swatch = svgEl("svg", { class: "nd-chart", viewBox: "0 0 18 10", "aria-hidden": "true" });
    swatch.append(svgEl("line", { class: lineClass, x1: 0, x2: 18, y1: 5, y2: 5 }));
    li.append(swatch, document.createTextNode(label));
    legend.append(li);
  };
  addLegend("Unshimmed B0 (dashed)", "nd-chart-level");
  addLegend("Shimmed B0 (solid)", "nd-chart-median");
  figure.append(legend);
  return figure;
}

/**
 * Single-series slice plot for a selected shim channel across target slices.
 */
function buildChannelChart({ channel, sliceCoefs, channelIndex }) {
  const figure = el("figure", null, "nd-chart-figure");
  figure.append(el("figcaption", `${channel.name} (${channel.unit}) across target slices`));
  const vals = sliceCoefs.map((row) => row[channelIndex]);
  const valid = vals.filter(Number.isFinite);
  if (!valid.length) return figure;

  const width = 480;
  const height = 132;
  const left = 56;
  const right = 14;
  const top = 12;
  const bottom = 24;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const lo = Math.min(0, ...valid);
  const hi = Math.max(0, ...valid);
  const span = hi - lo || 1;
  const n = vals.length;
  const xPos = (i) => (n <= 1 ? left + plotW / 2 : left + (plotW * i) / (n - 1));
  const yPos = (v) => top + plotH - (plotH * (v - lo)) / span;

  const svg = svgEl("svg", {
    class: "nd-chart",
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": `${channel.name} across target slices`,
  });

  for (const v of [hi, 0, lo]) {
    const py = yPos(v);
    svg.append(
      svgEl("line", {
        class: v === 0 ? "nd-chart-axis" : "nd-chart-gridline",
        x1: left,
        x2: width - right,
        y1: py,
        y2: py,
      })
    );
    const tick = svgEl("text", { x: left - 6, y: py + 3, "text-anchor": "end" });
    tick.textContent = v.toPrecision(3);
    svg.append(tick);
  }

  let d = "";
  for (let i = 0; i < n; i += 1) {
    d += `${i === 0 ? "M" : "L"}${xPos(i).toFixed(1)},${yPos(vals[i]).toFixed(1)} `;
  }
  svg.append(svgEl("path", { class: "nd-chart-median", d: d.trim(), fill: "none" }));

  const step = Math.max(1, Math.ceil(n / 8));
  for (let i = 0; i < n; i += step) {
    const t = svgEl("text", { x: xPos(i).toFixed(1), y: height - 6, "text-anchor": "middle" });
    t.textContent = `z=${i}`;
    svg.append(t);
  }
  figure.append(svg);
  return figure;
}

function buildTable(captionText, headers, rows, numericFlags) {
  const wrap = el("div", null, "nd-table-scroll");
  const tbl = el("table", null, "nd-data-table nd-wrap-words");
  if (captionText) tbl.createCaption().textContent = captionText;
  const thead = tbl.createTHead().insertRow();
  headers.forEach((h, i) => thead.append(el("th", h, numericFlags[i] ? "nd-numeric" : null)));
  const tbody = tbl.createTBody();
  for (const row of rows) {
    const tr = tbody.insertRow();
    row.forEach((cell, i) => tr.append(el("td", String(cell), numericFlags[i] ? "nd-numeric" : null)));
  }
  wrap.append(tbl);
  return wrap;
}

export function renderShimReport(container, summary) {
  container.replaceChildren();
  if (!summary) {
    container.append(el("p", "Run B0 shimming to inspect before/after metrics and slice plots.", "nd-report-notes"));
    return;
  }

  const stack = el("div", null, "nd-report-stack");
  const { overall, perSlice } = summary.metrics;
  const u = overall.unshimmed;
  const s = overall.shimmed;
  const modeLabel =
    summary.settings.shimMode === "volume"
      ? "Static (volume)"
      : `Dynamic (${summary.settings.shimMode}, factor ${summary.settings.sliceFactor})`;

  stack.append(
    el(
      "p",
      `${modeLabel} · Orders [${summary.settings.orders.join(",") || "custom"}] · ${summary.settings.optimizerMethod} · RMSE ${fmt(u.rmse)} → ${fmt(s.rmse)} Hz (${fmt(overall.rmseReductionPct, 1)}% reduction)`,
      "nd-report-lead"
    )
  );

  // Disclose geometry and scanner coordinate provenance
  const iso = summary.isocenter ?? [0, 0, 0];
  const isoSrc =
    summary.isocenterSource === "bids_sidecar"
      ? "from BIDS sidecar"
      : summary.isocenterSource === "explicit"
        ? "explicit setting"
        : "default origin (no BIDS TablePosition)";
  const gridNote =
    summary.fmapDims && summary.targetDims && summary.fmapDims.join("x") !== summary.targetDims.join("x")
      ? `Field map ${summary.fmapDims.join("×")} → target ${summary.targetDims.join("×")}. `
      : "";
  stack.append(
    el(
      "p",
      `${gridNote}Isocenter [${iso.map((v) => fmt(v, 1)).join(", ")}] mm (${isoSrc}).`,
      "nd-report-notes"
    )
  );

  if (summary.warnings?.length) {
    stack.append(el("p", summary.warnings.join(" "), "nd-report-notes"));
  }

  // 1. Overall Before vs. After ROI B0 Metrics table
  const summaryRows = [
    ["RMSE (Hz)", fmt(u.rmse), fmt(s.rmse), `${fmt(overall.rmseReductionPct, 1)}%`],
    ["STD (Hz)", fmt(u.std), fmt(s.std), `${fmt(overall.stdReductionPct, 1)}%`],
    [
      "95th percentile |B0| (Hz)",
      fmt(u.p95Abs),
      fmt(s.p95Abs),
      u.p95Abs ? `${fmt(((u.p95Abs - s.p95Abs) / u.p95Abs) * 100, 1)}%` : "—",
    ],
    [
      "MAE (Hz)",
      fmt(u.mae),
      fmt(s.mae),
      u.mae ? `${fmt(((u.mae - s.mae) / u.mae) * 100, 1)}%` : "—",
    ],
    ["Mean (Hz)", fmt(u.mean), fmt(s.mean), "—"],
    ["5th–95th span (Hz)", fmt(u.p5_p95Span), fmt(s.p5_p95Span), "—"],
    ["Max |B0| (Hz)", fmt(u.maxAbs), fmt(s.maxAbs), "—"],
    ["Masked voxels", String(u.voxels), String(s.voxels), summary.maskSource],
  ];
  stack.append(
    buildTable(
      "Whole-ROI B0 inhomogeneity (before vs. after shimming)",
      ["Metric", "Unshimmed", "Shimmed", "Change / Notes"],
      summaryRows,
      [false, true, true, true]
    )
  );

  // 2. Slice-by-slice comparison plots over full field-map slice range (NaN breaks across empty slices)
  const sliceIndices = perSlice.map((sl) => sl.slice);
  const chartGrid = el("div", null, "nd-chart-grid");
  chartGrid.append(
    buildComparisonChart({
      title: "Slice-by-slice B0 RMSE (Hz)",
      sliceIndices,
      beforeVals: perSlice.map((sl) => (sl.voxels > 0 ? sl.unshimmed.rmse : Number.NaN)),
      afterVals: perSlice.map((sl) => (sl.voxels > 0 ? sl.shimmed.rmse : Number.NaN)),
      yUnit: "Hz",
    }),
    buildComparisonChart({
      title: "Slice-by-slice B0 STD (Hz)",
      sliceIndices,
      beforeVals: perSlice.map((sl) => (sl.voxels > 0 ? sl.unshimmed.std : Number.NaN)),
      afterVals: perSlice.map((sl) => (sl.voxels > 0 ? sl.shimmed.std : Number.NaN)),
      yUnit: "Hz",
    })
  );
  stack.append(chartGrid);

  // 3. Shim coefficients summary (per channel; interactive channel plot across target slices)
  if (summary.channels.length) {
    if (summary.slices.length > 1) {
      const controls = el("div", null, "nd-report-controls");
      const field = el("div", null, "nd-field");
      const select = document.createElement("select");
      select.setAttribute("aria-label", "Plot shim channel across target slices");
      summary.channels.forEach((ch, idx) => {
        select.add(new Option(`${ch.name} (${ch.unit})`, String(idx)));
      });
      const chartHost = el("div");
      const drawCh = (idx) => {
        chartHost.replaceChildren(
          buildChannelChart({
            channel: summary.channels[idx],
            sliceCoefs: summary.sliceCoefs,
            channelIndex: idx,
          })
        );
      };
      select.onchange = () => drawCh(select.selectedIndex);
      field.append(select);
      controls.append(field);
      drawCh(0);
      stack.append(controls, chartHost);
    }

    const coefRows = summary.channels.map((ch, idx) => {
      const vals = summary.sliceCoefs.map((r) => r[idx]);
      const minV = Math.min(...vals);
      const maxV = Math.max(...vals);
      const meanV = vals.reduce((a, b) => a + b, 0) / vals.length;
      const bStr =
        Number.isFinite(ch.bounds[0]) || Number.isFinite(ch.bounds[1])
          ? `[${fmt(ch.bounds[0], 1)}, ${fmt(ch.bounds[1], 1)}]`
          : "unconstrained";
      return [
        ch.name,
        ch.order == null ? "custom" : `Order ${ch.order}`,
        ch.unit,
        summary.slices.length === 1 ? fmt(vals[0], 4) : `${fmt(meanV, 3)} (${fmt(minV, 2)}..${fmt(maxV, 2)})`,
        bStr,
      ];
    });
    stack.append(
      buildTable(
        summary.slices.length === 1
          ? "Optimal static shim coefficients"
          : "Dynamic shim coefficients summary (mean, min..max across target slices)",
        ["Channel", "Order", "Unit", "Coefficient", "Bounds"],
        coefRows,
        [false, false, false, true, true]
      )
    );
  }

  // 4. Slice-by-slice metrics table (active slices)
  const activeSlices = perSlice.filter((sl) => sl.voxels > 0);
  const sliceRows = activeSlices.map((sl) => {
    const red =
      sl.unshimmed.rmse && sl.unshimmed.rmse > 0
        ? ((sl.unshimmed.rmse - sl.shimmed.rmse) / sl.unshimmed.rmse) * 100
        : null;
    return [
      `Slice ${sl.slice}`,
      String(sl.voxels),
      fmt(sl.unshimmed.rmse),
      fmt(sl.shimmed.rmse),
      fmt(sl.unshimmed.std),
      fmt(sl.shimmed.std),
      fmt(sl.shimmed.p95Abs),
      red == null ? "—" : `${fmt(red, 1)}%`,
    ];
  });
  stack.append(
    buildTable(
      "Per-slice B0 inhomogeneity metrics (field-map slices, Hz)",
      ["Slice", "Voxels", "Unshim RMSE", "Shim RMSE", "Unshim STD", "Shim STD", "Shim p95|B0|", "RMSE Δ"],
      sliceRows,
      [false, true, true, true, true, true, true, true]
    )
  );

  container.append(stack);
}
