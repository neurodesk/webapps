// Comprehensive interactive 2D/3D MRSI / CSI workspace:
// - 2D Grid canvas, 3D NiiVue anatomical overlay (with oblique MRSI-frame reslicing),
//   and Side-by-side Compare view (shared colour scale + synced crosshair, e.g. LCModel vs QUEST)
// - Multi-criterion QC thresholds (%SD / CRLB, SNR, FWHM) with coverage readout
// - Interactive spectrum inspector (zoom, Refs 1H/31P/2H, Real/Imag/Abs, phase dial, Stable Y,
//   B0 display shift, per-coil channel selector, SVG/PNG/Python export)
// - Spectral-point & ppm-band integral imaging ("From spectra") with NIfTI export
// - NIfTI & MindMap GM/WM/CSF ROI mask analysis (mean spectrum + QC-filtered ROI stats)
// - 1D spatial line & ROI slice profiles along X / Y / Z with CSV export
// - 2H DMI multi-repetition peak-integral time course with CSV export
// - Lazy File.slice() memory preload button
// Uses shared @neurodesk/webapp-components classes only (zero hardcoded UI CSS colors).

import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { fitSeries } from "@neurodesk/lcmodel/spectrum-plot";
import { formatConc } from "@neurodesk/lcmodel/report";
import { writeNifti1Float32 } from "@neurodesk/lcmodel/mrsi-outputs";
import {
  applyAffine,
  applyQcThresholds,
  buildRoiOutlineVolume,
  computeDmiTimeCourse,
  computeLineProfile,
  computeMapDelta,
  computeRoiCoverage,
  computeRoiMeanSpectrum,
  computeRoiMetaboliteStats,
  computeRoiSliceProfile,
  computeSharedWindow,
  computeSpectralMap,
  defaultPpmRange,
  dmiTimeCourseCsv,
  invertAffine4,
  parseNucleus,
  profileToCsv,
  resliceVolumeToMrsiFrame,
  roiMaskLabels,
  sampleFieldMapAtMm,
  selectRoiMembers,
} from "@neurodesk/lcmodel/mrsi-analysis";
import {
  buildPpmAxis,
  fidToSpectrum,
  loadCoordGridStudy,
  loadNiftiScalarVolume,
  readNiftiGridGeometry,
} from "@neurodesk/lcmodel/mrsi-ingest";
import {
  renderDmiTimeCourseSvg,
  renderProfileSvg,
} from "@neurodesk/lcmodel/spectrum-export";
import { createSpectrumInspector } from "./spectrum-inspector.js";

/** Perceptual colormaps for 2D canvas & NiiVue pairing. */
const COLORMAPS = Object.freeze({
  viridis: {
    label: "Viridis",
    nv: "viridis",
    stops: [[68, 1, 84], [59, 82, 139], [33, 145, 140], [94, 201, 98], [253, 231, 37]],
  },
  inferno: {
    label: "Inferno",
    nv: "inferno",
    stops: [[0, 0, 4], [87, 16, 110], [188, 55, 84], [249, 142, 9], [252, 255, 164]],
  },
  plasma: {
    label: "Plasma",
    nv: "plasma",
    stops: [[13, 8, 135], [126, 3, 168], [204, 71, 120], [248, 149, 64], [240, 249, 33]],
  },
  gray: {
    label: "Grayscale",
    nv: "gray",
    stops: [[16, 16, 16], [128, 128, 128], [244, 244, 244]],
  },
});

function colormapRgb(name, t) {
  const stops = (COLORMAPS[name] ?? COLORMAPS.viridis).stops;
  const c = Math.max(0, Math.min(1, t));
  const scaled = c * (stops.length - 1);
  const lo = Math.floor(scaled);
  const hi = Math.min(stops.length - 1, lo + 1);
  const f = scaled - lo;
  return [
    Math.round(stops[lo][0] + (stops[hi][0] - stops[lo][0]) * f),
    Math.round(stops[lo][1] + (stops[hi][1] - stops[lo][1]) * f),
    Math.round(stops[lo][2] + (stops[hi][2] - stops[lo][2]) * f),
  ];
}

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

function formatBytes(n) {
  if (!(n > 0)) return "0 B";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

/**
 * Mount the interactive MRSI workspace inside `host`.
 */
export function createMrsiViewer(host, {
  onSelectVoxel = () => {},
  getVoxelSpectrum = null,
  getAnatomy = null,
  getTissueMasks = null,
  onResultUpdated = null,
  onStatus = () => {},
} = {}) {
  const doc = host.ownerDocument;
  const state = {
    grid: null, // WASM grid summary or lazy-mrsi cube
    lazyCube: null, // optional lazy cube (NIfTI-MRS, DICOM MRSI, 2H DMI)
    result: null, // fitted (or pre-fitted .coord) MRSI result
    previousResults: [], // history of fitted results on the same grid (e.g. LCModel vs QUEST)
    metabolite: "NAA+NAAG",
    metric: "ratio",
    slice: 0,
    maxSdPercent: 20,
    minSnr: null,
    maxFwhmPpm: null,
    colormap: "viridis",
    displayMode: "2d", // "2d" | "3d" | "compare"
    compareTarget: "prev", // "prev" | metabolite key
    nvOpacity: 0.65,
    nvSmooth: false,
    nvColorbar: true,
    nvAlignMrsi: true,
    nvLayout: "multi", // "multi" | "axial" | "sagittal" | "coronal"
    selected: null, // [x, y, z]
    selectedCoil: "combined",
    selectedRep: 0,
    previewSpectrum: null,
    // Spectral-point / ppm-band map ("From spectra")
    spectralMap: null, // Completed map and the request that produced it.
    spectralMapRequest: null, // Latest request, retained across rapid coil/rep changes.
    spectralBaseline: false,
    spectralLog: false,
    // ROI mask state
    roiMask: null, // { name, dims, affine, data, labels, probMode }
    roiLabel: null,
    roiMinCoverage: 50,
    roiMembers: [],
    roiMode: false, // true -> show ROI mean spectrum & ROI QC table
    roiMeanSpectrum: null,
    // 1D spatial profile axis ("off" | 0 | 1 | 2)
    profileAxis: "off",
    // Display-only B0 field map (Hz)
    b0Map: null,
    // Optional user-supplied grid reference NIfTI geometry (for synthetic .coord grids)
    referenceGeometry: null,
    coordIndexBase: "auto",
    // 2H DMI time course normalization
    dmiNorm: "absolute",
    dmiTimeCourse: null,
  };

  let nvInstance = null;
  let nvReady = null;
  let nvRenderGen = 0;
  let nvRenderQueue = Promise.resolve();
  let nvLoadedKey = null;
  let nvOverlayIndex = 0;
  let studyToken = 0;
  let voxelReadGen = 0;
  let roiLoadGen = 0;
  let b0LoadGen = 0;
  let roiMeanGen = 0;
  let reslicedAnatCache = null; // { anatRef, mrsiAffineKey, niftiBytes }
  let bandAbort = null;

  host.textContent = "";

  // -------------------------------------------------------------------------
  // 1. Primary controls bar: View mode, Map, Display metric, Colormap, Slice
  // -------------------------------------------------------------------------
  const controls = el(doc, "div", { className: "lcm-mrsi-controls" });

  const viewModeGroup = el(doc, "div", { className: "nd-tool-group", role: "group", "aria-label": "MRSI map display mode" });
  const viewModeBtns = {};
  for (const [id, label] of [["2d", "2D Grid"], ["3d", "3D NiiVue"], ["compare", "Compare"]]) {
    const b = el(doc, "button", { type: "button", className: "nd-tool-btn", "aria-pressed": String(id === "2d") }, label);
    b.addEventListener("click", () => setDisplayMode(id));
    viewModeBtns[id] = b;
    viewModeGroup.append(b);
  }

  const makeSelectField = (id, labelText) => {
    const wrap = el(doc, "div", { className: "nd-field" });
    const lbl = el(doc, "label", { for: id }, labelText);
    const sel = el(doc, "select", { id });
    wrap.append(lbl, sel);
    return { wrap, sel };
  };

  const mapField = makeSelectField("mrsiMapSelect", "Map");
  const metricField = makeSelectField("mrsiMetricSelect", "Display");
  metricField.sel.append(
    new Option("Ratio", "ratio"),
    new Option("Concentration", "concentration"),
    new Option("CRLB (%SD)", "sdPercent"),
  );

  const cmapField = makeSelectField("mrsiColormapSelect", "Colormap");
  for (const [k, info] of Object.entries(COLORMAPS)) cmapField.sel.append(new Option(info.label, k));
  cmapField.sel.value = state.colormap;

  const compareField = makeSelectField("mrsiCompareSelect", "Compare with");
  compareField.wrap.hidden = true;

  const sliceField = el(doc, "div", { className: "nd-field", hidden: true });
  const sliceLbl = el(doc, "label", { for: "mrsiSlice" }, "Slice");
  const sliceInput = el(doc, "input", { id: "mrsiSlice", type: "range", min: "0", max: "0", step: "1", value: "0" });
  sliceField.append(sliceLbl, sliceInput);

  const repField = el(doc, "div", { className: "nd-field", hidden: true });
  const repLbl = el(doc, "label", { for: "mrsiRep" }, "Repetition");
  const repInput = el(doc, "input", { id: "mrsiRep", type: "range", min: "0", max: "0", step: "1", value: "0" });
  const repVal = el(doc, "span", { className: "nd-hint" }, "1/1");
  repField.append(repLbl, repInput, repVal);

  const indexBaseField = makeSelectField("mrsiIndexBase", "Index base");
  indexBaseField.sel.append(
    new Option("Auto", "auto"),
    new Option("0-based", "0"),
    new Option("1-based", "1"),
  );
  indexBaseField.wrap.hidden = true;

  controls.append(viewModeGroup, mapField.wrap, metricField.wrap, compareField.wrap, cmapField.wrap, sliceField, repField, indexBaseField.wrap);

  // -------------------------------------------------------------------------
  // 2. Multi-criterion QC thresholds row (%SD, SNR, FWHM + coverage)
  // -------------------------------------------------------------------------
  const qcBar = el(doc, "div", { className: "lcm-flex-row" });
  const sdField = el(doc, "div", { className: "nd-field" });
  const sdLbl = el(doc, "label", { for: "mrsiMaxSd" }, "Max %SD");
  const sdInput = el(doc, "input", { id: "mrsiMaxSd", type: "range", min: "5", max: "100", step: "5", value: "20" });
  const sdVal = el(doc, "span", { className: "nd-hint" }, "≤ 20%");
  sdField.append(sdLbl, sdInput, sdVal);

  const snrField = el(doc, "div", { className: "nd-field", hidden: true });
  const snrLbl = el(doc, "label", { for: "mrsiMinSnr" }, "Min SNR");
  const snrInput = el(doc, "input", { id: "mrsiMinSnr", type: "number", min: "0", max: "500", step: "1", placeholder: "Off" });
  snrField.append(snrLbl, snrInput);

  const fwhmField = el(doc, "div", { className: "nd-field", hidden: true });
  const fwhmLbl = el(doc, "label", { for: "mrsiMaxFwhm" }, "Max FWHM (ppm)");
  const fwhmInput = el(doc, "input", { id: "mrsiMaxFwhm", type: "number", min: "0", max: "1", step: "0.01", placeholder: "Off" });
  fwhmField.append(fwhmLbl, fwhmInput);

  const qcCoverage = el(doc, "span", { className: "nd-hint", id: "mrsiQcCoverage" });
  qcBar.append(sdField, snrField, fwhmField, qcCoverage);

  // -------------------------------------------------------------------------
  // 3. 3D NiiVue controls bar (shown only in 3D mode)
  // -------------------------------------------------------------------------
  const nvBar = el(doc, "div", { className: "lcm-flex-row", hidden: true });
  const nvLayoutField = makeSelectField("mrsiNvLayout", "Planes");
  nvLayoutField.sel.append(
    new Option("Multiplanar", "multi"),
    new Option("Axial", "axial"),
    new Option("Sagittal", "sagittal"),
    new Option("Coronal", "coronal"),
  );
  const nvOpField = el(doc, "div", { className: "nd-field" });
  nvOpField.append(el(doc, "label", { for: "mrsiNvOpacity" }, "Opacity"));
  const nvOpInput = el(doc, "input", { id: "mrsiNvOpacity", type: "range", min: "0", max: "1", step: "0.05", value: "0.65" });
  nvOpField.append(nvOpInput);
  const nvSmoothLbl = el(doc, "label", { className: "nd-check" });
  const nvSmoothCb = el(doc, "input", { id: "mrsiNvSmooth", type: "checkbox" });
  nvSmoothLbl.append(nvSmoothCb, " Smooth");
  const nvAlignLbl = el(doc, "label", { className: "nd-check" });
  const nvAlignCb = el(doc, "input", { id: "mrsiNvAlign", type: "checkbox", checked: "checked" });
  nvAlignLbl.append(nvAlignCb, " Align T1 to MRSI axes");
  const nvCbarLbl = el(doc, "label", { className: "nd-check" });
  const nvCbarCb = el(doc, "input", { id: "mrsiNvColorbar", type: "checkbox", checked: "checked" });
  nvCbarLbl.append(nvCbarCb, " Colorbar");
  nvBar.append(nvLayoutField.wrap, nvOpField, nvSmoothLbl, nvAlignLbl, nvCbarLbl);

  // -------------------------------------------------------------------------
  // 4. Main two-column workspace: Map pane + Spectrum inspector pane
  // -------------------------------------------------------------------------
  const body = el(doc, "div", { className: "lcm-mrsi-layout" });
  const mapPane = el(doc, "div", { className: "lcm-mrsi-map-pane" });

  // 2D Canvas
  const canvas = el(doc, "canvas", {
    id: "mrsiCanvas",
    width: "320",
    height: "320",
    tabIndex: "0",
    role: "img",
    "aria-label": "Interactive MRSI metabolite map — click or use arrow keys to inspect a voxel",
  });

  // 3D NiiVue Canvas
  const nvWrap = el(doc, "div", { className: "lcm-mrsi-nv", hidden: true });
  const nvCanvas = el(doc, "canvas", { id: "mrsiNvCanvas", "aria-label": "3D NiiVue MRSI anatomical overlay" });
  nvWrap.append(nvCanvas);

  // Side-by-side Compare grid (uses shared flow-layout .nd-row)
  const compareWrap = el(doc, "div", { className: "nd-row", hidden: true });
  const cmpPanelA = el(doc, "div", { className: "nd-field" });
  const cmpTitleA = el(doc, "span", { className: "nd-hint" }, "Map A");
  const cmpCanvasA = el(doc, "canvas", { width: "220", height: "220", "aria-label": "Comparison map A" });
  cmpPanelA.append(cmpTitleA, cmpCanvasA);
  const cmpPanelB = el(doc, "div", { className: "nd-field" });
  const cmpTitleB = el(doc, "span", { className: "nd-hint" }, "Map B");
  const cmpCanvasB = el(doc, "canvas", { width: "220", height: "220", "aria-label": "Comparison map B" });
  cmpPanelB.append(cmpTitleB, cmpCanvasB);
  compareWrap.append(cmpPanelA, cmpPanelB);

  const mapCaption = el(doc, "p", { id: "mrsiMapCaption", className: "nd-hint" });
  const spectralActions = el(doc, "div", { className: "lcm-flex-row", hidden: true });
  const specBaseLbl = el(doc, "label", { className: "nd-check" });
  const specBaseCb = el(doc, "input", { type: "checkbox" });
  specBaseLbl.append(specBaseCb, " Linear baseline");
  const specLogLbl = el(doc, "label", { className: "nd-check" });
  const specLogCb = el(doc, "input", { type: "checkbox" });
  specLogLbl.append(specLogCb, " log10");
  const exportSpectralBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm" }, "Export map (.nii)");
  const clearSpectralBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm" }, "Clear spectral map");
  spectralActions.append(specBaseLbl, specLogLbl, exportSpectralBtn, clearSpectralBtn);

  mapPane.append(canvas, nvWrap, compareWrap, mapCaption, spectralActions);

  // Inspector pane
  const inspectorPane = el(doc, "div", { className: "lcm-mrsi-inspector" });
  const voxTitle = el(doc, "p", { id: "mrsiVoxelTitle", className: "nd-section-title" });
  const voxInspectorHost = el(doc, "div", { id: "mrsiVoxelInspector" });
  const voxTableWrap = el(doc, "div", { id: "mrsiVoxelTable", className: "nd-table-scroll" });
  inspectorPane.append(voxTitle, voxInspectorHost, voxTableWrap);

  const inspector = createSpectrumInspector(voxInspectorHost, {
    height: 240,
    plotId: "mrsiVoxelPlot",
    allowSpectralMapInteraction: true,
    onBandSelected: (band) => void buildSpectralMap("band", { bandPpm: band }),
    onPointSelected: (ppmVal) => void buildSpectralMap("point", { pointPpm: ppmVal }),
    onCoilChange: (coil) => {
      state.selectedCoil = coil;
      handleSelectionChangeForSpectralMap();
      void fetchCurrentVoxelSpectrum();
      if (state.roiMembers.length > 0) {
        state.roiMeanSpectrum = null;
        void computeRoiMean().then((updated) => {
          if (updated && state.roiMode) drawVoxelInspector();
        });
      }
    },
    onComplexChange: () => {
      if (state.spectralMapRequest) {
        state.spectralMap = null;
        spectralActions.hidden = true;
        void buildSpectralMap(state.spectralMapRequest.kind, state.spectralMapRequest, { selectOnFinish: false });
      }
    },
  });

  body.append(mapPane, inspectorPane);

  // -------------------------------------------------------------------------
  // 5. Collapsible MRSI Analysis Tools: ROI, 1D Profiles, B0 Map, Lazy Preload
  // -------------------------------------------------------------------------
  const toolsDetails = el(doc, "details", { className: "nd-sidebar-section", id: "mrsiToolsSection" });
  const toolsSummary = el(doc, "summary", { className: "nd-section-title" }, "ROI mask, spatial profiles & B0 map");
  const toolsBody = el(doc, "div", { className: "nd-section-content" });

  // Grid geometry reference controls (for synthetic index-space .coord grids)
  const geomRow = el(doc, "div", { className: "lcm-flex-row", hidden: true });
  const geomLabelWrap = el(doc, "label", { className: "nd-file nd-file-button" });
  const geomInput = el(doc, "input", { id: "mrsiGeomInput", type: "file", "data-neurodesk-input": "mask", accept: ".nii,.gz", hidden: true });
  geomLabelWrap.append(geomInput, el(doc, "span", {}, "Load grid geometry (.nii)"));
  const clearGeomBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm", hidden: true }, "Clear geometry");
  const geomInfo = el(doc, "span", { className: "nd-hint", id: "mrsiGeomInfo" });
  geomRow.append(geomLabelWrap, clearGeomBtn, geomInfo);

  // ROI controls (data-neurodesk-input="mask" satisfies audit-interfaces.mjs while keeping pageDrop off these pickers)
  const roiRow = el(doc, "div", { className: "lcm-flex-row" });
  const roiLabelWrap = el(doc, "label", { className: "nd-file nd-file-button" });
  const roiInput = el(doc, "input", { id: "mrsiRoiInput", type: "file", "data-neurodesk-input": "mask", accept: ".nii,.gz", hidden: true });
  roiLabelWrap.append(roiInput, el(doc, "span", {}, "Load ROI mask (.nii)"));

  const tissueRoiField = makeSelectField("mrsiTissueRoi", "Or MindMap tissue");
  tissueRoiField.sel.append(new Option("(none)", ""), new Option("Grey matter (GM)", "gm"), new Option("White matter (WM)", "wm"), new Option("CSF", "csf"));
  tissueRoiField.wrap.hidden = true;

  const roiLblField = makeSelectField("mrsiRoiLabel", "ROI label");
  roiLblField.wrap.hidden = true;

  const roiCovField = el(doc, "div", { className: "nd-field", hidden: true });
  roiCovField.append(el(doc, "label", { for: "mrsiRoiCov" }, "Min coverage %"));
  const roiCovInput = el(doc, "input", { id: "mrsiRoiCov", type: "number", min: "1", max: "100", step: "5", value: "50" });
  roiCovField.append(roiCovInput);

  const roiModeBtn = el(doc, "button", { type: "button", className: "nd-tool-btn", "aria-pressed": "false", hidden: true }, "ROI mean spectrum");
  const clearRoiBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm", hidden: true }, "Clear ROI");
  const roiInfo = el(doc, "span", { className: "nd-hint", id: "mrsiRoiInfo" });
  roiRow.append(roiLabelWrap, tissueRoiField.wrap, roiLblField.wrap, roiCovField, roiModeBtn, clearRoiBtn, roiInfo);

  // 1D Profile controls
  const profRow = el(doc, "div", { className: "lcm-flex-row" });
  const profGroup = el(doc, "div", { className: "nd-tool-group", role: "group", "aria-label": "1D spatial profile axis" });
  const profBtns = {};
  for (const [id, label] of [["off", "Profile: Off"], ["0", "X"], ["1", "Y"], ["2", "Z"]]) {
    const b = el(doc, "button", { type: "button", className: "nd-tool-btn", "aria-pressed": String(id === "off") }, label);
    b.addEventListener("click", () => {
      state.profileAxis = id === "off" ? "off" : Number(id);
      for (const [k, btn] of Object.entries(profBtns)) btn.setAttribute("aria-pressed", String(k === id));
      drawProfile();
    });
    profBtns[id] = b;
    profGroup.append(b);
  }
  const profCsvBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm", hidden: true }, "Export profile CSV");
  profRow.append(profGroup, profCsvBtn);
  const profPlot = el(doc, "div", { id: "mrsiProfilePlot", hidden: true });

  // B0 Map & Lazy Preload controls
  const auxRow = el(doc, "div", { className: "lcm-flex-row" });
  const b0LabelWrap = el(doc, "label", { className: "nd-file nd-file-button" });
  const b0Input = el(doc, "input", { id: "mrsiB0Input", type: "file", "data-neurodesk-input": "mask", accept: ".nii,.gz", hidden: true });
  b0LabelWrap.append(b0Input, el(doc, "span", {}, "Load B0 map (Hz, .nii)"));
  const clearB0Btn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm", hidden: true }, "Clear B0");
  const b0Info = el(doc, "span", { className: "nd-hint", id: "mrsiB0Info" });
  const preloadBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm", hidden: true }, "Load spectra into memory");
  auxRow.append(b0LabelWrap, clearB0Btn, b0Info, preloadBtn);

  toolsBody.append(geomRow, roiRow, profRow, profPlot, auxRow);
  toolsDetails.append(toolsSummary, toolsBody);

  // -------------------------------------------------------------------------
  // 6. 2H DMI Dynamic Time Course panel (shown for multi-rep DMI studies)
  // -------------------------------------------------------------------------
  const dmiPanel = el(doc, "div", { id: "mrsiDmiPanel", hidden: true });
  const dmiBar = el(doc, "div", { className: "lcm-flex-row" });
  const dmiNormField = makeSelectField("mrsiDmiNorm", "2H DMI normalization");
  dmiNormField.sel.append(
    new Option("Absolute integral", "absolute"),
    new Option("Relative to HDO", "hdo"),
    new Option("Relative to Rep 1", "rep1"),
  );
  const dmiCsvBtn = el(doc, "button", { type: "button", className: "nd-btn nd-btn-secondary nd-btn-sm" }, "Export DMI CSV");
  dmiBar.append(dmiNormField.wrap, dmiCsvBtn);
  const dmiPlot = el(doc, "div", { id: "mrsiDmiPlot" });
  dmiPanel.append(dmiBar, dmiPlot);

  // Summary table
  const summaryWrap = el(doc, "div", { id: "mrsiSummaryTable" });

  host.append(controls, qcBar, nvBar, body, toolsDetails, dmiPanel, summaryWrap);

  // -------------------------------------------------------------------------
  // Helpers for geometry, active map values, QC filtering, and rendering
  // -------------------------------------------------------------------------

  function currentDims() {
    return state.result?.dims ?? state.lazyCube?.dims ?? state.grid?.dims ?? [1, 1, 1];
  }

  function currentGeometry() {
    return state.result?.geometry ?? state.lazyCube?.geometry ?? state.grid?.geometry ?? null;
  }

  function currentNucleus() {
    return parseNucleus(state.result?.nucleus ?? state.lazyCube?.nucleus ?? state.grid?.header?.nucleus ?? "1H");
  }

  function isRawSnrUnavailable() {
    if (state.result || state.lazyCube?.dmi) return false;
    if (currentNucleus() !== "1H") return true;
    const srcMask = state.lazyCube?.mask ?? state.grid?.mask;
    return Boolean(srcMask?.reasons?.length && srcMask.reasons.every((r) => r === "lazy_unmasked"));
  }

  function refreshGeometryCapabilities() {
    const geom = currentGeometry();
    const isSynthetic = Boolean(geom?.synthetic);
    const isCoord = Boolean(state.result?._coordEntries);
    geomRow.hidden = !(isSynthetic || state.referenceGeometry || isCoord);
    clearGeomBtn.hidden = !state.referenceGeometry;
    roiInput.disabled = isSynthetic;
    tissueRoiField.sel.disabled = isSynthetic;
    b0Input.disabled = isSynthetic;
    if (isSynthetic) {
      geomInfo.textContent = "Index-space grid: load a matching NIfTI to enable T1 overlay, ROI and B0.";
      if (!state.roiMask) roiInfo.textContent = "Load grid geometry (.nii) to enable ROI mapping.";
      if (!state.b0Map) b0Info.textContent = "Load grid geometry (.nii) to enable B0 mapping.";
    } else {
      geomInfo.textContent = state.referenceGeometry
        ? `Geometry: ${state.referenceGeometry.name} (${state.referenceGeometry.dims.join("×")})`
        : "";
      if (!state.roiMask) roiInfo.textContent = "";
      if (!state.b0Map) b0Info.textContent = "";
    }
    indexBaseField.wrap.hidden = !isCoord;
    if (isCoord) {
      indexBaseField.sel.value = state.coordIndexBase;
    }
  }

  function auditB0Coverage(b0Map) {
    const geom = currentGeometry();
    const dims = currentDims();
    if (!b0Map || !geom?.affine) return { total: 0, matched: 0, skipped: 0 };
    const [nx, ny, nz] = dims;
    let matched = 0;
    let skipped = 0;
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const s = sampleFieldMapAtMm(b0Map, applyAffine(geom.affine, [x, y, z]));
          if (s.ok) matched += 1;
          else skipped += 1;
        }
      }
    }
    return { total: nx * ny * nz, matched, skipped };
  }

  function currentQcLimits() {
    return {
      maxSdPercent: state.maxSdPercent,
      minSnr: state.minSnr,
      maxFwhmPpm: state.maxFwhmPpm,
    };
  }

  function getVolumeForMapKey(res, key, metric, { applyQc = true } = {}) {
    const [nx, ny, nz] = res ? res.dims : currentDims();
    const total = nx * ny * nz;
    if (key === "__spectral__" && state.spectralMap) {
      const vals = state.spectralMap.values;
      const mask = new Uint8Array(total);
      for (let i = 0; i < total; i += 1) if (Number.isFinite(vals[i])) mask[i] = 1;
      return { values: vals, mask, unitLabel: state.spectralLog ? "log10" : "a.u.", label: state.spectralMap.descrip, kept: state.spectralMap.finiteCount, evaluated: state.spectralMap.finiteCount };
    }
    if (res) {
      if (key === "__snr__") {
        const vals = Float32Array.from(res.qcMaps.snr);
        const mask = new Uint8Array(total);
        let kept = 0;
        for (let i = 0; i < total; i += 1) if (Number.isFinite(vals[i])) { mask[i] = 1; kept += 1; }
        return { values: vals, mask, unitLabel: "SNR", label: "Fit SNR", kept, evaluated: kept };
      }
      if (key === "__fwhm__") {
        const vals = Float32Array.from(res.qcMaps.fwhmPpm);
        const mask = new Uint8Array(total);
        let kept = 0;
        for (let i = 0; i < total; i += 1) if (Number.isFinite(vals[i])) { mask[i] = 1; kept += 1; }
        return { values: vals, mask, unitLabel: "ppm", label: "FWHM", kept, evaluated: kept };
      }
      if (key === "__rawSnr__") {
        const vals = Float32Array.from(res.qcMaps.rawSnr, (v) => (v > 0 ? v : NaN));
        const mask = new Uint8Array(total);
        let kept = 0;
        for (let i = 0; i < total; i += 1) if (Number.isFinite(vals[i])) { mask[i] = 1; kept += 1; }
        return { values: vals, mask, unitLabel: "SNR", label: "Raw SNR", kept, evaluated: kept };
      }
      const entry = res.maps?.[key];
      if (!entry) return { values: new Float32Array(total).fill(NaN), mask: new Uint8Array(total), unitLabel: "", label: key, kept: 0, evaluated: 0 };
      const raw = metric === "ratio" ? entry.ratio : metric === "sdPercent" ? entry.sdPercent : entry.concentration;
      const unitLabel = metric === "sdPercent" ? "%SD" : (metric === "ratio" && res.ratioTo ? `/${res.ratioTo}` : res.unit);
      if (!applyQc || metric === "sdPercent") {
        const cut = applyQcThresholds(raw, { snr: res.qcMaps.snr, fwhmPpm: res.qcMaps.fwhmPpm }, applyQc ? { minSnr: state.minSnr, maxFwhmPpm: state.maxFwhmPpm } : {});
        return { ...cut, unitLabel, label: `${key} (${unitLabel})` };
      }
      const cut = applyQcThresholds(raw, { sdPercent: entry.sdPercent, snr: res.qcMaps.snr, fwhmPpm: res.qcMaps.fwhmPpm }, currentQcLimits());
      return { ...cut, unitLabel, label: `${key} (${unitLabel})` };
    }
    // Pre-fit grid or lazy cube preview
    const vals = new Float32Array(total).fill(NaN);
    const mask = new Uint8Array(total);
    let kept = 0;
    const srcMask = state.lazyCube?.mask ?? state.grid?.mask;
    const arr = key === "__lipid__" ? srcMask?.lipidRatio : (state.lazyCube?.totalSignal ?? srcMask?.snr);
    const unitLabel = key === "__lipid__" ? "lipid/metab" : (state.lazyCube?.dmi ? "Total 2H" : "SNR");
    for (let i = 0; i < total; i += 1) {
      const v = arr?.[i];
      if (!Number.isFinite(v)) continue;
      if (srcMask?.selected ? srcMask.selected[i] : v > 0) {
        vals[i] = v;
        mask[i] = 1;
        kept += 1;
      } else if (v > 0) {
        vals[i] = v;
        mask[i] = 2;
      }
    }
    return { values: vals, mask, unitLabel, label: key.replace(/^__|__$/g, ""), kept, evaluated: kept };
  }

  function populateMapChoices() {
    const sel = mapField.sel;
    const prev = sel.value || state.metabolite;
    sel.textContent = "";
    const options = [];
    if (state.spectralMap) {
      options.push(["__spectral__", `Spectral: ${state.spectralMap.descrip}`]);
    }
    if (state.result) {
      const preferred = ["NAA+NAAG", "Cr+PCr", "GPC+PCh", "Ins", "Glu+Gln", "NAA", "Cr", "Glu", "GABA", "Lac"];
      const seen = new Set();
      for (const n of preferred) {
        if (state.result.maps?.[n]) { options.push([n, n]); seen.add(n); }
      }
      for (const n of state.result.metabolites ?? []) {
        if (!seen.has(n)) options.push([n, n]);
      }
      options.push(["__snr__", "QC: Fit SNR"], ["__fwhm__", "QC: FWHM (ppm)"], ["__rawSnr__", "QC: Raw SNR"]);
    } else if (state.grid || state.lazyCube) {
      options.push([
        "__rawSnr__",
        state.lazyCube?.dmi
          ? "Preview: Total 2H signal"
          : isRawSnrUnavailable()
            ? "Preview: Raw SNR (not available)"
            : "Preview: Raw SNR",
      ]);
      if (state.grid?.mask?.lipidRatio && !isRawSnrUnavailable()) options.push(["__lipid__", "Preview: Lipid ratio"]);
    }
    for (const [val, label] of options) sel.append(new Option(label, val));
    if (options.some(([v]) => v === prev)) sel.value = prev;
    else if (options.length) sel.value = options[0][0];
    state.metabolite = sel.value;
    const isSpecial = state.metabolite.startsWith("__");
    metricField.wrap.hidden = !state.result || isSpecial;
    sdField.hidden = !state.result || isSpecial || state.metric === "sdPercent";
    snrField.hidden = !state.result || isSpecial;
    fwhmField.hidden = !state.result || isSpecial;
    populateCompareChoices();
  }

  function populateCompareChoices() {
    const sel = compareField.sel;
    const prev = sel.value;
    sel.textContent = "";
    if (state.previousResults.length > 0 && state.result) {
      const latestPrev = state.previousResults[state.previousResults.length - 1];
      sel.append(new Option(`Previous fit (${latestPrev.method.toUpperCase()})`, "prev"));
    }
    if (state.result) {
      for (const n of state.result.metabolites ?? []) {
        if (n !== state.metabolite) sel.append(new Option(`Metabolite: ${n}`, n));
      }
      sel.append(new Option("QC: Fit SNR", "__snr__"), new Option("QC: FWHM (ppm)", "__fwhm__"));
    }
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
    else if (sel.options.length) sel.value = sel.options[0].value;
    state.compareTarget = sel.value;
  }

  function draw2dCanvas(targetCanvas, volData, dims, sliceIdx, { vmin, vmax, roiSet = null, maxPx = 320 } = {}) {
    const [nx, ny] = dims;
    const span = Math.max(1e-12, vmax - vmin);
    const cellPx = Math.max(10, Math.min(36, Math.floor(maxPx / Math.max(nx, ny))));
    const w = nx * cellPx;
    const h = ny * cellPx;
    if (targetCanvas.width !== w || targetCanvas.height !== h) {
      targetCanvas.width = w;
      targetCanvas.height = h;
    }
    const ctx = targetCanvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + nx * (y + ny * sliceIdx);
        const st = volData.mask[idx];
        const v = volData.values[idx];
        if (st === 1 && Number.isFinite(v)) {
          const [r, g, b] = colormapRgb(state.colormap, (v - vmin) / span);
          ctx.fillStyle = `rgb(${r},${g},${b})`;
        } else if (st === 2) {
          ctx.fillStyle = "rgba(128,128,128,0.28)";
        } else {
          ctx.fillStyle = "rgba(128,128,128,0.10)";
        }
        ctx.fillRect(x * cellPx, y * cellPx, cellPx - 1, cellPx - 1);
        if (roiSet?.has(idx)) {
          const accent = doc.defaultView?.getComputedStyle?.(host)?.getPropertyValue("--nd-color-primary")?.trim() || "rgb(107,164,66)";
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x * cellPx + 1, y * cellPx + 1, cellPx - 3, cellPx - 3);
        }
      }
    }

    if (state.selected && state.selected[2] === sliceIdx) {
      const [sx, sy] = state.selected;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(sx * cellPx + 1, sy * cellPx + 1, cellPx - 3, cellPx - 3);
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 1;
      ctx.strokeRect(sx * cellPx + 3, sy * cellPx + 3, cellPx - 7, cellPx - 7);
    }
  }

  function autoRange(values, mask) {
    const finite = [];
    for (let i = 0; i < values.length; i += 1) {
      if (mask[i] === 1 && Number.isFinite(values[i])) finite.push(values[i]);
    }
    if (!finite.length) return { vmin: 0, vmax: 1, dataMin: 0, dataMax: 1, clipped: false, count: 0 };
    finite.sort((a, b) => a - b);
    const dataMin = finite[0];
    const dataMax = finite[finite.length - 1];
    const p98 = finite[Math.floor((finite.length - 1) * 0.98)];
    const vmin = dataMin;
    const rawMax = p98 > vmin ? p98 : dataMax;
    const vmax = rawMax > vmin ? rawMax : vmin + 1;
    const clipped = dataMax > vmax + Math.max(1e-9, Math.abs(dataMax) * 1e-4);
    return { vmin, vmax, dataMin, dataMax, clipped, count: finite.length };
  }

  function formatRangeNote(label, rangeInfo) {
    const { vmin, vmax, dataMax, clipped } = rangeInfo;
    if (clipped) {
      return `${label}: colour scale ${formatConc(vmin)} – ${formatConc(vmax)} (p98; max ${formatConc(dataMax)})`;
    }
    return `${label}: ${formatConc(vmin)} – ${formatConc(vmax)}`;
  }

  function drawMap() {
    const dims = currentDims();
    const vol = getVolumeForMapKey(state.result, state.metabolite, state.metric, { applyQc: true });
    const roiSet = state.roiMembers.length ? new Set(state.roiMembers.map((m) => m.index)) : null;

    if (state.result && !state.metabolite.startsWith("__")) {
      const pct = vol.evaluated > 0 ? Math.round((vol.kept / vol.evaluated) * 100) : 0;
      qcCoverage.textContent = `${vol.kept}/${vol.evaluated} voxels kept (${pct}%)`;
    } else {
      qcCoverage.textContent = "";
    }

    if (state.displayMode === "2d") {
      const rangeInfo = autoRange(vol.values, vol.mask);
      draw2dCanvas(canvas, vol, dims, state.slice, { vmin: rangeInfo.vmin, vmax: rangeInfo.vmax, roiSet, maxPx: 320 });
      if (state.metabolite === "__rawSnr__" && isRawSnrUnavailable()) {
        mapCaption.textContent = "Raw SNR: not available (select any voxel to inspect its spectrum).";
      } else {
        const ambNote = state.result?.indexBaseAmbiguous ? ` · ${state.result.indexBase}-based (change Index base if needed)` : "";
        mapCaption.textContent = rangeInfo.count
          ? `${formatRangeNote(vol.label, rangeInfo)} · ${rangeInfo.count} voxels shown${ambNote}`
          : "No voxels meet the current QC thresholds.";
      }
    } else if (state.displayMode === "compare") {
      const targetKey = state.compareTarget;
      let volB;
      let labelB;
      if (targetKey === "prev" && state.previousResults.length) {
        const prevRes = state.previousResults[state.previousResults.length - 1];
        if (state.metabolite === "__spectral__") {
          const total = dims[0] * dims[1] * dims[2];
          volB = {
            values: new Float32Array(total).fill(NaN),
            mask: new Uint8Array(total),
            unitLabel: "",
            label: "Previous fit (not available for spectral map)",
            kept: 0,
            evaluated: 0,
          };
          labelB = volB.label;
        } else {
          volB = getVolumeForMapKey(prevRes, state.metabolite, state.metric, { applyQc: true });
          labelB = `${state.metabolite} (${prevRes.method.toUpperCase()})`;
        }
      } else {
        volB = getVolumeForMapKey(state.result, targetKey, state.metric, { applyQc: true });
        labelB = volB.label;
      }
      const win = computeSharedWindow(vol.values, volB.values);
      cmpTitleA.textContent = state.result ? `${vol.label} (${state.result.method.toUpperCase()})` : vol.label;
      cmpTitleB.textContent = labelB;
      draw2dCanvas(cmpCanvasA, vol, dims, state.slice, { vmin: win.vmin, vmax: win.vmax, roiSet, maxPx: 220 });
      draw2dCanvas(cmpCanvasB, volB, dims, state.slice, { vmin: win.vmin, vmax: win.vmax, roiSet, maxPx: 220 });
      const delta = computeMapDelta(vol.values, volB.values);
      const rTxt = Number.isFinite(delta.pearsonR) ? `r = ${delta.pearsonR.toFixed(3)}` : "r = —";
      const dTxt = Number.isFinite(delta.medianAbsDiff) ? `median |Δ| = ${formatConc(delta.medianAbsDiff)}` : "";
      mapCaption.textContent = `Shared 2%–98% colour scale ${formatConc(win.vmin)} – ${formatConc(win.vmax)} · ${delta.overlapCount} overlap · ${rTxt}${dTxt ? ` · ${dTxt}` : ""}`;
    } else if (state.displayMode === "3d") {
      void drawNiivueOverlay(vol);
    }
    drawProfile();
  }

  async function ensureNiivue() {
    nvReady ??= (async () => {
      const nv = new NiiVue({
        isDragDropEnabled: false,
        backgroundColor: [0, 0, 0, 1],
      });
      await nv.attachTo("mrsiNvCanvas");
      nv.volumeIsNearestInterpolation = !state.nvSmooth;
      nv.isColorbarVisible = state.nvColorbar;
      nv.sliceType = SLICE_TYPE.MULTIPLANAR;
      nv.createExtensionContext().on("locationChange", ({ detail }) => {
        const mm = detail?.mm;
        if (!mm || state.displayMode !== "3d") return;
        const geom = currentGeometry();
        const inv = geom?.affine ? invertAffine4(geom.affine) : null;
        if (!inv) return;
        const f = applyAffine(inv, mm);
        const dims = currentDims();
        const x = Math.round(f[0]);
        const y = Math.round(f[1]);
        const z = Math.round(f[2]);
        if (x < 0 || y < 0 || z < 0 || x >= dims[0] || y >= dims[1] || z >= dims[2]) return;
        if (state.selected && state.selected[0] === x && state.selected[1] === y && state.selected[2] === z) return;
        state.selected = [x, y, z];
        state.slice = z;
        sliceInput.value = String(z);
        drawVoxelInspector();
        drawProfile();
        onSelectVoxel(x, y, z);
        void fetchCurrentVoxelSpectrum();
      });
      nvInstance = nv;
    })().catch((err) => {
      nvReady = null;
      throw err;
    });
    return nvReady;
  }

  function drawNiivueOverlay(vol, { reloadVolumes = true } = {}) {
    const gen = ++nvRenderGen;
    const myStudy = studyToken;
    nvRenderQueue = nvRenderQueue.then(async () => {
      if (gen !== nvRenderGen || myStudy !== studyToken || state.displayMode !== "3d") return;
      const geom = currentGeometry();
      const dims = currentDims();
      await ensureNiivue();
      if (gen !== nvRenderGen || myStudy !== studyToken || state.displayMode !== "3d") return;

      const layoutMap = {
        multi: SLICE_TYPE.MULTIPLANAR,
        axial: SLICE_TYPE.AXIAL,
        sagittal: SLICE_TYPE.SAGITTAL,
        coronal: SLICE_TYPE.CORONAL,
      };
      nvInstance.volumeIsNearestInterpolation = !state.nvSmooth;
      nvInstance.isColorbarVisible = state.nvColorbar;
      nvInstance.sliceType = layoutMap[state.nvLayout] ?? SLICE_TYPE.MULTIPLANAR;

      const rangeInfo = autoRange(vol.values, vol.mask);
      const { vmin, vmax, count } = rangeInfo;
      const anat = getAnatomy?.();
      const useAnat = Boolean(anat?.data && anat?.dims && anat?.affine && !geom?.synthetic);
      const dataKey = JSON.stringify([
        studyToken,
        useAnat ? anat.name : null,
        state.nvAlignMrsi,
        state.metabolite,
        state.metric,
        state.maxSdPercent,
        state.minSnr,
        state.maxFwhmPpm,
        state.spectralMap?.descrip ?? null,
        state.roiMask?.name ?? null,
        state.roiLabel,
        vol.kept,
      ]);

      const cmapName = (COLORMAPS[state.colormap] ?? COLORMAPS.viridis).nv;
      if (!reloadVolumes && nvLoadedKey === dataKey && typeof nvInstance.setVolume === "function") {
        await nvInstance.setVolume(nvOverlayIndex, {
          colormap: cmapName,
          opacity: useAnat ? state.nvOpacity : 1,
          calMin: vmin,
          calMax: vmax,
        });
      } else {
        const overlayNii = writeNifti1Float32(vol.values, dims, geom, { descrip: vol.label.slice(0, 79) });
        const overlayFile = new File([overlayNii], "mrsi_overlay.nii");
        const volumes = [];
        if (useAnat) {
          let baseBytes;
          const affineKey = JSON.stringify(geom?.affine ?? null);
          if (state.nvAlignMrsi && geom?.affine) {
            const anatKey = JSON.stringify([anat.name ?? null, anat.dims ?? null, anat.affine ?? null]);
            const anatBuf = anat.buffer ?? anat.data;
            if (
              reslicedAnatCache
              && reslicedAnatCache.anatBuf === anatBuf
              && reslicedAnatCache.anatKey === anatKey
              && reslicedAnatCache.mrsiAffineKey === affineKey
            ) {
              baseBytes = reslicedAnatCache.niftiBytes;
            } else {
              const aligned = resliceVolumeToMrsiFrame(anat, { dims, affine: geom.affine }, { maxDim: 192 });
              baseBytes = writeNifti1Float32(aligned.data, aligned.dims, { affine: aligned.affine, sformCode: 1, qformCode: 1 });
              reslicedAnatCache = { anatBuf, anatKey, mrsiAffineKey: affineKey, niftiBytes: baseBytes };
            }
            volumes.push({ url: new File([baseBytes], "t1_mrsi_frame.nii"), name: "t1_mrsi_frame.nii", isColorbarVisible: false });
          } else {
            volumes.push({ url: new File([anat.buffer], anat.name.replace(/\.gz$/i, "")), name: anat.name.replace(/\.gz$/i, ""), isColorbarVisible: false });
          }
          nvOverlayIndex = 1;
          volumes.push({
            url: overlayFile,
            name: "mrsi_overlay.nii",
            colormap: cmapName,
            opacity: state.nvOpacity,
            calMin: vmin,
            calMax: vmax,
          });
        } else {
          nvOverlayIndex = 0;
          volumes.push({
            url: overlayFile,
            name: "mrsi_overlay.nii",
            colormap: cmapName,
            calMin: vmin,
            calMax: vmax,
          });
        }
        if (state.roiMask) {
          const outline = buildRoiOutlineVolume(state.roiMask, { label: state.roiMask.probMode ? null : state.roiLabel });
          const roiNii = writeNifti1Float32(outline.data, outline.dims, { affine: outline.affine, sformCode: 1, qformCode: 1 });
          volumes.push({ url: new File([roiNii], "roi_outline.nii"), name: "roi_outline.nii", colormap: "warm", opacity: 0.9, calMin: 0.5, calMax: 1, isColorbarVisible: false });
        }
        await nvInstance.loadVolumes(volumes);
        if (gen !== nvRenderGen || myStudy !== studyToken) return;
        nvLoadedKey = dataKey;
      }

      if (state.selected && geom?.affine) {
        const mm = applyAffine(geom.affine, state.selected);
        nvInstance.setCrosshairPos?.(mm);
      }
      const geomNote = geom?.synthetic && anat ? " (index-space geometry: T1 overlay omitted)" : "";
      mapCaption.textContent = count
        ? `${formatRangeNote(vol.label, rangeInfo)} · ${count} voxels (3D NiiVue${useAnat ? " on T1" : ""}${geomNote})`
        : "No voxels meet the current QC thresholds.";
    }).catch((err) => {
      if (gen !== nvRenderGen) return;
      mapCaption.textContent = `3D NiiVue unavailable (${err.message}); switch to 2D Grid.`;
    });
    return nvRenderQueue;
  }

  function setDisplayMode(mode) {
    state.displayMode = mode;
    for (const [k, btn] of Object.entries(viewModeBtns)) btn.setAttribute("aria-pressed", String(k === mode));
    canvas.hidden = mode !== "2d";
    nvWrap.hidden = mode !== "3d";
    nvBar.hidden = mode !== "3d";
    compareWrap.hidden = mode !== "compare";
    compareField.wrap.hidden = mode !== "compare";
    drawMap();
  }

  // -------------------------------------------------------------------------
  // Spectrum Inspector & Voxel / ROI Table
  // -------------------------------------------------------------------------

  async function fetchCurrentVoxelSpectrum() {
    if (!state.selected) return;
    const [x, y, z] = state.selected;
    const myGen = ++voxelReadGen;
    const myStudy = studyToken;
    const activeCube = state.lazyCube;
    if (activeCube) {
      try {
        const spec = await activeCube.readVoxelSpectrum(x, y, z, {
          coil: state.selectedCoil,
          repetition: state.selectedRep,
        });
        if (myGen !== voxelReadGen || myStudy !== studyToken) return;
        state.previewSpectrum = { coords: [x, y, z], spectrum: spec };
        if (activeCube.dmi && activeCube.repetitions?.length > 1) {
          const reps = await activeCube.readVoxelRepetitions(x, y, z);
          if (myGen !== voxelReadGen || myStudy !== studyToken) return;
          const cx = inspector.getComplexState();
          state.dmiTimeCourse = computeDmiTimeCourse(reps, activeCube.timesS, {
            mode: cx.mode,
            phaseRad: cx.phaseRad,
            normalization: state.dmiNorm,
          });
          drawDmiTimeCourse();
        }
        drawVoxelInspector();
      } catch { /* ignore stale read */ }
      return;
    }
    if (getVoxelSpectrum) {
      try {
        const preview = await getVoxelSpectrum(x, y, z);
        if (myGen !== voxelReadGen || myStudy !== studyToken) return;
        if (preview) {
          state.previewSpectrum = preview;
          drawVoxelInspector();
        }
      } catch { /* ignore */ }
    }
  }

  function b0AtSelected() {
    if (!state.b0Map || !state.selected) return null;
    const geom = currentGeometry();
    if (!geom?.affine) return null;
    const mm = applyAffine(geom.affine, state.selected);
    const sample = sampleFieldMapAtMm(state.b0Map, mm);
    return sample.ok ? sample.hz : null;
  }

  function drawVoxelInspector() {
    const [nx, ny] = currentDims();
    const nuc = currentNucleus();
    const b0Hz = b0AtSelected();

    // ROI Mean Spectrum + QC-filtered ROI table mode
    if (state.roiMode && state.roiMembers.length > 0) {
      const al = state.roiMeanSpectrum?.alignment;
      const tot = state.roiMeanSpectrum?.count ?? state.roiMembers.length;
      const alignTag = al?.b0Aligned
        ? (al.b0Aligned < tot ? ` · B0-aligned (${al.b0Aligned}/${tot})` : " · B0-aligned")
        : al?.shiftAligned
          ? (al.shiftAligned < tot ? ` · shift-aligned (${al.shiftAligned}/${tot})` : " · shift-aligned")
          : al?.xcorrAligned > 1
            ? (al.xcorrAligned < tot ? ` · freq-aligned (${al.xcorrAligned}/${tot})` : " · freq-aligned")
            : "";
      voxTitle.textContent = `ROI mean (${state.roiMask?.name ?? "ROI"}: ${state.roiMembers.length} MRSI voxels${alignTag})`;
      if (state.roiMeanSpectrum?.ppm?.length) {
        const m = state.roiMeanSpectrum;
        const series = [{ label: "ROI Mean Data", kind: "data", values: m.real, imag: m.imag }];
        if (m.fit) series.push({ label: "Mean Fit", kind: "fit", values: m.fit });
        if (m.background) series.push({ label: "Mean Baseline", kind: "background", values: m.background });
        inspector.setData({
          ppm: m.ppm,
          series,
          range: state.result?.range ?? defaultPpmRange(nuc),
          nucleus: nuc,
          title: `ROI mean (${m.count} voxels)`,
          ariaLabel: `ROI mean spectrum over ${m.count} voxels`,
        });
      }
      drawRoiTable();
      return;
    }

    if (!state.selected) {
      voxTitle.textContent = "Click any voxel on the map to inspect its spectrum.";
      inspector.clear();
      voxTableWrap.textContent = "";
      return;
    }

    const [x, y, z] = state.selected;
    const idx = x + nx * (y + ny * z);
    const vox = state.result?.voxels?.[idx] ?? null;

    if (vox?.status === "fitted" && vox.fit?.coord) {
      const s = vox.fit.coord.summary ?? {};
      const b0Tag = Number.isFinite(b0Hz) ? ` · B0 ${b0Hz.toFixed(1)} Hz` : "";
      voxTitle.textContent = `Voxel (${x}, ${y}, ${z}) · SNR ${s.snr ?? "—"} · FWHM ${s.fwhmPpm ?? "—"} ppm · Shift ${s.shiftPpm ?? "—"} ppm${b0Tag}`;
      if (vox.fit.coord.ppm?.length) {
        inspector.setData({
          ppm: vox.fit.coord.ppm,
          series: fitSeries(vox.fit.coord),
          gaps: vox.fit.coord.gaps ?? [],
          range: vox.fit.range ?? defaultPpmRange(nuc),
          nucleus: nuc,
          title: `Voxel (${x}, ${y}, ${z})`,
          ariaLabel: `Fitted spectrum for voxel (${x}, ${y}, ${z})`,
        });
      } else {
        const p = state.previewSpectrum;
        if (p?.coords && p.coords[0] === x && p.coords[1] === y && p.coords[2] === z && p.spectrum?.ppm?.length) {
          inspector.setData({
            ppm: p.spectrum.ppm,
            series: [{ label: "Raw spectrum", kind: "data", values: p.spectrum.real, imag: p.spectrum.imag }],
            range: vox.fit.range ?? defaultPpmRange(nuc),
            nucleus: nuc,
            coilCount: p.spectrum.coilCount ?? 1,
            b0Hz,
            dwellS: p.spectrum.dwellS ?? state.lazyCube?.header?.dwellS ?? null,
            title: `Voxel (${x}, ${y}, ${z})`,
          });
        } else {
          inspector.clear();
        }
      }
      drawSingleVoxelTable(vox.fit);
      return;
    }

    if (vox?.status === "failed") {
      voxTitle.textContent = `Voxel (${x}, ${y}, ${z}) — fit failed: ${vox.error ?? "unknown error"}`;
      inspector.clear();
      voxTableWrap.textContent = "";
      return;
    }

    const p = state.previewSpectrum;
    const rawSnr = vox?.rawSnr ?? state.grid?.mask?.snr?.[idx] ?? 0;
    const reason = vox?.maskReason ?? state.grid?.mask?.reasons?.[idx] ?? "";
    const b0Tag = Number.isFinite(b0Hz) ? ` · B0 ${b0Hz.toFixed(1)} Hz` : "";
    const snrLabel = isRawSnrUnavailable() || reason === "lazy_unmasked"
      ? "Raw SNR: not available"
      : `Signal/SNR ${Number(rawSnr).toFixed(1)}${reason ? ` · ${reason}` : ""}`;
    voxTitle.textContent = `Voxel (${x}, ${y}, ${z}) · ${nuc} · ${snrLabel}${b0Tag}`;
    if (p?.coords && p.coords[0] === x && p.coords[1] === y && p.coords[2] === z && p.spectrum?.ppm?.length) {
      inspector.setData({
        ppm: p.spectrum.ppm,
        series: [{ label: state.lazyCube ? `${nuc} spectrum` : "Raw spectrum", kind: "data", values: p.spectrum.real, imag: p.spectrum.imag }],
        range: defaultPpmRange(nuc),
        nucleus: nuc,
        coilCount: p.spectrum.coilCount ?? state.lazyCube?.nCoils ?? 1,
        b0Hz,
        dwellS: p.spectrum.dwellS ?? state.lazyCube?.header?.dwellS ?? null,
        title: `Voxel (${x}, ${y}, ${z})`,
      });
    } else {
      inspector.clear();
    }
    voxTableWrap.textContent = "";
  }

  function drawSingleVoxelTable(fit) {
    const tbl = el(doc, "table", { className: "nd-data-table lcm-conc" });
    const thead = el(doc, "thead");
    const hr = el(doc, "tr");
    for (const h of ["Metabolite", `Conc. (${fit.unit})`, "%SD", fit.ratioTo ? `/${fit.ratioTo}` : "Ratio"]) {
      hr.append(el(doc, "th", {}, h));
    }
    thead.append(hr);
    const tbody = el(doc, "tbody");
    for (const r of (fit.rows ?? []).slice(0, 14)) {
      const tr = el(doc, "tr");
      if (r.combination) tr.className = "lcm-combination";
      if (r.sdPercent > state.maxSdPercent) tr.classList.add("lcm-uncertain");
      tr.append(
        el(doc, "td", {}, r.name),
        el(doc, "td", {}, formatConc(r.concentration)),
        el(doc, "td", {}, `${r.sdPercent}%`),
        el(doc, "td", {}, r.ratio != null ? formatConc(r.ratio) : "—"),
      );
      tbody.append(tr);
    }
    tbl.append(thead, tbody);
    voxTableWrap.textContent = "";
    voxTableWrap.append(tbl);
  }

  function drawRoiTable() {
    voxTableWrap.textContent = "";
    if (!state.result || !state.roiMembers.length) return;
    const stats = computeRoiMetaboliteStats(state.result, state.roiMembers, currentQcLimits());
    const tbl = el(doc, "table", { className: "nd-data-table lcm-conc" });
    const thead = el(doc, "thead");
    const hr = el(doc, "tr");
    for (const h of ["Metabolite", "N", `Mean ± SD (${state.result.unit})`, state.result.ratioTo ? `/${state.result.ratioTo}` : "Ratio", "Mean %SD"]) {
      hr.append(el(doc, "th", {}, h));
    }
    thead.append(hr);
    const tbody = el(doc, "tbody");
    for (const r of stats.rows.slice(0, 14)) {
      const tr = el(doc, "tr");
      tr.append(
        el(doc, "td", {}, r.name),
        el(doc, "td", {}, `${r.n}/${r.totalMembers}`),
        el(doc, "td", {}, `${formatConc(r.mean)} ± ${formatConc(r.sd)}`),
        el(doc, "td", {}, r.ratioMean != null ? `${formatConc(r.ratioMean)} ± ${formatConc(r.ratioSd)}` : "—"),
        el(doc, "td", {}, r.sdPercentMean != null ? `${Math.round(r.sdPercentMean)}%` : "—"),
      );
      tbody.append(tr);
    }
    tbl.append(thead, tbody);
    voxTableWrap.append(tbl);
  }

  function drawSummaryTable() {
    summaryWrap.textContent = "";
    if (!state.result?.metaboliteSummaries?.length) return;
    const p = el(doc, "p", { className: "nd-section-title" }, `MRSI grid summary (${state.result.fittedCount} fitted voxels, %SD ≤ 20%)`);
    const tbl = el(doc, "table", { className: "nd-data-table lcm-group" });
    const thead = el(doc, "thead");
    const hr = el(doc, "tr");
    const cols = ["Metabolite", "Reliable voxels", `Median (${state.result.unit})`, "IQR", ...(state.result.ratioTo ? [`Median / ${state.result.ratioTo}`] : []), "Median %SD"];
    for (const h of cols) hr.append(el(doc, "th", {}, h));
    thead.append(hr);
    const tbody = el(doc, "tbody");
    for (const m of state.result.metaboliteSummaries.filter((x) => x.reliableVoxels > 0)) {
      const tr = el(doc, "tr");
      if (m.combination) tr.className = "lcm-combination";
      tr.append(
        el(doc, "th", { scope: "row" }, m.name),
        el(doc, "td", {}, String(m.reliableVoxels)),
        el(doc, "td", {}, m.medianConcentration != null ? formatConc(m.medianConcentration) : "—"),
        el(doc, "td", {}, m.iqrConcentration != null ? formatConc(m.iqrConcentration) : "—"),
        ...(state.result.ratioTo ? [el(doc, "td", {}, m.medianRatio != null ? formatConc(m.medianRatio) : "—")] : []),
        el(doc, "td", {}, m.medianSdPercent != null ? `${m.medianSdPercent}%` : "—"),
      );
      tbody.append(tr);
    }
    tbl.append(thead, tbody);
    const scrollWrap = el(doc, "div", { className: "nd-table-scroll" });
    scrollWrap.append(tbl);
    summaryWrap.append(p, scrollWrap);
  }

  // -------------------------------------------------------------------------
  // Spectral-point & ppm-band integral map computation ("From spectra")
  // -------------------------------------------------------------------------

  function handleSelectionChangeForSpectralMap() {
    bandAbort?.abort();
    bandAbort = null;
    const activeSpectral = state.metabolite === "__spectral__";
    const req = state.spectralMapRequest;
    state.spectralMap = null;
    spectralActions.hidden = true;
    if (activeSpectral && req) {
      void buildSpectralMap(req.kind, req, { selectOnFinish: false });
    } else if (req) {
      state.spectralMapRequest = null;
      populateMapChoices();
    }
  }

  async function buildSpectralMap(kind, params, { selectOnFinish = true } = {}) {
    bandAbort?.abort();
    const ctrl = new AbortController();
    bandAbort = ctrl;
    const myStudy = studyToken;
    const activeCube = state.lazyCube;
    const activeResult = state.result;
    const activeCoil = state.selectedCoil;
    const activeRep = state.selectedRep;
    const dims = [...currentDims()];
    const geom = currentGeometry();
    const cx = inspector.getComplexState();
    const freqMhz = activeCube?.header?.hzpppm ?? state.grid?.header?.hzpppm ?? 123.25;
    let b0OffsetPpm = null;
    let b0Skipped = 0;
    let b0Matched = 0;
    const usesB0 = Boolean(state.b0Map && cx.b0Enabled && geom?.affine && !geom.synthetic);
    const request = { kind, bandPpm: params.bandPpm ?? null, pointPpm: params.pointPpm ?? null, usesB0 };
    state.spectralMapRequest = request;
    if (usesB0) {
      const [nx, ny, nz] = dims;
      b0OffsetPpm = new Float32Array(nx * ny * nz);
      for (let z = 0; z < nz; z += 1) {
        for (let y = 0; y < ny; y += 1) {
          for (let x = 0; x < nx; x += 1) {
            const s = sampleFieldMapAtMm(state.b0Map, applyAffine(geom.affine, [x, y, z]));
            // A +B0 Hz local shift moves peaks UP by +B0/f0 ppm in the uncorrected spectrum.
            if (s.ok) {
              b0OffsetPpm[x + nx * (y + ny * z)] = s.hz / freqMhz;
              b0Matched += 1;
            } else {
              b0Skipped += 1;
            }
          }
        }
      }
    }
    // Use bounded-memory slab streaming for lazy cubes (NIfTI-MRS / stacked DICOM)
    // so whole-grid band/point maps never perform per-sample Blob.slice() reads.
    let streamVoxels = null;
    if (activeCube && typeof activeCube.streamAllVoxels === "function") {
      const swHz = activeCube.header?.spectralWidthHz ?? 2000;
      const refPpm = activeCube.header?.refPpm ?? 4.65;
      const sharedPpm = buildPpmAxis(activeCube.nPts, swHz, freqMhz, refPpm);
      streamVoxels = async (onVoxel, { signal }) => {
        await activeCube.streamAllVoxels((idx, re, im) => {
          if (myStudy !== studyToken) return;
          const spec = activeCube.isFrequencyDomain
            ? { ppm: sharedPpm, real: re, imag: im }
            : fidToSpectrum(re, im, { spectralWidthHz: swHz, frequencyMhz: freqMhz, refPpm });
          onVoxel(idx, spec);
        }, { coil: activeCoil, signal });
      };
    }
    // Fallback voxel reader for pre-fitted .coord, DMI, or WASM-backed grids.
    const reader = async (x, y, z, idx) => {
      if (myStudy !== studyToken) return null;
      if (activeCube) {
        return activeCube.readVoxelSpectrum(x, y, z, { coil: activeCoil, repetition: activeRep });
      }
      if (activeResult) {
        const vox = activeResult.voxels?.[idx];
        return vox?.fit?.coord?.ppm?.length ? { ppm: vox.fit.coord.ppm, real: vox.fit.coord.data } : null;
      }
      if (getVoxelSpectrum) {
        const p = await getVoxelSpectrum(x, y, z);
        return p?.spectrum ?? null;
      }
      return null;
    };
    try {
      onStatus("Computing spectral map…");
      const res = await computeSpectralMap(dims, reader, {
        kind,
        ppmPoint: params.pointPpm ?? 2.01,
        ppmHi: params.bandPpm?.[0] ?? 2.2,
        ppmLo: params.bandPpm?.[1] ?? 1.8,
        mode: activeResult && !activeCube ? "real" : cx.mode,
        phaseRad: activeResult && !activeCube ? 0 : cx.phaseRad,
        subtractBaseline: state.spectralBaseline,
        logScale: state.spectralLog,
        b0OffsetPpm,
        streamVoxels,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || myStudy !== studyToken) return;
      state.spectralMap = { ...res, ...request };
      spectralActions.hidden = false;
      const keepActive = selectOnFinish || state.metabolite === "__spectral__";
      const prevSelection = state.metabolite;
      if (keepActive) {
        state.metabolite = "__spectral__";
      }
      populateMapChoices();
      if (keepActive) {
        mapField.sel.value = "__spectral__";
        state.metabolite = "__spectral__";
        drawMap();
      } else {
        mapField.sel.value = prevSelection;
        state.metabolite = prevSelection;
      }
      const skipNote = b0OffsetPpm && b0Skipped > 0 ? ` (${b0Skipped}/${b0Matched + b0Skipped} voxels outside B0 map, uncorrected)` : "";
      onStatus(`Spectral map ready: ${res.descrip}${skipNote}`);
    } catch (err) {
      if (err.name !== "AbortError" && myStudy === studyToken && bandAbort === ctrl) {
        populateMapChoices();
        drawMap();
        onStatus(`Spectral map failed: ${err.message}`, true);
      }
    }
  }

  // -------------------------------------------------------------------------
  // ROI Mask recomputation & ROI mean spectrum
  // -------------------------------------------------------------------------

  async function recomputeRoi() {
    if (!state.roiMask) {
      state.roiMembers = [];
      state.roiMode = false;
      state.roiMeanSpectrum = null;
      roiLblField.wrap.hidden = true;
      roiCovField.hidden = true;
      roiModeBtn.hidden = true;
      clearRoiBtn.hidden = true;
      roiInfo.textContent = "";
      drawMap();
      drawVoxelInspector();
      return;
    }
    const geom = currentGeometry();
    const dims = currentDims();
    if (!geom?.affine || geom.synthetic) {
      state.roiMembers = [];
      state.roiMode = false;
      state.roiMeanSpectrum = null;
      roiModeBtn.hidden = true;
      roiInfo.textContent = "Load a grid reference NIfTI (.nii) to enable ROI mapping.";
      drawMap();
      drawVoxelInspector();
      return;
    }
    const cov = computeRoiCoverage(state.roiMask, { dims, affine: geom.affine }, {
      label: state.roiMask.probMode ? null : state.roiLabel,
      probThreshold: 0.5,
    });
    state.roiMembers = selectRoiMembers(cov, dims, state.roiMinCoverage / 100);
    roiCovField.hidden = false;
    roiModeBtn.hidden = state.roiMembers.length === 0;
    clearRoiBtn.hidden = false;
    roiInfo.textContent = `${state.roiMask.name}: ${state.roiMembers.length} MRSI voxels (≥ ${state.roiMinCoverage}% overlap)`;
    if (state.roiMode && state.roiMembers.length > 0) {
      await computeRoiMean();
    }
    drawMap();
    drawVoxelInspector();
  }

  async function computeRoiMean() {
    const myStudy = studyToken;
    const myGen = ++roiMeanGen;
    const specs = [];
    const vol = getVolumeForMapKey(state.result, state.metabolite, state.metric, { applyQc: true });
    const geom = currentGeometry();
    const freqMhz = state.lazyCube?.header?.hzpppm ?? state.grid?.header?.hzpppm ?? state.result?.header?.hzpppm ?? 123.25;
    const canSampleB0 = Boolean(state.b0Map && geom?.affine && !geom.synthetic);
    // Average ALL QC-kept ROI members from one consistent data domain, applying
    // B0 / QUEST shift / bounded cross-correlation frequency alignment as appropriate.
    for (const m of state.roiMembers) {
      if (myStudy !== studyToken || myGen !== roiMeanGen) return false;
      if (state.result && vol.mask[m.index] === 2) continue;
      const [x, y, z] = m.coords;
      const b0Sample = canSampleB0 ? sampleFieldMapAtMm(state.b0Map, applyAffine(geom.affine, [x, y, z])) : null;
      const b0Hz = b0Sample?.ok ? b0Sample.hz : undefined;
      if (state.result) {
        const vox = state.result.voxels?.[m.index];
        if (vox?.fit?.coord?.ppm?.length) {
          const isQuest = vox.fit.method === "quest";
          const qShiftHz = vox.fit.questParameters?.globalShiftHz;
          const shiftPpm = isQuest
            ? (Number.isFinite(qShiftHz) && freqMhz > 0 ? qShiftHz / freqMhz : vox.fit.coord.summary?.shiftPpm)
            : undefined;
          specs.push({
            ppm: vox.fit.coord.ppm,
            real: vox.fit.coord.data,
            fit: vox.fit.coord.fit,
            background: vox.fit.coord.background,
            alreadyAligned: !isQuest,
            ...(Number.isFinite(shiftPpm) ? { shiftPpm } : {}),
            frequencyMhz: freqMhz,
          });
        }
      } else if (state.lazyCube) {
        const s = await state.lazyCube.readVoxelSpectrum(x, y, z, { coil: state.selectedCoil, repetition: state.selectedRep });
        if (s?.ppm?.length) {
          specs.push({
            ...s,
            ...(Number.isFinite(b0Hz) ? { b0Hz } : {}),
            frequencyMhz: s.frequencyMhz ?? freqMhz,
          });
        }
      } else if (getVoxelSpectrum) {
        const p = await getVoxelSpectrum(x, y, z);
        if (p?.spectrum?.ppm?.length) {
          specs.push({
            ...p.spectrum,
            ...(Number.isFinite(b0Hz) ? { b0Hz } : {}),
            frequencyMhz: freqMhz,
          });
        }
      }
    }
    if (myStudy !== studyToken || myGen !== roiMeanGen) return false;
    const alignMode = state.result || canSampleB0 ? "metadata" : "xcorr";
    state.roiMeanSpectrum = computeRoiMeanSpectrum(specs, { align: alignMode, nucleus: currentNucleus() });
    return true;
  }

  // -------------------------------------------------------------------------
  // 1D Spatial Profile & 2H DMI Time Course
  // -------------------------------------------------------------------------

  let lastProfile = null;
  function drawProfile() {
    if (state.profileAxis === "off") {
      profPlot.hidden = true;
      profCsvBtn.hidden = true;
      lastProfile = null;
      return;
    }
    const dims = currentDims();
    const geom = currentGeometry();
    const vol = getVolumeForMapKey(state.result, state.metabolite, state.metric, { applyQc: true });
    const axis = state.profileAxis;
    if (state.roiMode && state.roiMembers.length > 0) {
      lastProfile = computeRoiSliceProfile(vol.values, dims, geom?.affine, state.roiMembers, axis);
    } else if (state.selected) {
      lastProfile = computeLineProfile(vol.values, dims, geom?.affine, state.selected, axis);
    } else {
      profPlot.hidden = true;
      profCsvBtn.hidden = true;
      return;
    }
    const title = lastProfile.kind === "roi"
      ? `${vol.label} along ${lastProfile.axisLabel} (ROI mean ± SD)`
      : `${vol.label} along ${lastProfile.axisLabel} through (${state.selected.join(", ")})`;
    profPlot.innerHTML = renderProfileSvg(lastProfile, { title, unitLabel: vol.unitLabel });
    profPlot.hidden = false;
    profCsvBtn.hidden = false;
  }

  function drawDmiTimeCourse() {
    if (!state.dmiTimeCourse) {
      dmiPanel.hidden = true;
      return;
    }
    dmiPanel.hidden = false;
    dmiPlot.innerHTML = renderDmiTimeCourseSvg(state.dmiTimeCourse, { activeRep: state.selectedRep });
  }

  // -------------------------------------------------------------------------
  // Event Wiring
  // -------------------------------------------------------------------------

  function selectCoords(x, y, z) {
    const [nx, ny, nz] = currentDims();
    const cx = Math.max(0, Math.min(nx - 1, x));
    const cy = Math.max(0, Math.min(ny - 1, y));
    const cz = Math.max(0, Math.min(nz - 1, z));
    state.selected = [cx, cy, cz];
    drawMap();
    drawVoxelInspector();
    onSelectVoxel(cx, cy, cz);
    void fetchCurrentVoxelSpectrum();
  }

  function bind2dClick(target) {
    target.addEventListener("click", (ev) => {
      const rect = target.getBoundingClientRect();
      const [nx, ny] = currentDims();
      const x = Math.floor(((ev.clientX - rect.left) / rect.width) * nx);
      const y = Math.floor(((ev.clientY - rect.top) / rect.height) * ny);
      selectCoords(x, y, state.slice);
    });
  }
  bind2dClick(canvas);
  bind2dClick(cmpCanvasA);
  bind2dClick(cmpCanvasB);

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
    const isSpecial = state.metabolite.startsWith("__");
    metricField.wrap.hidden = !state.result || isSpecial;
    sdField.hidden = !state.result || isSpecial || state.metric === "sdPercent";
    snrField.hidden = !state.result || isSpecial;
    fwhmField.hidden = !state.result || isSpecial;
    populateCompareChoices();
    drawMap();
  });
  metricField.sel.addEventListener("change", () => {
    state.metric = metricField.sel.value;
    sdField.hidden = !state.result || state.metabolite.startsWith("__") || state.metric === "sdPercent";
    drawMap();
  });
  cmapField.sel.addEventListener("change", () => {
    state.colormap = cmapField.sel.value;
    if (state.displayMode === "3d") {
      const vol = getVolumeForMapKey(state.result, state.metabolite, state.metric, { applyQc: true });
      void drawNiivueOverlay(vol, { reloadVolumes: false });
    } else {
      drawMap();
    }
  });
  compareField.sel.addEventListener("change", () => {
    state.compareTarget = compareField.sel.value;
    drawMap();
  });
  sdInput.addEventListener("input", () => {
    state.maxSdPercent = Number(sdInput.value);
    sdVal.textContent = `≤ ${state.maxSdPercent}%`;
    drawMap();
    if (state.roiMode) void computeRoiMean().then(() => drawVoxelInspector());
    else drawVoxelInspector();
  });
  snrInput.addEventListener("input", () => {
    const v = parseFloat(snrInput.value);
    state.minSnr = Number.isFinite(v) && v > 0 ? v : null;
    drawMap();
    if (state.roiMode) void computeRoiMean().then(() => drawVoxelInspector());
  });
  fwhmInput.addEventListener("input", () => {
    const v = parseFloat(fwhmInput.value);
    state.maxFwhmPpm = Number.isFinite(v) && v > 0 ? v : null;
    drawMap();
    if (state.roiMode) void computeRoiMean().then(() => drawVoxelInspector());
  });
  sliceInput.addEventListener("input", () => {
    state.slice = Number(sliceInput.value);
    drawMap();
  });
  repInput.addEventListener("input", () => {
    state.selectedRep = Number(repInput.value);
    const total = state.lazyCube?.repetitions?.length ?? 1;
    repVal.textContent = `${state.selectedRep + 1}/${total}`;
    handleSelectionChangeForSpectralMap();
    void fetchCurrentVoxelSpectrum();
    if (state.roiMembers.length > 0) {
      state.roiMeanSpectrum = null;
      void computeRoiMean().then((updated) => {
        if (updated && state.roiMode) drawVoxelInspector();
      });
    }
    drawDmiTimeCourse();
  });

  // NiiVue option listeners (incremental property updates without reloading T1!)
  const updateNvFast = () => {
    if (state.displayMode !== "3d") return;
    const vol = getVolumeForMapKey(state.result, state.metabolite, state.metric, { applyQc: true });
    void drawNiivueOverlay(vol, { reloadVolumes: false });
  };
  nvLayoutField.sel.addEventListener("change", () => { state.nvLayout = nvLayoutField.sel.value; updateNvFast(); });
  nvOpInput.addEventListener("input", () => { state.nvOpacity = Number(nvOpInput.value); updateNvFast(); });
  nvSmoothCb.addEventListener("change", () => { state.nvSmooth = nvSmoothCb.checked; updateNvFast(); });
  nvAlignCb.addEventListener("change", () => { state.nvAlignMrsi = nvAlignCb.checked; nvLoadedKey = null; drawMap(); });
  nvCbarCb.addEventListener("change", () => { state.nvColorbar = nvCbarCb.checked; updateNvFast(); });

  // Spectral map actions
  specBaseCb.addEventListener("change", () => {
    state.spectralBaseline = specBaseCb.checked;
    if (state.spectralMapRequest) {
      state.spectralMap = null;
      spectralActions.hidden = true;
      void buildSpectralMap(state.spectralMapRequest.kind, state.spectralMapRequest, { selectOnFinish: false });
    }
  });
  specLogCb.addEventListener("change", () => {
    state.spectralLog = specLogCb.checked;
    if (state.spectralMapRequest) {
      state.spectralMap = null;
      spectralActions.hidden = true;
      void buildSpectralMap(state.spectralMapRequest.kind, state.spectralMapRequest, { selectOnFinish: false });
    }
  });
  exportSpectralBtn.addEventListener("click", () => {
    if (!state.spectralMap) return;
    const nii = writeNifti1Float32(state.spectralMap.values, currentDims(), currentGeometry(), { descrip: state.spectralMap.descrip });
    const slug = state.spectralMap.descrip.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
    downloadFile(new File([nii], `${slug || "spectral_map"}.nii`));
  });
  function spectralMapUsesB0() {
    // A corrected map stays exportable while a new, uncorrected request loads.
    return state.spectralMap?.usesB0 || state.spectralMapRequest?.usesB0;
  }

  function clearSpectralMap() {
    bandAbort?.abort();
    bandAbort = null;
    state.spectralMap = null;
    state.spectralMapRequest = null;
    spectralActions.hidden = true;
    inspector.setBand(null);
    if (state.metabolite === "__spectral__") state.metabolite = "";
    populateMapChoices();
  }

  clearSpectralBtn.addEventListener("click", () => {
    clearSpectralMap();
    drawMap();
  });

  // ROI listeners
  roiInput.addEventListener("change", async () => {
    const file = roiInput.files?.[0];
    roiInput.value = "";
    if (!file) return;
    const myStudy = studyToken;
    const myLoad = ++roiLoadGen;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (myStudy !== studyToken || myLoad !== roiLoadGen) return;
      const vol = loadNiftiScalarVolume(bytes, file.name);
      const labels = roiMaskLabels(vol);
      state.roiMask = { ...vol, labels, probMode: false };
      state.roiLabel = labels.length > 1 ? labels[0] : null;
      roiLblField.sel.textContent = "";
      if (labels.length > 1) {
        for (const l of labels) roiLblField.sel.append(new Option(`Label ${l}`, String(l)));
        roiLblField.sel.value = String(state.roiLabel);
        roiLblField.wrap.hidden = false;
      } else {
        roiLblField.wrap.hidden = true;
      }
      tissueRoiField.sel.value = "";
      await recomputeRoi();
    } catch (err) {
      if (myStudy !== studyToken || myLoad !== roiLoadGen) return;
      roiInfo.textContent = `Could not read ROI: ${err.message}`;
    }
  });
  tissueRoiField.sel.addEventListener("change", async () => {
    roiLoadGen += 1;
    const key = tissueRoiField.sel.value;
    if (!key) { state.roiMask = null; await recomputeRoi(); return; }
    const tMasks = getTissueMasks?.();
    if (!tMasks?.[key]) return;
    state.roiMask = {
      name: `MindMap ${key.toUpperCase()}`,
      dims: tMasks.dims,
      affine: tMasks.affine,
      data: tMasks[key],
      labels: [1],
      probMode: true,
    };
    state.roiLabel = null;
    roiLblField.wrap.hidden = true;
    await recomputeRoi();
  });
  roiLblField.sel.addEventListener("change", () => {
    state.roiLabel = Number(roiLblField.sel.value);
    void recomputeRoi();
  });
  roiCovInput.addEventListener("change", () => {
    state.roiMinCoverage = Math.max(1, Math.min(100, Number(roiCovInput.value) || 50));
    void recomputeRoi();
  });
  roiModeBtn.addEventListener("click", async () => {
    state.roiMode = !state.roiMode;
    roiModeBtn.setAttribute("aria-pressed", String(state.roiMode));
    if (state.roiMode) await computeRoiMean();
    drawVoxelInspector();
    drawProfile();
  });
  clearRoiBtn.addEventListener("click", () => {
    roiLoadGen += 1;
    roiMeanGen += 1;
    state.roiMask = null;
    tissueRoiField.sel.value = "";
    roiModeBtn.setAttribute("aria-pressed", "false");
    void recomputeRoi();
  });

  // Profile CSV export
  profCsvBtn.addEventListener("click", () => {
    if (!lastProfile) return;
    const csv = profileToCsv(lastProfile, state.metabolite.replace(/^__|__$/g, ""));
    downloadFile(new File([csv], `mrsi_profile_${["x", "y", "z"][lastProfile.axis]}.csv`, { type: "text/csv" }));
  });

  // Grid reference NIfTI geometry & .coord index-base listeners
  function cloneGeometry(geom) {
    if (!geom) return null;
    return {
      ...geom,
      affine: geom.affine ? geom.affine.map((row) => Array.from(row)) : null,
      sform: geom.sform ? geom.sform.map((row) => Array.from(row)) : null,
      qform: geom.qform ? geom.qform.map((row) => Array.from(row)) : null,
      voxelSizeMm: geom.voxelSizeMm ? Array.from(geom.voxelSizeMm) : null,
    };
  }

  function rebuildCoordStudy() {
    if (!state.result?._coordEntries) return;
    const idxBase = state.coordIndexBase === "0" ? 0 : state.coordIndexBase === "1" ? 1 : "auto";
    // Validate & rebuild BEFORE clearing spectral map state so a rejected index-base
    // or mismatched geometry file preserves the current spectral map intact.
    const rebuilt = loadCoordGridStudy(state.result._coordEntries, {
      name: state.result.name,
      referenceGeometry: state.referenceGeometry,
      indexBase: idxBase,
    });
    bandAbort?.abort();
    bandAbort = null;
    state.spectralMap = null;
    state.spectralMapRequest = null;
    spectralActions.hidden = true;
    inspector.setBand(null);
    if (state.metabolite === "__spectral__") state.metabolite = "";
    state.result = rebuilt;
    if (state.grid) {
      state.grid.dims = rebuilt.dims;
      state.grid.geometry = rebuilt.geometry;
      state.grid.mask = rebuilt.mask;
    }
    const [nx, ny, nz] = rebuilt.dims;
    sliceField.hidden = nz <= 1;
    sliceInput.max = String(Math.max(0, nz - 1));
    state.slice = Math.min(state.slice, Math.max(0, nz - 1));
    sliceInput.value = String(state.slice);
    if (rebuilt.representativeIndex != null) {
      const idx = rebuilt.representativeIndex;
      state.selected = [idx % nx, Math.floor(idx / nx) % ny, Math.floor(idx / (nx * ny))];
      state.slice = state.selected[2];
      sliceInput.value = String(state.slice);
    }
    reslicedAnatCache = null;
    nvLoadedKey = null;
    refreshGeometryCapabilities();
    populateMapChoices();
    if (state.roiMask) void recomputeRoi();
    if (state.b0Map) {
      const cov = auditB0Coverage(state.b0Map);
      b0Info.textContent = `B0 map: ${state.b0Map.name} (${state.b0Map.dims.join("×")}) · ${cov.matched}/${cov.total} matched${cov.skipped > 0 ? ` (${cov.skipped} skipped — uncorrected)` : ""}`;
    }
    onResultUpdated?.(rebuilt);
    drawMap();
    drawVoxelInspector();
    drawSummaryTable();
  }

  indexBaseField.sel.addEventListener("change", () => {
    const prev = state.coordIndexBase;
    state.coordIndexBase = indexBaseField.sel.value;
    try {
      rebuildCoordStudy();
    } catch (err) {
      state.coordIndexBase = prev;
      indexBaseField.sel.value = prev;
      onStatus(err.message, true);
    }
  });

  geomInput.addEventListener("change", async () => {
    const file = geomInput.files?.[0];
    geomInput.value = "";
    if (!file) return;
    const myStudy = studyToken;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (myStudy !== studyToken) return;
      const refGeom = readNiftiGridGeometry(bytes, file.name);
      if (state.result?._coordEntries) {
        const prevRef = state.referenceGeometry;
        state.referenceGeometry = refGeom;
        try {
          rebuildCoordStudy();
        } catch (err) {
          state.referenceGeometry = prevRef;
          throw err;
        }
      } else {
        const curDims = currentDims();
        if (refGeom.dims[0] !== curDims[0] || refGeom.dims[1] !== curDims[1] || refGeom.dims[2] !== curDims[2]) {
          throw new Error(`Reference NIfTI dimensions (${refGeom.dims.join("×")}) do not match MRSI grid (${curDims.join("×")}).`);
        }
        state.referenceGeometry = refGeom;
        const nextGeom = cloneGeometry(refGeom);
        if (state.result) state.result.geometry = nextGeom;
        if (state.lazyCube) state.lazyCube.geometry = nextGeom;
        if (state.grid) state.grid.geometry = nextGeom;
        reslicedAnatCache = null;
        nvLoadedKey = null;
        if (spectralMapUsesB0()) clearSpectralMap();
        refreshGeometryCapabilities();
        if (state.roiMask) void recomputeRoi();
        if (state.b0Map) {
          const cov = auditB0Coverage(state.b0Map);
          b0Info.textContent = `B0 map: ${state.b0Map.name} (${state.b0Map.dims.join("×")}) · ${cov.matched}/${cov.total} matched${cov.skipped > 0 ? ` (${cov.skipped} skipped — uncorrected)` : ""}`;
        }
        drawMap();
        drawVoxelInspector();
      }
      onStatus(`Grid geometry loaded from ${file.name}`);
    } catch (err) {
      if (myStudy !== studyToken) return;
      geomInfo.textContent = `Could not apply grid geometry: ${err.message}`;
      onStatus(err.message, true);
    }
  });

  clearGeomBtn.addEventListener("click", () => {
    roiLoadGen += 1;
    b0LoadGen += 1;
    roiMeanGen += 1;
    state.referenceGeometry = null;
    state.roiMask = null;
    state.roiMembers = [];
    state.roiMode = false;
    state.roiMeanSpectrum = null;
    if (spectralMapUsesB0() && !state.result?._coordEntries) clearSpectralMap();
    state.b0Map = null;
    tissueRoiField.sel.value = "";
    roiLblField.wrap.hidden = true;
    roiCovField.hidden = true;
    roiModeBtn.hidden = true;
    roiModeBtn.setAttribute("aria-pressed", "false");
    clearRoiBtn.hidden = true;
    clearB0Btn.hidden = true;
    if (state.result?._coordEntries) {
      rebuildCoordStudy();
    } else {
      const restored = cloneGeometry(state.originalGeometry);
      if (restored) {
        if (state.result) state.result.geometry = restored;
        if (state.lazyCube) state.lazyCube.geometry = restored;
        if (state.grid) state.grid.geometry = restored;
      }
      reslicedAnatCache = null;
      nvLoadedKey = null;
      refreshGeometryCapabilities();
      drawMap();
      drawVoxelInspector();
    }
  });

  // B0 map & Lazy preload listeners
  function replaceB0Map(map) {
    state.b0Map = map;
    if (spectralMapUsesB0()) {
      clearSpectralMap();
      drawMap();
    }
  }

  b0Input.addEventListener("change", async () => {
    const file = b0Input.files?.[0];
    b0Input.value = "";
    if (!file) return;
    if (currentGeometry()?.synthetic) {
      b0Info.textContent = "Load a grid reference NIfTI (.nii) before applying a B0 map.";
      return;
    }
    const myStudy = studyToken;
    const myLoad = ++b0LoadGen;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (myStudy !== studyToken || myLoad !== b0LoadGen) return;
      const vol = loadNiftiScalarVolume(bytes, file.name);
      vol._invAffine = invertAffine4(vol.affine);
      replaceB0Map(vol);
      clearB0Btn.hidden = false;
      const cov = auditB0Coverage(vol);
      const skipTxt = cov.skipped > 0 ? ` (${cov.skipped} skipped — uncorrected)` : "";
      b0Info.textContent = `B0 map: ${file.name} (${vol.dims.join("×")}) · ${cov.matched}/${cov.total} matched${skipTxt}`;
      if (state.roiMembers.length > 0) {
        state.roiMeanSpectrum = null;
        await computeRoiMean();
        if (myStudy !== studyToken || myLoad !== b0LoadGen) return;
      }
      drawVoxelInspector();
    } catch (err) {
      if (myStudy !== studyToken || myLoad !== b0LoadGen) return;
      b0Info.textContent = `Could not read B0 map: ${err.message}`;
    }
  });
  clearB0Btn.addEventListener("click", async () => {
    b0LoadGen += 1;
    replaceB0Map(null);
    clearB0Btn.hidden = true;
    b0Info.textContent = "";
    if (state.roiMembers.length > 0) {
      state.roiMeanSpectrum = null;
      await computeRoiMean();
    }
    drawVoxelInspector();
  });
  preloadBtn.addEventListener("click", async () => {
    if (!state.lazyCube || state.lazyCube.isPreloaded) return;
    preloadBtn.disabled = true;
    preloadBtn.textContent = "Loading spectra…";
    try {
      await state.lazyCube.preload();
      preloadBtn.textContent = "Spectra in memory";
    } catch (err) {
      preloadBtn.disabled = false;
      preloadBtn.textContent = `Load spectra (${formatBytes(state.lazyCube.totalBytes)})`;
      onStatus(`Preload failed: ${err.message}`, true);
    }
  });

  // 2H DMI time course listeners
  dmiNormField.sel.addEventListener("change", () => {
    state.dmiNorm = dmiNormField.sel.value;
    void fetchCurrentVoxelSpectrum();
  });
  dmiCsvBtn.addEventListener("click", () => {
    if (!state.dmiTimeCourse) return;
    const v = state.selected ? `_x${state.selected[0]}_y${state.selected[1]}_z${state.selected[2]}` : "";
    downloadFile(new File([dmiTimeCourseCsv(state.dmiTimeCourse)], `dmi_timecourse${v}.csv`, { type: "text/csv" }));
  });

  function refreshTissueRoiAvailability() {
    const tMasks = getTissueMasks?.();
    tissueRoiField.wrap.hidden = !tMasks?.gm;
  }

  return {
    setGrid(grid, { lazyCube = null } = {}) {
      // Abort any in-flight spectral/voxel/ROI/B0 work and clear subject-specific ROI/B0 state.
      bandAbort?.abort();
      bandAbort = null;
      studyToken += 1;
      voxelReadGen += 1;
      roiLoadGen += 1;
      b0LoadGen += 1;
      roiMeanGen += 1;
      nvLoadedKey = null;
      state.grid = grid;
      state.lazyCube = lazyCube;
      state.result = null;
      state.previousResults = [];
      state.previewSpectrum = null;
      state.spectralMap = null;
      state.spectralMapRequest = null;
      state.dmiTimeCourse = null;
      state.selectedCoil = "combined";
      state.selectedRep = 0;
      state.roiMask = null;
      state.roiLabel = null;
      state.roiMembers = [];
      state.roiMode = false;
      state.roiMeanSpectrum = null;
      state.b0Map = null;
      state.referenceGeometry = null;
      state.originalGeometry = cloneGeometry(lazyCube?.geometry ?? grid?.geometry ?? null);
      state.coordIndexBase = "auto";
      tissueRoiField.sel.value = "";
      roiLblField.wrap.hidden = true;
      roiCovField.hidden = true;
      roiModeBtn.hidden = true;
      roiModeBtn.setAttribute("aria-pressed", "false");
      clearRoiBtn.hidden = true;
      roiInfo.textContent = "";
      clearB0Btn.hidden = true;
      b0Info.textContent = "";
      spectralActions.hidden = true;
      dmiPanel.hidden = true;
      reslicedAnatCache = null;

      const [nx, ny, nz] = currentDims();
      state.slice = Math.floor(nz / 2);
      sliceField.hidden = nz <= 1;
      sliceInput.max = String(Math.max(0, nz - 1));
      sliceInput.value = String(state.slice);

      const nReps = lazyCube?.repetitions?.length ?? 1;
      repField.hidden = nReps <= 1;
      repInput.max = String(Math.max(0, nReps - 1));
      repInput.value = "0";
      repVal.textContent = `1/${nReps}`;

      if (lazyCube && !lazyCube.isPreloaded) {
        preloadBtn.hidden = false;
        preloadBtn.disabled = false;
        preloadBtn.textContent = `Load spectra (${formatBytes(lazyCube.totalBytes)})`;
      } else {
        preloadBtn.hidden = true;
      }

      refreshTissueRoiAvailability();
      refreshGeometryCapabilities();
      populateMapChoices();

      // Default to highest-SNR voxel
      const mask = lazyCube?.mask ?? grid?.mask;
      let bestIdx = 0;
      let bestSnr = -1;
      for (let i = 0; i < (mask?.snr?.length ?? 0); i += 1) {
        if ((!mask.selected || mask.selected[i]) && mask.snr[i] > bestSnr) {
          bestSnr = mask.snr[i];
          bestIdx = i;
        }
      }
      state.selected = [bestIdx % nx, Math.floor(bestIdx / nx) % ny, Math.floor(bestIdx / (nx * ny))];
      drawMap();
      drawVoxelInspector();
      drawSummaryTable();
      if (lazyCube) void fetchCurrentVoxelSpectrum();
    },
    /** Update mask/grid metadata in place without wiping loaded ROI or B0 maps. */
    updateGridMask(grid) {
      roiMeanGen += 1;
      state.grid = grid;
      state.result = null;
      state.roiMeanSpectrum = null;
      nvLoadedKey = null;
      populateMapChoices();
      drawMap();
      drawVoxelInspector();
      drawSummaryTable();
      if (state.roiMembers.length > 0) {
        void computeRoiMean().then((updated) => {
          if (updated && state.roiMode) drawVoxelInspector();
        });
      }
    },
    setPreviewSpectrum(preview) {
      state.previewSpectrum = preview;
      drawVoxelInspector();
    },
    setResult(result) {
      // Preserve previous fit on the same grid for side-by-side LCModel vs QUEST comparison!
      if (state.result && state.result !== result && state.result.dims.join(",") === result.dims.join(",")) {
        state.previousResults.push(state.result);
        if (state.previousResults.length > 4) state.previousResults.shift();
      }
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
      if (!state.metabolite || state.metabolite.startsWith("__")) {
        state.metabolite = result.maps?.["NAA+NAAG"] ? "NAA+NAAG" : (result.metabolites?.[0] ?? "__snr__");
        mapField.sel.value = state.metabolite;
      }
      refreshTissueRoiAvailability();
      refreshGeometryCapabilities();
      populateMapChoices();
      if (result.representativeIndex != null) {
        const idx = result.representativeIndex;
        state.selected = [idx % nx, Math.floor(idx / nx) % ny, Math.floor(idx / (nx * ny))];
        state.slice = state.selected[2];
        sliceInput.value = String(state.slice);
      }
      if (state.roiMask) void recomputeRoi();
      drawMap();
      drawVoxelInspector();
      drawSummaryTable();
    },
    notifyAnatomyChanged() {
      reslicedAnatCache = null;
      nvLoadedKey = null;
      refreshTissueRoiAvailability();
      if (state.displayMode === "3d") drawMap();
    },
    getState() {
      return { ...state };
    },
  };
}
