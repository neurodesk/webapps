// Interactive 2D/3D MRSI / CSI metabolite map viewer + voxel spectrum inspector.
// Uses shared design-system controls and canvas rendering (zero hardcoded UI CSS colors).

import { spectrumSvg, fitSeries } from "@neurodesk/lcmodel/spectrum-plot";
import { formatConc } from "@neurodesk/lcmodel/report";

/** Viridis-inspired 6-stop perceptual colormap (data-visualization palette for canvas pixels). */
const STOPS = [
  [68, 1, 84],
  [59, 82, 139],
  [33, 145, 140],
  [94, 201, 98],
  [253, 231, 37],
];

function colormapRgb(t) {
  const c = Math.max(0, Math.min(1, t));
  const scaled = c * (STOPS.length - 1);
  const lo = Math.floor(scaled);
  const hi = Math.min(STOPS.length - 1, lo + 1);
  const f = scaled - lo;
  return [
    Math.round(STOPS[lo][0] + (STOPS[hi][0] - STOPS[lo][0]) * f),
    Math.round(STOPS[lo][1] + (STOPS[hi][1] - STOPS[lo][1]) * f),
    Math.round(STOPS[lo][2] + (STOPS[hi][2] - STOPS[lo][2]) * f),
  ];
}

function cell(doc, tag, text, attrs = {}) {
  const el = doc.createElement(tag);
  el.textContent = text;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/**
 * Mount or update the interactive MRSI viewer inside `host`.
 * Supports both preview mode (pre-fit SNR/VOI mask grid) and fitted mode
 * (metabolite concentration/ratio/%SD/QC maps + click-to-inspect fitted voxel).
 */
export function createMrsiViewer(host, { onSelectVoxel = () => {} } = {}) {
  const doc = host.ownerDocument;
  const state = {
    grid: null,
    result: null,
    metabolite: "NAA+NAAG",
    metric: "ratio",
    slice: 0,
    maxSdPercent: 20,
    selected: null, // [x, y, z]
    previewSpectrum: null,
  };

  // Build persistent DOM skeleton once.
  host.textContent = "";
  const controls = doc.createElement("div");
  controls.className = "lcm-mrsi-controls";

  const makeSelectField = (id, labelText) => {
    const wrap = doc.createElement("div");
    wrap.className = "nd-field";
    const lbl = doc.createElement("label");
    lbl.htmlFor = id;
    lbl.textContent = labelText;
    const sel = doc.createElement("select");
    sel.id = id;
    wrap.append(lbl, sel);
    return { wrap, sel };
  };

  const mapField = makeSelectField("mrsiMapSelect", "Map");
  const metricField = makeSelectField("mrsiMetricSelect", "Display");
  metricField.sel.innerHTML = [
    '<option value="ratio">Ratio</option>',
    '<option value="concentration">Concentration</option>',
    '<option value="sdPercent">CRLB (%SD)</option>',
  ].join("");

  const sdField = doc.createElement("div");
  sdField.className = "nd-field";
  const sdLbl = doc.createElement("label");
  sdLbl.htmlFor = "mrsiMaxSd";
  sdLbl.textContent = "Max %SD";
  const sdInput = doc.createElement("input");
  sdInput.id = "mrsiMaxSd";
  sdInput.type = "range";
  sdInput.min = "5";
  sdInput.max = "100";
  sdInput.step = "5";
  sdInput.value = "20";
  const sdVal = doc.createElement("span");
  sdVal.className = "nd-hint";
  sdVal.textContent = "≤ 20%";
  sdField.append(sdLbl, sdInput, sdVal);

  const sliceField = doc.createElement("div");
  sliceField.className = "nd-field";
  sliceField.hidden = true;
  const sliceLbl = doc.createElement("label");
  sliceLbl.htmlFor = "mrsiSlice";
  sliceLbl.textContent = "Slice";
  const sliceInput = doc.createElement("input");
  sliceInput.id = "mrsiSlice";
  sliceInput.type = "range";
  sliceInput.min = "0";
  sliceInput.max = "0";
  sliceInput.step = "1";
  sliceInput.value = "0";
  sliceField.append(sliceLbl, sliceInput);

  controls.append(mapField.wrap, metricField.wrap, sdField, sliceField);

  const body = doc.createElement("div");
  body.className = "lcm-mrsi-layout";

  const mapPane = doc.createElement("div");
  mapPane.className = "lcm-mrsi-map-pane";
  const canvas = doc.createElement("canvas");
  canvas.id = "mrsiCanvas";
  canvas.width = 320;
  canvas.height = 320;
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Interactive MRSI metabolite map — click or use arrow keys to inspect a voxel");
  const mapCaption = doc.createElement("p");
  mapCaption.id = "mrsiMapCaption";
  mapCaption.className = "nd-hint";
  mapPane.append(canvas, mapCaption);

  const inspectorPane = doc.createElement("div");
  inspectorPane.className = "lcm-mrsi-inspector";
  const voxTitle = doc.createElement("p");
  voxTitle.id = "mrsiVoxelTitle";
  voxTitle.className = "nd-section-title";
  const voxPlot = doc.createElement("div");
  voxPlot.id = "mrsiVoxelPlot";
  const voxTableWrap = doc.createElement("div");
  voxTableWrap.id = "mrsiVoxelTable";
  voxTableWrap.className = "nd-table-scroll";
  inspectorPane.append(voxTitle, voxPlot, voxTableWrap);

  body.append(mapPane, inspectorPane);

  const summaryWrap = doc.createElement("div");
  summaryWrap.id = "mrsiSummaryTable";

  host.append(controls, body, summaryWrap);

  function currentDims() {
    return state.result?.dims ?? state.grid?.dims ?? [1, 1, 1];
  }

  function populateMapChoices() {
    const sel = mapField.sel;
    const prev = sel.value || state.metabolite;
    sel.textContent = "";
    const options = [];
    if (state.result) {
      const preferred = ["NAA+NAAG", "Cr+PCr", "GPC+PCh", "Ins", "Glu+Gln", "NAA", "Cr", "Glu", "GABA", "Lac"];
      const seen = new Set();
      for (const n of preferred) {
        if (state.result.maps?.[n]) {
          options.push([n, n]);
          seen.add(n);
        }
      }
      for (const n of state.result.metabolites ?? []) {
        if (!seen.has(n)) options.push([n, n]);
      }
      options.push(["__snr__", "QC: Fit SNR"], ["__fwhm__", "QC: FWHM (ppm)"], ["__rawSnr__", "QC: Raw SNR"]);
    } else if (state.grid) {
      options.push(["__rawSnr__", "Preview: Raw SNR"], ["__lipid__", "Preview: Lipid ratio"]);
    }
    for (const [val, label] of options) {
      const opt = doc.createElement("option");
      opt.value = val;
      opt.textContent = label;
      sel.append(opt);
    }
    if (options.some(([v]) => v === prev)) sel.value = prev;
    else if (options.length) sel.value = options[0][0];
    state.metabolite = sel.value;
    metricField.wrap.hidden = !state.result || state.metabolite.startsWith("__");
    sdField.hidden = !state.result || state.metabolite.startsWith("__") || state.metric === "sdPercent";
  }

  function getSliceData() {
    const [nx, ny] = currentDims();
    const z = state.slice;
    const total = nx * ny;
    const vals = new Float32Array(total).fill(NaN);
    const states = new Uint8Array(total); // 0=masked, 1=valid, 2=high-SD/failed
    let unitLabel = "";

    if (state.result) {
      const key = state.metabolite;
      if (key === "__snr__") {
        unitLabel = "SNR";
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            const idx = x + nx * (y + ny * z);
            const v = state.result.qcMaps.snr[idx];
            if (Number.isFinite(v)) { vals[x + nx * y] = v; states[x + nx * y] = 1; }
          }
        }
      } else if (key === "__fwhm__") {
        unitLabel = "ppm";
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            const idx = x + nx * (y + ny * z);
            const v = state.result.qcMaps.fwhmPpm[idx];
            if (Number.isFinite(v)) { vals[x + nx * y] = v; states[x + nx * y] = 1; }
          }
        }
      } else if (key === "__rawSnr__") {
        unitLabel = "SNR";
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            const idx = x + nx * (y + ny * z);
            const v = state.result.qcMaps.rawSnr[idx];
            if (v > 0) { vals[x + nx * y] = v; states[x + nx * y] = 1; }
          }
        }
      } else {
        const entry = state.result.maps?.[key];
        const metric = state.metric;
        unitLabel = metric === "sdPercent"
          ? "%SD"
          : (metric === "ratio" && state.result.ratioTo ? `/${state.result.ratioTo}` : state.result.unit);
        if (entry) {
          const arr = metric === "ratio" ? entry.ratio : (metric === "sdPercent" ? entry.sdPercent : entry.concentration);
          const sds = entry.sdPercent;
          for (let y = 0; y < ny; y += 1) {
            for (let x = 0; x < nx; x += 1) {
              const idx = x + nx * (y + ny * z);
              const v = arr[idx];
              const sd = sds[idx];
              if (!Number.isFinite(v)) continue;
              if (metric !== "sdPercent" && Number.isFinite(sd) && sd > state.maxSdPercent) {
                states[x + nx * y] = 2;
                continue;
              }
              vals[x + nx * y] = v;
              states[x + nx * y] = 1;
            }
          }
        }
      }
    } else if (state.grid?.mask) {
      const arr = state.metabolite === "__lipid__" ? state.grid.mask.lipidRatio : state.grid.mask.snr;
      unitLabel = state.metabolite === "__lipid__" ? "lipid/metab" : "SNR";
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const idx = x + nx * (y + ny * z);
          const v = arr?.[idx] ?? 0;
          if (state.grid.mask.selected?.[idx]) {
            vals[x + nx * y] = v;
            states[x + nx * y] = 1;
          } else if (v > 0) {
            vals[x + nx * y] = v;
            states[x + nx * y] = 2;
          }
        }
      }
    }
    return { vals, states, unitLabel };
  }

  function drawMap() {
    const [nx, ny] = currentDims();
    const { vals, states, unitLabel } = getSliceData();
    const finite = [];
    for (let i = 0; i < vals.length; i += 1) {
      if (states[i] === 1 && Number.isFinite(vals[i])) finite.push(vals[i]);
    }
    finite.sort((a, b) => a - b);
    const vmin = finite.length ? finite[0] : 0;
    const vmax = finite.length ? (finite[Math.floor((finite.length - 1) * 0.98)] || finite[finite.length - 1] || 1) : 1;
    const span = Math.max(1e-12, vmax - vmin);

    const cellPx = Math.max(12, Math.min(36, Math.floor(320 / Math.max(nx, ny))));
    const w = nx * cellPx;
    const h = ny * cellPx;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const i = x + nx * y;
        const st = states[i];
        const px = x * cellPx;
        const py = y * cellPx;
        if (st === 1 && Number.isFinite(vals[i])) {
          const [r, g, b] = colormapRgb((vals[i] - vmin) / span);
          ctx.fillStyle = `rgb(${r},${g},${b})`;
        } else if (st === 2) {
          ctx.fillStyle = "rgba(128,128,128,0.28)";
        } else {
          ctx.fillStyle = "rgba(128,128,128,0.10)";
        }
        ctx.fillRect(px, py, cellPx - 1, cellPx - 1);
      }
    }

    if (state.selected && state.selected[2] === state.slice) {
      const [sx, sy] = state.selected;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(sx * cellPx + 1, sy * cellPx + 1, cellPx - 3, cellPx - 3);
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 1;
      ctx.strokeRect(sx * cellPx + 3, sy * cellPx + 3, cellPx - 7, cellPx - 7);
    }

    mapCaption.textContent = finite.length
      ? `${state.metabolite.replace(/^__|__$/g, "")} (${unitLabel}): ${formatConc(vmin)} – ${formatConc(vmax)} · ${finite.length} voxels shown`
      : "No voxels meet the current threshold.";
  }

  function drawVoxelInspector() {
    const [nx, ny] = currentDims();
    if (!state.selected) {
      voxTitle.textContent = "Click any voxel on the map to inspect its spectrum.";
      voxPlot.textContent = "";
      voxTableWrap.textContent = "";
      return;
    }
    const [x, y, z] = state.selected;
    const idx = x + nx * (y + ny * z);
    const vox = state.result?.voxels?.[idx] ?? null;

    if (vox?.status === "fitted" && vox.fit?.coord) {
      const s = vox.fit.coord.summary ?? {};
      voxTitle.textContent = `Voxel (${x}, ${y}, ${z}) · SNR ${s.snr ?? "—"} · FWHM ${s.fwhmPpm ?? "—"} ppm · Shift ${s.shiftPpm ?? "—"} ppm`;
      if (vox.fit.coord.ppm?.length) {
        voxPlot.innerHTML = spectrumSvg({
          ppm: vox.fit.coord.ppm,
          series: fitSeries(vox.fit.coord),
          range: vox.fit.range ?? [4.0, 0.2],
          height: 240,
          ariaLabel: `Fitted spectrum for voxel (${x}, ${y}, ${z})`,
        });
      } else {
        const p = state.previewSpectrum;
        if (p?.coords && p.coords[0] === x && p.coords[1] === y && p.coords[2] === z && p.spectrum?.ppm?.length) {
          voxPlot.innerHTML = spectrumSvg({
            ppm: p.spectrum.ppm,
            series: [{ values: p.spectrum.real, kind: "data", label: "Raw spectrum" }],
            range: vox.fit.range ?? [4.0, 0.2],
            height: 220,
            ariaLabel: `Spectrum for voxel (${x}, ${y}, ${z})`,
          });
        } else {
          voxPlot.textContent = "";
        }
      }
      const tbl = doc.createElement("table");
      tbl.className = "nd-data-table lcm-conc";
      const thead = doc.createElement("thead");
      const hr = doc.createElement("tr");
      for (const h of ["Metabolite", `Conc. (${vox.fit.unit})`, "%SD", vox.fit.ratioTo ? `/${vox.fit.ratioTo}` : "Ratio"]) {
        hr.append(cell(doc, "th", h));
      }
      thead.append(hr);
      const tbody = doc.createElement("tbody");
      for (const r of (vox.fit.rows ?? []).slice(0, 14)) {
        const tr = doc.createElement("tr");
        if (r.combination) tr.className = "lcm-combination";
        if (r.sdPercent > 20) tr.classList.add("lcm-uncertain");
        tr.append(
          cell(doc, "td", r.name),
          cell(doc, "td", formatConc(r.concentration)),
          cell(doc, "td", `${r.sdPercent}%`),
          cell(doc, "td", r.ratio != null ? formatConc(r.ratio) : "—"),
        );
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      voxTableWrap.textContent = "";
      voxTableWrap.append(tbl);
      return;
    }

    if (vox?.status === "failed") {
      voxTitle.textContent = `Voxel (${x}, ${y}, ${z}) — fit failed: ${vox.error ?? "unknown error"}`;
      voxPlot.textContent = "";
      voxTableWrap.textContent = "";
      return;
    }

    // Preview mode or masked voxel
    const p = state.previewSpectrum;
    const rawSnr = vox?.rawSnr ?? state.grid?.mask?.snr?.[idx] ?? 0;
    const reason = vox?.maskReason ?? state.grid?.mask?.reasons?.[idx] ?? "";
    voxTitle.textContent = `Voxel (${x}, ${y}, ${z}) · Raw SNR ${rawSnr.toFixed(1)} · ${reason}`;
    if (p?.coords && p.coords[0] === x && p.coords[1] === y && p.coords[2] === z && p.spectrum?.ppm?.length) {
      voxPlot.innerHTML = spectrumSvg({
        ppm: p.spectrum.ppm,
        series: [{ values: p.spectrum.real, kind: "data", label: "Raw spectrum" }],
        range: [4.2, 0.2],
        height: 220,
        ariaLabel: `Raw spectrum preview for voxel (${x}, ${y}, ${z})`,
      });
    } else {
      voxPlot.textContent = "";
    }
    voxTableWrap.textContent = "";
  }

  function drawSummaryTable() {
    summaryWrap.textContent = "";
    if (!state.result?.metaboliteSummaries?.length) return;
    const p = doc.createElement("p");
    p.className = "nd-section-title";
    p.textContent = `MRSI grid summary (${state.result.fittedCount} fitted voxels, %SD ≤ 20%)`;
    const tbl = doc.createElement("table");
    tbl.className = "nd-data-table lcm-group";
    const thead = doc.createElement("thead");
    const hr = doc.createElement("tr");
    const cols = ["Metabolite", "Reliable voxels", `Median (${state.result.unit})`, "IQR", ...(state.result.ratioTo ? [`Median / ${state.result.ratioTo}`] : []), "Median %SD"];
    for (const h of cols) hr.append(cell(doc, "th", h));
    thead.append(hr);
    const tbody = doc.createElement("tbody");
    for (const m of state.result.metaboliteSummaries.filter((x) => x.reliableVoxels > 0)) {
      const tr = doc.createElement("tr");
      if (m.combination) tr.className = "lcm-combination";
      tr.append(
        cell(doc, "th", m.name, { scope: "row" }),
        cell(doc, "td", String(m.reliableVoxels)),
        cell(doc, "td", m.medianConcentration != null ? formatConc(m.medianConcentration) : "—"),
        cell(doc, "td", m.iqrConcentration != null ? formatConc(m.iqrConcentration) : "—"),
        ...(state.result.ratioTo ? [cell(doc, "td", m.medianRatio != null ? formatConc(m.medianRatio) : "—")] : []),
        cell(doc, "td", m.medianSdPercent != null ? `${m.medianSdPercent}%` : "—"),
      );
      tbody.append(tr);
    }
    tbl.append(thead, tbody);
    const scrollWrap = doc.createElement("div");
    scrollWrap.className = "nd-table-scroll";
    scrollWrap.append(tbl);
    summaryWrap.append(p, scrollWrap);
  }

  function selectCoords(x, y, z) {
    const [nx, ny, nz] = currentDims();
    const cx = Math.max(0, Math.min(nx - 1, x));
    const cy = Math.max(0, Math.min(ny - 1, y));
    const cz = Math.max(0, Math.min(nz - 1, z));
    state.selected = [cx, cy, cz];
    drawMap();
    drawVoxelInspector();
    onSelectVoxel(cx, cy, cz);
  }

  canvas.addEventListener("click", (ev) => {
    const rect = canvas.getBoundingClientRect();
    const [nx, ny] = currentDims();
    const x = Math.floor(((ev.clientX - rect.left) / rect.width) * nx);
    const y = Math.floor(((ev.clientY - rect.top) / rect.height) * ny);
    selectCoords(x, y, state.slice);
  });

  canvas.addEventListener("keydown", (ev) => {
    const [nx, ny] = currentDims();
    const cur = state.selected ?? [Math.floor(nx / 2), Math.floor(ny / 2), state.slice];
    if (ev.key === "ArrowLeft") { ev.preventDefault(); selectCoords(cur[0] - 1, cur[1], state.slice); }
    else if (ev.key === "ArrowRight") { ev.preventDefault(); selectCoords(cur[0] + 1, cur[1], state.slice); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); selectCoords(cur[0], cur[1] - 1, state.slice); }
    else if (ev.key === "ArrowDown") { ev.preventDefault(); selectCoords(cur[0], cur[1] + 1, state.slice); }
  });

  mapField.sel.addEventListener("change", () => {
    state.metabolite = mapField.sel.value;
    metricField.wrap.hidden = !state.result || state.metabolite.startsWith("__");
    sdField.hidden = !state.result || state.metabolite.startsWith("__") || state.metric === "sdPercent";
    drawMap();
  });

  metricField.sel.addEventListener("change", () => {
    state.metric = metricField.sel.value;
    sdField.hidden = !state.result || state.metabolite.startsWith("__") || state.metric === "sdPercent";
    drawMap();
  });

  sdInput.addEventListener("input", () => {
    state.maxSdPercent = Number(sdInput.value);
    sdVal.textContent = `≤ ${state.maxSdPercent}%`;
    drawMap();
  });

  sliceInput.addEventListener("input", () => {
    state.slice = Number(sliceInput.value);
    drawMap();
  });

  return {
    setGrid(grid) {
      state.grid = grid;
      state.result = null;
      state.previewSpectrum = null;
      const [nx, ny, nz] = grid.dims;
      state.slice = Math.floor(nz / 2);
      sliceField.hidden = nz <= 1;
      sliceInput.max = String(Math.max(0, nz - 1));
      sliceInput.value = String(state.slice);
      populateMapChoices();
      // Select highest-SNR voxel as default preview
      let bestIdx = 0;
      let bestSnr = -1;
      for (let i = 0; i < (grid.mask?.snr?.length ?? 0); i += 1) {
        if (grid.mask.selected?.[i] && grid.mask.snr[i] > bestSnr) {
          bestSnr = grid.mask.snr[i];
          bestIdx = i;
        }
      }
      const bx = bestIdx % nx;
      const by = Math.floor(bestIdx / nx) % ny;
      const bz = Math.floor(bestIdx / (nx * ny));
      state.selected = [bx, by, bz];
      drawMap();
      drawVoxelInspector();
      drawSummaryTable();
    },
    setPreviewSpectrum(preview) {
      state.previewSpectrum = preview;
      drawVoxelInspector();
    },
    setResult(result) {
      state.result = result;
      const [nx, ny, nz] = result.dims;
      sliceField.hidden = nz <= 1;
      sliceInput.max = String(Math.max(0, nz - 1));
      if (!result.waterScaled && result.ratioTo) {
        state.metric = "ratio";
        metricField.sel.value = "ratio";
      } else {
        state.metric = "concentration";
        metricField.sel.value = "concentration";
      }
      // Switch away from pre-fit QC preview ("__rawSnr__" / "__lipid__") to the primary metabolite map.
      if (!state.metabolite || state.metabolite.startsWith("__")) {
        state.metabolite = result.maps?.["NAA+NAAG"] ? "NAA+NAAG" : (result.metabolites?.[0] ?? "__snr__");
        mapField.sel.value = state.metabolite;
      }
      populateMapChoices();
      if (result.representativeIndex != null) {
        const idx = result.representativeIndex;
        state.selected = [idx % nx, Math.floor(idx / nx) % ny, Math.floor(idx / (nx * ny))];
        state.slice = state.selected[2];
        sliceInput.value = String(state.slice);
      }
      drawMap();
      drawVoxelInspector();
      drawSummaryTable();
    },
    getState() {
      return { ...state };
    },
  };
}
