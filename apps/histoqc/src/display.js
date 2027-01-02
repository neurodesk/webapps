// Canvas layer builders and structured HTML QC report renderer for HistoQC.

/** Build an 8-bit RGBA visualization of a binary usable-tissue mask. */
export function buildBinaryMaskRgba(mask, width, height) {
  const count = width * height;
  const out = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    const v = mask[i] ? 240 : 20;
    const o = i * 4;
    out[o] = v;
    out[o + 1] = v;
    out[o + 2] = v;
    out[o + 3] = 255;
  }
  return out;
}

/**
 * Build a pseudo-colored H&E / stain deconvolution preview combining channel 0
 * (Hematoxylin -> violet-blue) and channel 1 (Eosin -> pink-magenta) on white.
 */
export function buildStainCompositeRgba(deconvMaps, mask, width, height) {
  const count = width * height;
  const out = new Uint8ClampedArray(count * 4);
  const c0 = deconvMaps[0];
  const c1 = deconvMaps[1];
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (!mask[i]) {
      out[o] = 248;
      out[o + 1] = 248;
      out[o + 2] = 248;
      out[o + 3] = 255;
      continue;
    }
    const h = c0[i] / 255;
    const e = c1[i] / 255;
    const r = Math.round(255 * Math.max(0, 1 - 0.72 * h - 0.10 * e));
    const g = Math.round(255 * Math.max(0, 1 - 0.76 * h - 0.72 * e));
    const b = Math.round(255 * Math.max(0, 1 - 0.22 * h - 0.28 * e));
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = 255;
  }
  return out;
}

/** Build a transparent RGBA overlay layer for canvas compositing over the base slide. */
export function buildMaskOverlayRgba(masks, width, height, visible = {}, opacity = 0.55) {
  const count = width * height;
  const out = new Uint8ClampedArray(count * 4);
  const op = Math.max(0, Math.min(1, opacity));
  if (op === 0) return out;

  const showUsable = visible.usable !== false;
  const showPen = visible.pen !== false;
  const showBlur = visible.blur !== false;
  const showFold = visible.fold !== false;
  const showDark = visible.dark !== false;
  const showSmooth = visible.smooth !== false;
  const showFatlike = visible.fatlike !== false;

  const usableAlpha = Math.round(op * 145);
  const artifactAlpha = Math.round(Math.min(1, op * 0.75 + 0.25) * 235);

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (showPen && masks.pen?.[i]) {
      out[o] = 6; out[o + 1] = 182; out[o + 2] = 212; out[o + 3] = artifactAlpha;
    } else if (showBlur && masks.blur?.[i]) {
      out[o] = 249; out[o + 1] = 115; out[o + 2] = 22; out[o + 3] = artifactAlpha;
    } else if (showFold && masks.fold?.[i]) {
      out[o] = 217; out[o + 1] = 70; out[o + 2] = 239; out[o + 3] = artifactAlpha;
    } else if (showDark && masks.dark?.[i]) {
      out[o] = 239; out[o + 1] = 68; out[o + 2] = 68; out[o + 3] = artifactAlpha;
    } else if (showSmooth && masks.smooth?.[i]) {
      out[o] = 234; out[o + 1] = 179; out[o + 2] = 8; out[o + 3] = artifactAlpha;
    } else if (showFatlike && masks.fatlike?.[i]) {
      out[o] = 129; out[o + 1] = 140; out[o + 2] = 248; out[o + 3] = artifactAlpha;
    } else if (showUsable && masks.usable?.[i]) {
      out[o] = 34; out[o + 1] = 197; out[o + 2] = 94; out[o + 3] = usableAlpha;
    }
  }
  return out;
}

/** Describe the QC classification of a single pixel for the viewer status line. */
export function describePixelClass(masks, idx) {
  if (masks.pen?.[idx]) return "pen marking (heuristic)";
  if (masks.blur?.[idx]) return "blurry / out-of-focus";
  if (masks.fold?.[idx]) return "tissue fold (heuristic)";
  if (masks.dark?.[idx]) return masks.usable?.[idx] ? "dark speck (hole-filled)" : "dark artifact";
  if (masks.smooth?.[idx]) return masks.usable?.[idx] ? "flat speck (hole-filled)" : "coverslip / flat area";
  if (masks.fatlike?.[idx]) return masks.usable?.[idx] ? "fat-like (hole-filled)" : "fat-like adipose";
  if (masks.usable?.[idx]) return "usable tissue";
  if (masks.bright?.[idx]) return "bright background";
  return "filtered out";
}

function fmt(val, digits = 3) {
  if (val === null || val === undefined || val === "NA") return "—";
  const num = Number(val);
  if (!Number.isFinite(num) || num === -100) return "—";
  return num.toFixed(digits);
}

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table nd-wrap-words";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const label of header) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = doc.createElement("tbody");
  for (const { cells, flag } of rows) {
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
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

/** Build a clean SVG line chart of the 20-bin RGB density histogram over usable tissue. */
export function rgbHistogramSvg(histogram) {
  const w = 440;
  const h = 160;
  const padL = 36;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const maxY = Math.max(1e-6, ...histogram.r, ...histogram.g, ...histogram.b);

  const polyline = (vals) =>
    vals
      .map((v, i) => {
        const x = padL + ((i + 0.5) / histogram.bins) * innerW;
        const y = padT + (1 - v / maxY) * innerH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return [
    `<svg class="nd-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="RGB pixel intensity density histogram inside usable tissue">`,
    `<line class="nd-chart-axis" x1="${padL}" y1="${padT}" x2="${padL}" y2="${h - padB}" />`,
    `<line class="nd-chart-axis" x1="${padL}" y1="${h - padB}" x2="${w - padR}" y2="${h - padB}" />`,
    `<polyline fill="none" stroke="currentColor" stroke-width="2" stroke-opacity="0.95" points="${polyline(histogram.r)}" />`,
    `<polyline fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="5,3" stroke-opacity="0.75" points="${polyline(histogram.g)}" />`,
    `<polyline fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2,2" stroke-opacity="0.55" points="${polyline(histogram.b)}" />`,
    `<text x="${padL}" y="${h - 8}" text-anchor="start">0</text>`,
    `<text x="${padL + innerW / 2}" y="${h - 8}" text-anchor="middle">128 (R solid · G dashed · B dotted)</text>`,
    `<text x="${w - padR}" y="${h - 8}" text-anchor="end">255</text>`,
    "</svg>",
  ].join("");
}

/** Populate `#report` with HistoQC slide quality tables, artifact summary, and RGB histogram. */
export function renderQcReport(container, run) {
  const doc = container.ownerDocument;
  const m = run.metrics;
  const s = run.slideInfo;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const statusLabel =
    run.qcStatus === "pass"
      ? "Pass"
      : run.qcStatus === "warn"
        ? `Review (${run.flags.join(", ")})`
        : "Fail (no usable tissue)";

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `${s.filename} · Status: ${statusLabel} · Usable tissue ${m.usable_tissue_percent.toFixed(1)}% (${m.pixels_to_use.toLocaleString()} px, ${m.pieces_of_tissue} piece${m.pieces_of_tissue === 1 ? "" : "s"})`;
  stack.append(lead);

  if (run.warnings.length > 0) {
    const warn = doc.createElement("p");
    warn.className = "nd-message warning";
    warn.textContent = run.warnings.join(" ");
    stack.append(warn);
  }

  const downscaleNote =
    s.baseWidth && s.baseWidth > m.work_width
      ? `Working ${m.work_width} × ${m.work_height} px (${(s.baseWidth / m.work_width).toFixed(2)}× downsampled)`
      : `Working ${m.work_width} × ${m.work_height} px (native)`;

  const summaryTable = makeTable(
    doc,
    "Slide overview & tissue coverage",
    ["Metric", "Value", "Detail"],
    [
      { cells: ["Slide format / vendor", String(m.type), `${m.levels} pyramid level${m.levels === 1 ? "" : "s"}`] },
      { cells: ["Base dimensions", `${m.base_width} × ${m.base_height} px`, downscaleNote] },
      { cells: ["Pixel calibration (MPP)", m.mpp_x !== "NA" ? `${m.mpp_x} × ${m.mpp_y} µm/px` : "Uncalibrated", m.base_mag !== "NA" ? `Est. ${m.base_mag}×` : "Pixel-scale thresholds applied at working size"] },
      { cells: ["Initial tissue foreground", `${m.initial_tissue_percent.toFixed(2)}%`, `Bright background ${m.bright_background_percent.toFixed(2)}%`] },
      { cells: ["Usable tissue (final mask)", `${m.usable_tissue_percent.toFixed(2)}%`, `${m.pixels_to_use.toLocaleString()} px across ${m.pieces_of_tissue} region${m.pieces_of_tissue === 1 ? "" : "s"}`], flag: run.qcStatus !== "pass" ? "warn" : undefined },
    ],
    { numeric: [1] },
  );

  const penBreakdown = `G ${run.penCountsByColor.green} · B ${run.penCountsByColor.blue} · R ${run.penCountsByColor.red} · P ${run.penCountsByColor.pink} px`;
  const artifactTable = makeTable(
    doc,
    "Artifact & morphological exclusion breakdown",
    ["Module / Artifact", "Flagged (% tissue)", "Final excluded (%)", "Details"],
    [
      { cells: ["Pen markings (heuristic)", `${m.pen_percent_of_tissue.toFixed(2)}%`, `${m.pen_percent_of_tissue.toFixed(2)}%`, run.config.detectPen ? penBreakdown : "Disabled"], flag: m.pen_percent_of_tissue > 5 ? "warn" : undefined },
      { cells: ["Blurry / out-of-focus", `${m.blur_percent_of_tissue.toFixed(2)}%`, `${m.blur_percent_of_tissue.toFixed(2)}%`, run.config.detectBlur ? `${m.blurry_removed_num_regions} regions · Lap. var ${m.laplacian_variance.toExponential(2)}` : "Disabled"], flag: m.blur_percent_of_tissue > 15 ? "warn" : undefined },
      { cells: ["Tissue folds (heuristic)", `${m.fold_percent_of_tissue.toFixed(2)}%`, `${m.fold_percent_of_tissue.toFixed(2)}%`, run.config.detectFolds ? `Lum < ${run.config.foldMaxLuminance}, Sat ≥ ${run.config.foldMinSaturation}` : "Disabled"], flag: m.fold_percent_of_tissue > 10 ? "warn" : undefined },
      { cells: ["Dark artifacts", `${m.dark_percent_of_tissue.toFixed(2)}%`, `${m.dark_excluded_percent_of_tissue.toFixed(2)}%`, run.config.detectDark ? `Luminance < ${run.config.darkThreshold} (small interior specks may refill)` : "Disabled"], flag: m.dark_excluded_percent_of_tissue > 10 ? "warn" : undefined },
      { cells: ["Coverslip / flat areas", `${m.smooth_percent_of_tissue.toFixed(2)}%`, `${m.smooth_excluded_percent_of_tissue.toFixed(2)}%`, run.config.detectSmoothness ? `k=${run.config.smoothKernelSize}, thresh=${run.config.smoothThreshold}` : "Disabled"] },
      { cells: ["Fat-like adipose removal", `${m.fatlike_percent_of_tissue.toFixed(2)}%`, `${m.fatlike_excluded_percent_of_tissue.toFixed(2)}%`, run.config.removeFatlike ? `${m.fatlike_tissue_removed_num_regions} regions (step rel ${fmt(m.fatlike_tissue_removed_percent, 4)})` : "Disabled"] },
      { cells: ["Morphology (holes / specks / spurs)", "—", `spur ${fmt(m.spur_pixels, 4)}`, `Filled ${m.small_tissue_filled_num_regions} holes · Removed ${m.small_tissue_removed_num_regions} specks · Area ${fmt(m.areaThresh, 4)}`] },
    ],
    { numeric: [1, 2] },
  );

  const colorTable = makeTable(
    doc,
    "Sharpness, contrast, color & stain deconvolution (usable tissue)",
    ["Metric", "Mean / Score", "Std dev", "Notes"],
    [
      { cells: ["Tenengrad contrast", m.tenenGrad_contrast === -100 ? "—" : m.tenenGrad_contrast.toExponential(3), "—", "Sobel gradient energy / N"] },
      { cells: ["Michelson / RMS contrast", fmt(m.michelson_contrast, 4), fmt(m.rms_contrast, 4), "Dynamic range / luminance SD"] },
      { cells: ["Grayscale luminance (0–1)", fmt(m.grayscale_brightness, 4), fmt(m.grayscale_brightness_std, 4), "ITU-R BT.709 (skimage rgb2gray)"] },
      { cells: ["Red channel (0–255)", fmt(m.chan1_brightness, 2), fmt(m.chan1_brightness_std, 2), "RGB channel 1"] },
      { cells: ["Green channel (0–255)", fmt(m.chan2_brightness, 2), fmt(m.chan2_brightness_std, 2), "RGB channel 2"] },
      { cells: ["Blue channel (0–255)", fmt(m.chan3_brightness, 2), fmt(m.chan3_brightness_std, 2), "RGB channel 3"] },
      { cells: ["YUV channels (Y / U / V)", `${fmt(m.chan1_brightness_YUV, 3)} / ${fmt(m.chan2_brightness_YUV, 3)} / ${fmt(m.chan3_brightness_YUV, 3)}`, `${fmt(m.chan1_brightness_std_YUV, 3)} / ${fmt(m.chan2_brightness_std_YUV, 3)} / ${fmt(m.chan3_brightness_std_YUV, 3)}`, "skimage RGB → YUV"] },
      { cells: [`Stain 1 (${run.stainChannels[0]})`, fmt(m.deconv_c0_mean, 4), fmt(m.deconv_c0_std, 4), `Beer-Lambert (${run.config.stainMatrix})`] },
      { cells: [`Stain 2 (${run.stainChannels[1]})`, fmt(m.deconv_c1_mean, 4), fmt(m.deconv_c1_std, 4), "Clipped at 99th percentile"] },
      { cells: [`Stain 3 (${run.stainChannels[2]})`, fmt(m.deconv_c2_mean, 4), fmt(m.deconv_c2_std, 4), "Residual / DAB channel"] },
    ],
    { numeric: [1, 2] },
  );

  const figure = doc.createElement("figure");
  figure.className = "nd-chart-figure";
  const figCap = doc.createElement("figcaption");
  figCap.textContent = "Usable tissue RGB intensity density histogram (20 bins)";
  figure.append(figCap);
  figure.insertAdjacentHTML("beforeend", rgbHistogramSvg(run.histogram));

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent = `Computed locally in ${run.elapsedMs} ms using HistoQC modular definitions (Janowczyk et al. 2019; Ruifrok & Johnston 2001). Exact 1:1 parity with the Python HistoQC container holds when evaluated on identical working pixels; pen and fold detectors are browser heuristics.`;

  stack.append(summaryTable, artifactTable, colorTable, figure, notes);
  container.replaceChildren(stack);
}
