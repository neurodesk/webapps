// Reusable interactive MR spectrum inspector widget:
// - Drag-to-zoom (ppm and Y) + double-click reset + manual ppm hi/lo inputs
// - Click / drag ppm-point and ppm-band selection for instant "From spectra" maps
// - Complex display controls (Real / Imag / Abs, interactive SVG phase dial, Stable-axis)
// - Display-only B0 shift toggle, Series visibility toggles, Refs (1H/31P/2H), Zero, Legend, Match peaks
// - Publication figure exports: Vector SVG, high-DPI PNG, and standalone matplotlib Python script
// Uses shared @neurodesk/webapp-components classes only (zero hardcoded UI CSS colors).

import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import {
  applyB0DisplayShift,
  complexComponent,
  defaultPpmRange,
  parseNucleus,
} from "@neurodesk/lcmodel/mrsi-analysis";
import {
  renderSpectrumPython,
  renderSpectrumSvg,
} from "@neurodesk/lcmodel/spectrum-export";
import { drawableSeries } from "@neurodesk/lcmodel/spectrum-plot";

function el(doc, tag, attrs = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "hidden") node.hidden = Boolean(v);
    else if (k === "disabled") node.disabled = Boolean(v);
    else node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

/** Rasterize a standalone SVG string to a high-DPI PNG Blob via offscreen canvas. */
async function svgToPngBlob(svgText, width, height, scale = 2) {
  const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("Could not rasterize SVG to PNG."));
      i.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encoding failed."))), "image/png");
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Build an accessible SVG zero-order phase dial (`0..2π` radians). */
function createPhaseDial(doc, { onChange }) {
  const size = 44;
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 3;
  const wrap = el(doc, "div", { className: "lcm-phase-wrap" });
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(svgNS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("role", "slider");
  svg.setAttribute("aria-label", "Zero-order phase angle (degrees)");
  svg.setAttribute("aria-valuemin", "0");
  svg.setAttribute("aria-valuemax", "360");
  svg.setAttribute("aria-valuenow", "0");
  svg.setAttribute("tabindex", "0");
  svg.classList.add("lcm-phase-dial");

  const ring = doc.createElementNS(svgNS, "circle");
  ring.setAttribute("cx", String(cx));
  ring.setAttribute("cy", String(cy));
  ring.setAttribute("r", String(r));
  ring.setAttribute("fill", "none");
  ring.setAttribute("stroke", "var(--nd-color-border)");
  ring.setAttribute("stroke-width", "1.5");
  svg.append(ring);

  const hand = doc.createElementNS(svgNS, "line");
  hand.setAttribute("x1", String(cx));
  hand.setAttribute("y1", String(cy));
  hand.setAttribute("stroke", "var(--nd-color-primary)");
  hand.setAttribute("stroke-width", "1.8");
  hand.setAttribute("stroke-linecap", "round");
  svg.append(hand);

  const dot = doc.createElementNS(svgNS, "circle");
  dot.setAttribute("r", "3");
  dot.setAttribute("fill", "var(--nd-color-primary)");
  svg.append(dot);

  const readout = el(doc, "span", { className: "nd-hint" }, "0°");
  const resetBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm", title: "Reset phase to 0°" }, "0°");

  let angle = 0;
  let disabled = false;
  let dragging = false;

  function draw() {
    const tx = cx + r * Math.cos(angle);
    const ty = cy - r * Math.sin(angle);
    hand.setAttribute("x2", tx.toFixed(1));
    hand.setAttribute("y2", ty.toFixed(1));
    dot.setAttribute("cx", tx.toFixed(1));
    dot.setAttribute("cy", ty.toFixed(1));
    const deg = Math.round(((angle * 180) / Math.PI) % 360);
    readout.textContent = `${deg}°`;
    svg.setAttribute("aria-valuenow", String(deg));
  }

  function updateFromPointer(ev) {
    if (disabled) return;
    const rect = svg.getBoundingClientRect();
    const dx = ev.clientX - rect.left - rect.width / 2;
    const dy = -(ev.clientY - rect.top - rect.height / 2);
    if (dx === 0 && dy === 0) return;
    let a = Math.atan2(dy, dx);
    if (a < 0) a += 2 * Math.PI;
    angle = a;
    draw();
    onChange(angle);
  }

  svg.addEventListener("pointerdown", (ev) => {
    if (disabled) return;
    dragging = true;
    svg.setPointerCapture?.(ev.pointerId);
    updateFromPointer(ev);
  });
  svg.addEventListener("pointermove", (ev) => {
    if (dragging) updateFromPointer(ev);
  });
  svg.addEventListener("pointerup", (ev) => {
    dragging = false;
    svg.releasePointerCapture?.(ev.pointerId);
  });
  svg.addEventListener("keydown", (ev) => {
    if (disabled) return;
    if (ev.key === "ArrowLeft" || ev.key === "ArrowDown") {
      ev.preventDefault();
      angle = (angle - Math.PI / 36 + 2 * Math.PI) % (2 * Math.PI);
      draw();
      onChange(angle);
    } else if (ev.key === "ArrowRight" || ev.key === "ArrowUp") {
      ev.preventDefault();
      angle = (angle + Math.PI / 36) % (2 * Math.PI);
      draw();
      onChange(angle);
    }
  });
  resetBtn.addEventListener("click", () => {
    angle = 0;
    draw();
    onChange(0);
  });

  draw();
  wrap.append(svg, readout, resetBtn);
  return {
    element: wrap,
    setAngle(rad) {
      angle = ((rad % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
      draw();
    },
    setDisabled(val) {
      disabled = Boolean(val);
      resetBtn.disabled = disabled;
      svg.setAttribute("tabindex", disabled ? "-1" : "0");
    },
  };
}

/**
 * Create an interactive spectrum inspector mounted inside `host`.
 */
export function createSpectrumInspector(host, {
  height = 260,
  plotId = null,
  allowSpectralMapInteraction = false,
  onBandSelected = null,
  onPointSelected = null,
  onCoilChange = null,
  onComplexChange = null,
} = {}) {
  const doc = host.ownerDocument;
  host.textContent = "";

  const state = {
    ppm: null,
    series: [], // [{ key, label, kind, values, imag?, ppm?, offset?, visible }]
    gaps: [],
    nucleus: "1H",
    defaultRange: [4.2, 0.2],
    zoomPpm: null, // [hi, lo]
    zoomY: null, // [lo, hi]
    mode: "real", // "real" | "imag" | "abs"
    phaseRad: 0,
    stableAxis: false,
    showRefs: true,
    showZero: false,
    showLegend: true,
    matchPeaks: false,
    b0Enabled: false,
    b0Hz: null,
    dwellS: null,
    dragMode: "zoom", // "zoom" | "band" | "point"
    markerPpm: null,
    bandPpm: null, // [hi, lo]
    coilCount: 1,
    selectedCoil: "combined",
    title: "",
    ariaLabel: "Interactive MR spectrum",
    lastBounds: null,
    hiddenKeys: new Set(),
  };

  // Top compact control strip
  const bar = el(doc, "div", { className: "lcm-flex-row" });

  const makeToggle = (label, pressed, title, onClick) => {
    const b = el(doc, "button", {
      type: "button",
      className: "nd-tool-btn",
      "aria-pressed": String(pressed),
      title,
    }, label);
    b.addEventListener("click", () => {
      const next = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", String(next));
      onClick(next);
    });
    return b;
  };

  // Display mode group (shown when complex imag channel exists)
  const complexGroup = el(doc, "div", { className: "nd-tool-group", role: "group", "aria-label": "Complex spectrum mode", hidden: true });
  const modeBtns = {};
  for (const m of ["real", "imag", "abs"]) {
    const b = el(doc, "button", {
      type: "button",
      className: "nd-tool-btn",
      "aria-pressed": String(m === state.mode),
      title: m === "abs" ? "Magnitude |S|" : m === "real" ? "Real part Re{S·e^(iθ)}" : "Imaginary part Im{S·e^(iθ)}",
    }, m.toUpperCase());
    b.addEventListener("click", () => {
      state.mode = m;
      for (const [k, btn] of Object.entries(modeBtns)) btn.setAttribute("aria-pressed", String(k === m));
      phaseDial.setDisabled(m === "abs");
      render();
      onComplexChange?.({ mode: state.mode, phaseRad: state.phaseRad, b0Enabled: state.b0Enabled });
    });
    modeBtns[m] = b;
    complexGroup.append(b);
  }

  let complexNotifyTimer = null;
  const notifyComplexChange = (immediate = false) => {
    clearTimeout(complexNotifyTimer);
    if (immediate) {
      onComplexChange?.({ mode: state.mode, phaseRad: state.phaseRad, b0Enabled: state.b0Enabled });
      return;
    }
    complexNotifyTimer = setTimeout(() => {
      onComplexChange?.({ mode: state.mode, phaseRad: state.phaseRad, b0Enabled: state.b0Enabled });
    }, 120);
  };

  const phaseDial = createPhaseDial(doc, {
    onChange(rad) {
      state.phaseRad = rad;
      if (!state.stableAxis) {
        state.stableAxis = true;
        stableBtn.setAttribute("aria-pressed", "true");
      }
      render();
      notifyComplexChange(false);
    },
  });
  phaseDial.element.hidden = true;

  const stableBtn = makeToggle("Stable Y", false, "Fix Y axis to [-max|S|, +max|S|] while adjusting phase", (on) => {
    state.stableAxis = on;
    state.zoomY = null;
    render();
  });
  stableBtn.hidden = true;

  const b0Btn = makeToggle("B0 shift", false, "Apply time-domain display B0 shift from loaded field map", (on) => {
    state.b0Enabled = on;
    render();
    onComplexChange?.({ mode: state.mode, phaseRad: state.phaseRad, b0Enabled: state.b0Enabled });
  });
  b0Btn.hidden = true;

  // Coil channel selector (shown for DIM_COIL / multi-coil DICOM)
  const coilWrap = el(doc, "div", { className: "nd-field", hidden: true });
  const coilLbl = el(doc, "label", {}, "Channel");
  const coilSel = el(doc, "select", { "aria-label": "Receive coil channel" });
  coilSel.addEventListener("change", () => {
    state.selectedCoil = coilSel.value === "combined" ? "combined" : Number(coilSel.value);
    onCoilChange?.(state.selectedCoil);
  });
  coilWrap.append(coilLbl, coilSel);

  // Plot toggles
  const toggleGroup = el(doc, "div", { className: "nd-tool-group", role: "group", "aria-label": "Plot annotations" });
  const refsBtn = makeToggle("Refs", state.showRefs, "Show vertical metabolite chemical-shift markers", (on) => { state.showRefs = on; render(); });
  const zeroBtn = makeToggle("Zero", state.showZero, "Show horizontal y = 0 reference line", (on) => { state.showZero = on; render(); });
  const legendBtn = makeToggle("Legend", state.showLegend, "Show in-plot trace legend", (on) => { state.showLegend = on; render(); });
  const matchBtn = makeToggle("Match peaks", state.matchPeaks, "Scale traces to match the primary trace peak", (on) => { state.matchPeaks = on; state.zoomY = null; render(); });
  toggleGroup.append(refsBtn, zeroBtn, legendBtn, matchBtn);

  // Optional interaction mode switcher (Zoom vs Band map vs Point map)
  const dragGroup = el(doc, "div", { className: "nd-tool-group", role: "group", "aria-label": "Spectrum drag mode", hidden: !allowSpectralMapInteraction });
  const dragBtns = {};
  if (allowSpectralMapInteraction) {
    for (const [id, label, tip] of [
      ["zoom", "Zoom", "Drag on spectrum to zoom (double-click to reset)"],
      ["band", "Band map", "Drag a ppm band to compute an integral map"],
      ["point", "Point map", "Click or use Left/Right arrows to map a single ppm"],
    ]) {
      const b = el(doc, "button", { type: "button", className: "nd-tool-btn", "aria-pressed": String(id === "zoom"), title: tip }, label);
      b.addEventListener("click", () => {
        state.dragMode = id;
        for (const [k, btn] of Object.entries(dragBtns)) btn.setAttribute("aria-pressed", String(k === id));
      });
      dragBtns[id] = b;
      dragGroup.append(b);
    }
  }

  const resetZoomBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm", hidden: true }, "Reset zoom");
  resetZoomBtn.addEventListener("click", () => {
    state.zoomPpm = null;
    state.zoomY = null;
    syncRangeInputs();
    render();
  });

  bar.append(complexGroup, phaseDial.element, stableBtn, b0Btn, coilWrap, toggleGroup, dragGroup, resetZoomBtn);

  // Plot host with pointer drag-to-zoom / drag-band / click-point
  const plotWrap = el(doc, "div", {
    ...(plotId ? { id: plotId } : {}),
    className: "lcm-spec-stage",
    tabIndex: "0",
    "aria-label": "Interactive spectrum plot — drag to zoom or double-click to reset",
  });
  const plotHost = el(doc, "div");
  plotWrap.append(plotHost);

  // Collapsible disclosure for Series toggles, manual PPM range, and Publication Exports
  const optionsDetails = el(doc, "details", { className: "nd-sidebar-section" });
  const optionsSummary = el(doc, "summary", { className: "nd-section-title" }, "Plot options & figure export");
  const optionsBody = el(doc, "div", { className: "nd-section-content" });

  const seriesRow = el(doc, "div", { className: "lcm-flex-row" });
  const rangeRow = el(doc, "div", { className: "lcm-flex-row" });

  const makeNumField = (labelText, attrs) => {
    const f = el(doc, "div", { className: "nd-field" });
    const l = el(doc, "label", {}, labelText);
    const inp = el(doc, "input", { type: "number", ...attrs });
    f.append(l, inp);
    return { f, inp };
  };
  const MIN_PPM_SPAN = 0.02;
  const hiField = makeNumField("ppm hi", { step: "0.1", placeholder: "auto" });
  const loField = makeNumField("ppm lo", { step: "0.1", placeholder: "auto" });
  const applyManualRange = () => {
    let hi = parseFloat(hiField.inp.value);
    let lo = parseFloat(loField.inp.value);
    if (Number.isFinite(hi) && Number.isFinite(lo) && hi > lo) {
      if (hi - lo < MIN_PPM_SPAN) {
        const mid = 0.5 * (hi + lo);
        hi = mid + 0.5 * MIN_PPM_SPAN;
        lo = mid - 0.5 * MIN_PPM_SPAN;
      }
      state.zoomPpm = [hi, lo];
    } else if (hiField.inp.value === "" && loField.inp.value === "") {
      state.zoomPpm = null;
    }
    render();
  };
  hiField.inp.addEventListener("change", applyManualRange);
  loField.inp.addEventListener("change", applyManualRange);

  const themeField = el(doc, "div", { className: "nd-field" });
  themeField.append(el(doc, "label", {}, "Export theme"));
  const themeSel = el(doc, "select");
  themeSel.append(new Option("Light (print)", "light"), new Option("Dark", "dark"));
  themeField.append(themeSel);

  const lwField = makeNumField("Line width", { min: "0.5", max: "3", step: "0.25", value: "1.2" });
  const fsField = makeNumField("Font px", { min: "8", max: "18", step: "1", value: "11" });
  const scaleField = makeNumField("PNG ×", { min: "1", max: "4", step: "1", value: "2" });

  const exportRow = el(doc, "div", { className: "lcm-flex-row" });
  const svgBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm" }, "Export SVG");
  const pngBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm" }, "Export PNG");
  const pyBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm" }, "Export Python (.py)");
  exportRow.append(svgBtn, pngBtn, pyBtn);

  rangeRow.append(hiField.f, loField.f, themeField, lwField.f, fsField.f, scaleField.f);
  optionsBody.append(seriesRow, rangeRow, exportRow);
  optionsDetails.append(optionsSummary, optionsBody);

  host.append(bar, plotWrap, optionsDetails);

  function syncRangeInputs() {
    if (state.zoomPpm) {
      hiField.inp.value = String(Number(state.zoomPpm[0].toFixed(3)));
      loField.inp.value = String(Number(state.zoomPpm[1].toFixed(3)));
    } else {
      hiField.inp.value = "";
      loField.inp.value = "";
    }
    resetZoomBtn.hidden = !state.zoomPpm && !state.zoomY;
  }

  function rebuildSeriesCheckboxes() {
    seriesRow.textContent = "";
    if (state.series.length <= 1) return;
    for (const s of state.series) {
      const lbl = el(doc, "label", { className: "nd-check" });
      const cb = el(doc, "input", { type: "checkbox" });
      cb.checked = !state.hiddenKeys.has(s.key);
      cb.addEventListener("change", () => {
        if (cb.checked) state.hiddenKeys.delete(s.key);
        else state.hiddenKeys.add(s.key);
        render();
      });
      lbl.append(cb, ` ${s.label}`);
      seriesRow.append(lbl);
    }
  }

  function resolvedTraces() {
    const out = [];
    let maxMag = 0;
    const range = state.zoomPpm ?? state.defaultRange;
    const hi = Math.max(range[0], range[1]);
    const lo = Math.min(range[0], range[1]);

    for (const s of state.series) {
      if (state.hiddenKeys.has(s.key)) continue;
      let re = s.values;
      let im = s.imag ?? null;
      if (im && state.b0Enabled && Number.isFinite(state.b0Hz) && state.dwellS > 0) {
        const shifted = applyB0DisplayShift(re, im, { b0Hz: state.b0Hz, dwellS: state.dwellS, sign: -1 });
        re = shifted.real;
        im = shifted.imag;
      }
      let vals;
      if (im) {
        vals = new Float32Array(re.length);
        const ax = s.ppm ?? state.ppm;
        for (let k = 0; k < re.length; k += 1) {
          vals[k] = complexComponent(re[k], im[k], state.mode, state.phaseRad);
          if (ax && ax[k] >= lo && ax[k] <= hi) {
            const mag = Math.hypot(re[k], im[k]);
            if (mag > maxMag) maxMag = mag;
          }
        }
      } else {
        vals = re;
      }
      out.push({ label: s.label, kind: s.kind, values: vals, ppm: s.ppm, offset: s.offset ?? 0 });
    }
    return { traces: out, maxMag };
  }

  function exportSpec(standalone = true) {
    const { traces, maxMag } = resolvedTraces();
    return {
      ppm: state.ppm,
      series: traces,
      range: state.zoomPpm ?? state.defaultRange,
      yRange: state.zoomY,
      stableYMax: state.stableAxis && maxMag > 0 ? maxMag : null,
      gaps: state.gaps,
      width: standalone ? 900 : 800,
      height: standalone ? 440 : height,
      title: state.title,
      showLegend: state.showLegend,
      showRefs: state.showRefs,
      nucleus: state.nucleus,
      showZeroLine: state.showZero,
      matchPeaks: state.matchPeaks,
      lineWidth: Number(lwField.inp.value) || 1.2,
      fontSize: Number(fsField.inp.value) || 11,
      theme: themeSel.value,
      standalone,
      markerPpm: state.markerPpm,
      bandPpm: state.bandPpm,
      ariaLabel: state.ariaLabel,
    };
  }

  function render() {
    if (!state.ppm?.length || !state.series.length) {
      plotHost.textContent = "";
      state.lastBounds = null;
      return;
    }
    const res = renderSpectrumSvg(exportSpec(false));
    plotHost.innerHTML = res.svg;
    state.lastBounds = res.bounds;
    syncRangeInputs();
  }

  // Export handlers
  const fileSlug = () => (state.title || "spectrum").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "spectrum";
  svgBtn.addEventListener("click", () => {
    if (!state.ppm?.length) return;
    const { svg } = renderSpectrumSvg(exportSpec(true));
    downloadFile(new File([svg], `${fileSlug()}.svg`, { type: "image/svg+xml" }));
  });
  pngBtn.addEventListener("click", async () => {
    if (!state.ppm?.length) return;
    const spec = exportSpec(true);
    const { svg } = renderSpectrumSvg(spec);
    const scale = Math.max(1, Math.min(4, Number(scaleField.inp.value) || 2));
    const blob = await svgToPngBlob(svg, spec.width, spec.height, scale);
    downloadFile(new File([blob], `${fileSlug()}.png`, { type: "image/png" }));
  });
  pyBtn.addEventListener("click", () => {
    if (!state.ppm?.length) return;
    const fname = `${fileSlug()}.py`;
    const py = renderSpectrumPython({ ...exportSpec(true), filename: fname });
    downloadFile(new File([py], fname, { type: "text/x-python" }));
  });

  // Pointer drag-to-zoom, drag-band, and click-point mapping
  let dragStart = null;
  function clientToData(ev) {
    const svg = plotHost.querySelector("svg");
    const b = state.lastBounds;
    if (!svg || !b) return null;
    const rect = svg.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const vx = ((ev.clientX - rect.left) / rect.width) * b.width;
    const vy = ((ev.clientY - rect.top) / rect.height) * b.height;
    const fx = Math.max(0, Math.min(1, (vx - b.margin.left) / b.plotW));
    const fy = Math.max(0, Math.min(1, (vy - b.margin.top) / b.plotH));
    return {
      px: ev.clientX,
      py: ev.clientY,
      ppm: b.hi - fx * (b.hi - b.lo),
      val: b.ymax - fy * (b.ymax - b.ymin),
    };
  }

  plotWrap.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    const pt = clientToData(ev);
    if (!pt) return;
    dragStart = pt;
    plotWrap.setPointerCapture?.(ev.pointerId);
  });

  plotWrap.addEventListener("pointerup", (ev) => {
    if (!dragStart) return;
    const end = clientToData(ev);
    const start = dragStart;
    dragStart = null;
    plotWrap.releasePointerCapture?.(ev.pointerId);
    if (!end) return;
    const dx = Math.abs(end.px - start.px);
    const dy = Math.abs(end.py - start.py);

    if (state.dragMode === "point" && dx < 6 && dy < 6) {
      state.markerPpm = end.ppm;
      state.bandPpm = null;
      render();
      onPointSelected?.(end.ppm);
      return;
    }
    if (state.dragMode === "band" && dx >= 6) {
      const hi = Math.max(start.ppm, end.ppm);
      const lo = Math.min(start.ppm, end.ppm);
      state.bandPpm = [hi, lo];
      state.markerPpm = null;
      render();
      onBandSelected?.([hi, lo]);
      return;
    }
    if (state.dragMode === "zoom") {
      if (dx >= 10 && dx >= dy) {
        const hi = Math.max(start.ppm, end.ppm);
        const lo = Math.min(start.ppm, end.ppm);
        if (hi - lo > 0.02) {
          state.zoomPpm = [hi, lo];
          render();
        }
      } else if (dy >= 10 && dy > dx) {
        const yHi = Math.max(start.val, end.val);
        const yLo = Math.min(start.val, end.val);
        if (yHi > yLo) {
          state.zoomY = [yLo, yHi];
          render();
        }
      }
    }
  });

  plotWrap.addEventListener("dblclick", () => {
    state.zoomPpm = null;
    state.zoomY = null;
    render();
  });

  plotWrap.addEventListener("keydown", (ev) => {
    if (state.dragMode !== "point" || !state.ppm?.length) return;
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    const step = state.ppm.length > 1 ? Math.abs(state.ppm[1] - state.ppm[0]) : 0.05;
    const cur = Number.isFinite(state.markerPpm) ? state.markerPpm : (state.defaultRange[0] + state.defaultRange[1]) / 2;
    const next = ev.key === "ArrowLeft" ? cur + step : cur - step;
    state.markerPpm = next;
    render();
    onPointSelected?.(next);
  });

  return {
    setData({
      ppm,
      series,
      gaps = [],
      range = null,
      nucleus = "1H",
      title = "",
      ariaLabel = "Interactive MR spectrum",
      coilCount = 1,
      b0Hz = null,
      dwellS = null,
      preserveZoom = true,
    }) {
      const nuc = parseNucleus(nucleus);
      const nucChanged = nuc !== state.nucleus;
      state.ppm = ppm;
      const keyedSeries = (series ?? []).map((s, idx) => ({
        ...s,
        key: s.key ?? `${s.kind}_${s.label ?? idx}`,
      }));
      state.series = drawableSeries(keyedSeries, ppm);
      state.gaps = gaps;
      state.nucleus = nuc;
      state.defaultRange = range ?? defaultPpmRange(nuc);
      state.title = title;
      state.ariaLabel = ariaLabel;
      state.b0Hz = b0Hz;
      state.dwellS = dwellS;
      if (!preserveZoom || nucChanged) {
        state.zoomPpm = null;
        state.zoomY = null;
      }

      const hasComplex = state.series.some((s) => Boolean(s.imag?.length));
      complexGroup.hidden = !hasComplex;
      phaseDial.element.hidden = !hasComplex;
      stableBtn.hidden = !hasComplex;
      phaseDial.setDisabled(!hasComplex || state.mode === "abs");
      b0Btn.hidden = !(hasComplex && Number.isFinite(b0Hz) && dwellS > 0);
      if (b0Btn.hidden) {
        state.b0Enabled = false;
        b0Btn.setAttribute("aria-pressed", "false");
      }

      if (coilCount !== state.coilCount) {
        state.coilCount = coilCount;
        coilWrap.hidden = coilCount <= 1;
        coilSel.textContent = "";
        if (coilCount > 1) {
          coilSel.append(new Option(`Combined (${coilCount} ch)`, "combined"));
          for (let c = 0; c < coilCount; c += 1) coilSel.append(new Option(`Channel ${c + 1}`, String(c)));
          state.selectedCoil = "combined";
        }
      }
      rebuildSeriesCheckboxes();
      render();
    },
    setBand(bandPpm) {
      state.bandPpm = bandPpm;
      state.markerPpm = null;
      render();
    },
    setPoint(ppmVal) {
      state.markerPpm = ppmVal;
      state.bandPpm = null;
      render();
    },
    getComplexState() {
      return {
        mode: state.mode,
        phaseRad: state.phaseRad,
        b0Enabled: state.b0Enabled,
        selectedCoil: state.selectedCoil,
      };
    },
    clear() {
      state.ppm = null;
      state.series = [];
      rebuildSeriesCheckboxes();
      plotHost.textContent = "";
    },
  };
}
