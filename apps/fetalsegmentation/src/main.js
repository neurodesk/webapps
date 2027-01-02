// SVRTK Fetal Segmentation (BOUNTI) in the browser: 3D fetal brain extraction
// and 19-label anatomical tissue parcellation on WebGPU / WebAssembly.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  applyLabelColormap,
  bindInfoTooltips,
  clearFieldError,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  showFieldError,
} from "@neurodesk/webapp-components/ui";
import { createMaskEditor } from "@neurodesk/webapp-components/elements/mask-editor";
import { createElement } from "@neurodesk/webapp-components/core";
import { decodeNiftiBuffer, downloadFile, parseNiftiHeader } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  buildBetColormap,
  buildBountiColormap,
  buildVolumetryCsv,
  buildVolumetryJson,
  computeBountiVolumetry,
  MAX_INPUT_VOXELS,
  parseNifti3D,
  protocolById,
  resolveSegmentationPlan,
  writeLabelNiftiGz,
} from "@neurodesk/fetalsegmentation";
import {
  APP,
  buildOutputFilenames,
  describePlan,
  distinctGroups,
  filterReportRows,
  parseGaWeeks,
} from "./config.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { privacy: "#privacyBtn" },
});

let viewer;
let viewerReady;
let viewQueue = Promise.resolve();
let viewRevision = 0;
let editor = null;
let editing = null;
let shownSource = null;
let overlayVisible = true;
let activeOverlayStage = "segmentation";
let overlayOpacity = 0.65;
let activeView = "multiplanar";

const layouts = {
  multiplanar: () => {
    viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
  },
  axial: () => { viewer.sliceType = SLICE_TYPE.AXIAL; },
  coronal: () => { viewer.sliceType = SLICE_TYPE.CORONAL; },
  sagittal: () => { viewer.sliceType = SLICE_TYPE.SAGITTAL; },
};

function setViewMode(id) {
  activeView = id;
  const isReport = id === "volumes";
  $("reportView").hidden = !isReport;
  toolbar.contrast?.setAvailable(!isReport);
  toolbar.setActive(id);
  if (!isReport && viewer) {
    layouts[id]();
    viewer.drawScene();
  }
}

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: "multiplanar", label: "3-Plane", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "volumes", label: "Volumes" },
  ].map((view) => ({
    ...view,
    onClick: () => setViewMode(view.id),
  })),
});
$("viewer").prepend(toolbar);
toolbar.control("overlayOpacity").value = String(overlayOpacity);
toolbar.control("overlayOpacityValue").textContent = `${Math.round(overlayOpacity * 100)}%`;

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

let source = null;
let seriesList = [];
let outputs = {};
let lastResult = null;
let job = null;
let gaFromExample = false;

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (job?.kind === "running" || editing) return;
    if (stage === "segmentation" || stage === "brain_mask") {
      if (activeOverlayStage === stage && activeView !== "volumes") {
        overlayVisible = !overlayVisible;
      } else {
        activeOverlayStage = stage;
        overlayVisible = true;
      }
      setViewMode(activeView === "volumes" ? "multiplanar" : activeView);
      void show();
    } else if (stage === "volumetry_csv" || stage === "volumetry_json") {
      setViewMode("volumes");
    } else {
      setViewMode(activeView === "volumes" ? "multiplanar" : activeView);
      void show();
    }
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
  onEdit: (stage, entry) => void editResult(stage, entry),
});

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function readParamsFromUi() {
  const protocol = $("protocolSelect").value;
  const spec = protocolById(protocol);
  const mode = spec.supportsFlipTta ? $("modeSelect").value : "standard";
  const skipBet = spec.supportsFlipTta ? $("skipBet").checked : false;
  const gaWeeks = spec.supportsFlipTta ? parseGaWeeks($("gaInput").value) : null;
  const backend = $("backend").value;
  return { protocol, mode, skipBet, gaWeeks, backend };
}

function syncProtocolControls() {
  const protocol = $("protocolSelect").value;
  const spec = protocolById(protocol);
  const isBounti = spec.supportsFlipTta;
  $("modeField").hidden = !isBounti;
  $("gaField").hidden = !isBounti;
  $("skipBetField").hidden = !isBounti;
  $("modelHint").textContent = describePlan({
    protocol,
    mode: isBounti ? $("modeSelect").value : "standard",
    skipBet: isBounti ? $("skipBet").checked : false,
  });
}

function applyParameters(params, { fromExample = false } = {}) {
  if (!params) return;
  if (params.protocol) $("protocolSelect").value = params.protocol;
  syncProtocolControls();
  if (params.mode && !$("modeField").hidden) $("modeSelect").value = params.mode;
  if (params.gaWeeks !== undefined && !$("gaField").hidden) {
    $("gaInput").value = params.gaWeeks === null ? "" : String(params.gaWeeks);
    gaFromExample = fromExample && params.gaWeeks !== null;
  }
  if (typeof params.skipBet === "boolean" && !$("skipBetField").hidden) {
    $("skipBet").checked = params.skipBet;
  }
  if (params.backend) $("backend").value = params.backend;
  syncProtocolControls();
}

function refreshControls() {
  const busy = job !== null;
  exampleControl.setDisabled(busy);
  $("imageInput").disabled = busy;
  $("seriesSelect").disabled = busy;
  $("protocolSelect").disabled = busy;
  $("modeSelect").disabled = busy;
  $("gaInput").disabled = busy;
  $("backend").disabled = busy;
  $("skipBet").disabled = busy;
  results.inert = job?.kind === "running";
  $("runButton").disabled = busy || !source;
}

function begin(kind, message) {
  if (job) throw new Error("Another operation is already running.");
  const controller = new AbortController();
  job = { kind, controller, worker: null };
  progress.begin(message);
  status(message);
  refreshControls();
  return job;
}

function end(current, message, { success = true, error = false, value } = {}) {
  if (job !== current) return false;
  current.worker?.terminate();
  job = null;
  progress.end(message, { success });
  status(message, error);
  refreshControls();
  if (current.completion) {
    if (success) current.completion.resolve(value);
    else current.completion.reject(current.controller.signal.aborted ? current.controller.signal.reason : new Error(message));
  }
  return true;
}

function closeEdit() {
  editing = null;
  const cancelled = editor?.cancel();
  results.setEditingEnabled(!editor || editor.session.state === "idle");
  return cancelled;
}

function formatPercentile(norm) {
  if (!norm) return "—";
  return `${norm.percentile.toFixed(1)}%`;
}

function renderReportTable() {
  const tbody = $("reportTable").tBodies[0];
  const compBody = $("compositeTable").tBodies[0];
  const vol = lastResult?.volumetry ?? null;

  $("downloadCsvBtn").disabled = !lastResult?.csvFile;
  $("downloadJsonBtn").disabled = !lastResult?.jsonFile;

  if (!lastResult) {
    $("reportSummary").textContent = "Run BOUNTI segmentation to quantify fetal brain tissue volumes.";
    tbody.replaceChildren();
    compBody.replaceChildren();
    $("compositeTableWrap").hidden = true;
    return;
  }

  if (!vol) {
    $("reportSummary").textContent = `Fetal brain extraction (BET): ${lastResult.betVolumeMl.toFixed(2)} mL (${lastResult.betVoxels.toLocaleString()} voxels).`;
    tbody.replaceChildren();
    compBody.replaceChildren();
    $("compositeTableWrap").hidden = true;
    return;
  }

  const filtered = filterReportRows(vol.structures, {
    group: $("reportGroupFilter").value,
    query: $("reportSearch").value,
  });
  const shownMl = filtered.reduce((sum, r) => sum + r.volumeMl, 0);
  const gaNote = vol.gaWeeks !== null
    ? (vol.centilesAvailable ? ` · GA ${vol.gaWeeks}w normative centiles` : ` · GA ${vol.gaWeeks}w (centiles cover 20–40w)`)
    : "";
  $("reportSummary").textContent = `Showing ${filtered.length} of ${vol.structures.length} BOUNTI structures (${vol.detectedCount} detected) · total ${shownMl.toFixed(2)} mL (ICV ${vol.totalIcvMl.toFixed(2)} mL)${gaNote}. Research use only.`;

  tbody.replaceChildren(
    ...filtered.map((row) => createElement("tr", {}, [
      createElement("td", { className: "nd-numeric", text: String(row.id) }),
      createElement("td", { text: row.name }),
      createElement("td", { text: row.groupLabel }),
      createElement("td", { className: "nd-numeric", text: row.volumeMm3.toFixed(1) }),
      createElement("td", { className: "nd-numeric", text: row.volumeMl.toFixed(3) }),
      createElement("td", { className: "nd-numeric", text: row.meanIntensity === null ? "—" : row.meanIntensity.toFixed(1) }),
      createElement("td", { className: "nd-numeric", text: row.sdIntensity === null ? "—" : row.sdIntensity.toFixed(1) }),
      createElement("td", { className: "nd-numeric", text: formatPercentile(row.normative) }),
    ])),
  );

  $("compositeTableWrap").hidden = false;
  compBody.replaceChildren(
    ...vol.composites.map((comp) => createElement("tr", {}, [
      createElement("td", { text: comp.name }),
      createElement("td", { className: "nd-numeric", text: comp.volumeMm3.toFixed(1) }),
      createElement("td", { className: "nd-numeric", text: comp.volumeMl.toFixed(3) }),
      createElement("td", { className: "nd-numeric", text: formatPercentile(comp.normative) }),
    ])),
  );
}

function populateReportGroups(structures) {
  const groups = distinctGroups(structures);
  $("reportGroupFilter").replaceChildren(
    createElement("option", { value: "all", text: "All groups" }),
    ...groups.map((g) => createElement("option", { value: g.id, text: g.label })),
  );
  $("reportGroupFilter").value = "all";
  $("reportSearch").value = "";
}

function renderOutputs() {
  results.render(outputs);
  $("outputSection").open = Boolean(lastResult);
  for (const [index, key] of Object.keys(outputs).entries()) {
    const active = (key === "input" && activeView !== "volumes")
      || (key === activeOverlayStage && overlayVisible && activeView !== "volumes")
      || ((key === "volumetry_csv" || key === "volumetry_json") && activeView === "volumes");
    $("resultList").children[index]?.querySelector(".nd-view-btn")?.classList.toggle("active", active);
  }
  renderReportTable();
}

function clearResults() {
  closeEdit();
  lastResult = null;
  activeOverlayStage = "segmentation";
  outputs = source ? { input: { description: "Input scan", isInput: true, file: source.file } } : {};
  populateReportGroups([]);
  if (activeView === "volumes") setViewMode("multiplanar");
  renderOutputs();
}

function colormapForStage(stage) {
  if (stage === "brain_mask" || lastResult?.protocol === "bet") {
    return buildBetColormap();
  }
  return buildBountiColormap();
}

async function ensureViewer() {
  viewerReady ??= (async () => {
    viewer = new NiiVue({ isDragDropEnabled: false });
    await viewer.attachTo("gl1");
    toolbar.contrast?.attach(viewer);
    layouts.multiplanar();
    viewer.isLegendVisible = false;
    editor = createMaskEditor({
      nv: viewer,
      onApply: async (_stage, editedFile) => {
        const session = editing;
        const targetResult = lastResult;
        const edited = parseNifti3D(new Uint8Array(await editedFile.arrayBuffer()));
        if (editing !== session || !targetResult || lastResult !== targetResult) return;
        const labels = Uint8Array.from(edited.data, (v) => Math.max(0, Math.min(255, Math.round(v))));
        const names = buildOutputFilenames(targetResult.sourceFile.name, targetResult.protocol);
        const segBytes = writeLabelNiftiGz(labels, edited.dims, edited.affine, {
          description: `SVRTK ${targetResult.protocol} edited mask`,
        });
        const segFile = new File([segBytes], names.segmentation, { type: "application/gzip" });

        let volumetry = null;
        let csvFile = null;
        let csvRawFile = null;
        let jsonFile = null;
        let betVoxels = targetResult.betVoxels;
        let betVolumeMl = targetResult.betVolumeMl;

        if (targetResult.protocol === "bet") {
          betVoxels = labels.reduce((s, v) => s + (v > 0 ? 1 : 0), 0);
          betVolumeMl = Number(((betVoxels * edited.voxelVolumeMm3) / 1000).toFixed(4));
        } else {
          volumetry = computeBountiVolumetry({
            labels,
            imageData: targetResult.imageData,
            affine: edited.affine,
            voxelVolumeMm3: edited.voxelVolumeMm3,
            gaWeeks: targetResult.provenance?.gaWeeks ?? null,
          });
          csvFile = new File([buildVolumetryCsv(volumetry, { neutralizeFormula: true })], names.csv, { type: "text/csv" });
          csvRawFile = new File([buildVolumetryCsv(volumetry, { neutralizeFormula: false })], names.csv, { type: "text/csv" });
          jsonFile = new File(
            [buildVolumetryJson(volumetry, { inputFile: targetResult.sourceFile.name, provenance: targetResult.provenance, edited: true })],
            names.json,
            { type: "application/json" },
          );
        }

        if (editing !== session || lastResult !== targetResult) return;
        lastResult = {
          ...targetResult,
          segFile,
          volumetry,
          csvFile,
          jsonFile,
          betVoxels,
          betVolumeMl,
        };
        outputs = buildResultMap({
          sourceFile: targetResult.sourceFile,
          protocol: targetResult.protocol,
          segFile,
          betFile: targetResult.betFile,
          csvFile,
          csvRawFile,
          jsonFile,
        });
        editing = null;
        populateReportGroups(volumetry?.structures ?? []);
        renderOutputs();
        status(volumetry ? `Mask updated · ${volumetry.detectedCount}/19 structures` : "Brain mask updated");
        await show();
      },
      onCancel: () => {
        if (!editing) return;
        editing = null;
        status("Edit discarded");
      },
      onError: (_stage, error) => status(error.message, true),
    });
    editor.addEventListener("nd-mask-edit-end", () => {
      editing = null;
      results.setEditingEnabled(true);
    });
    editor.addEventListener("nd-mask-edit-start", ({ detail }) => status(detail.message));
    toolbar.after(editor);
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string;
    });
    return viewer;
  })();
  return viewerReady;
}

function buildResultMap({ sourceFile, protocol, segFile, betFile, csvFile, csvRawFile, jsonFile }) {
  const map = {
    input: { description: "Input scan", isInput: true, file: sourceFile },
    segmentation: {
      description: protocol === "bet" ? "Fetal brain mask (BET)" : "BOUNTI 19-label mask",
      file: segFile,
      editable: true,
    },
  };
  if (betFile && protocol !== "bet") {
    map.brain_mask = { description: "Fetal brain mask (BET)", file: betFile };
  }
  if (csvFile) {
    map.volumetry_csv = {
      description: "Volumetry report (CSV)",
      file: csvFile,
      ...(csvRawFile ? { handoffFile: csvRawFile } : {}),
    };
  }
  if (jsonFile) {
    map.volumetry_json = {
      description: "Volumetry report (JSON)",
      file: jsonFile,
      handoffFile: null,
    };
  }
  return map;
}

function show() {
  const revision = ++viewRevision;
  renderOutputs();
  viewQueue = viewQueue.then(async () => {
    if (revision !== viewRevision) return;
    if (!source?.file) return;
    const nv = await ensureViewer();
    const layers = [{ url: source.file, name: source.file.name }];
    const overlayEntry = overlayVisible ? outputs[activeOverlayStage] : null;
    if (overlayEntry?.file) {
      layers.push({
        url: overlayEntry.file,
        name: overlayEntry.file.name,
        opacity: overlayOpacity,
        isColorbarVisible: false,
      });
    }
    const crosshair = shownSource === source.file ? nv.getCrosshairPos() : null;
    await nv.loadVolumes(layers);
    if (overlayEntry?.file && lastResult) {
      await applyLabelColormap(nv, 1, colormapForStage(activeOverlayStage));
    }
    if (crosshair) nv.setCrosshairPos(crosshair);
    shownSource = source.file;
    $("viewerNotice").hidden = true;
  }).catch((error) => {
    if (revision !== viewRevision) return;
    $("viewerNotice").textContent = `Could not display the image: ${error.message || error}`;
    $("viewerNotice").hidden = false;
  });
  return viewQueue;
}

async function editResult(stage, entry) {
  if (job || editing || !source || !lastResult) return;
  const session = {};
  editing = session;
  results.setEditingEnabled(false);
  activeOverlayStage = stage;
  overlayVisible = true;
  setViewMode(activeView === "volumes" ? "multiplanar" : activeView);
  try {
    await show();
    if (editing !== session) return;
    const cmap = colormapForStage(stage);
    if (!await editor.start({ stage, file: entry.file, label: entry.description, overlayIndex: 1, labelNames: cmap.labels })) {
      closeEdit();
    }
  } catch (error) {
    if (editing !== session) return;
    status(error.message, true);
    closeEdit();
  }
}

const SPATIAL_UNIT_MM = { 0: 1, 1: 1000, 2: 1, 3: 0.001 };

async function readNiftiGeometry(file) {
  const raw = await file.arrayBuffer();
  const headerBytes = await decodeNiftiBuffer(raw, { maxBytes: 352 });
  const header = parseNiftiHeader(headerBytes);
  const ndim = header.dims[0];
  if (!Number.isInteger(ndim) || ndim < 3) {
    throw new Error("Input must be a 3D NIfTI volume.");
  }
  const dims = header.dims.slice(1, 4);
  if (dims.some((d) => !Number.isInteger(d) || d < 2) || dims[0] * dims[1] * dims[2] > MAX_INPUT_VOXELS) {
    throw new Error("Unsupported image dimensions.");
  }
  const scale = SPATIAL_UNIT_MM[header.xyztUnits & 7] ?? 1;
  const affine = header.affine.map((row, r) => Array.from(row, (v) => (r < 3 ? v * scale : v)));
  if (affine.flat().some((v) => !Number.isFinite(v))) throw new Error("Invalid NIfTI affine.");
  const [[a, b, c], [d, e, f], [g, h, i]] = affine;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) throw new Error("The image affine is singular.");
  return { dims, affine };
}

function describeVolume(file, volume) {
  const spacing = [0, 1, 2].map((a) => Math.hypot(volume.affine[0][a], volume.affine[1][a], volume.affine[2][a]).toFixed(2));
  return `${file.name} · ${volume.dims.join(" × ")} · ${spacing.join(" × ")} mm`;
}

async function selectSeries(index) {
  const picked = seriesList[index];
  if (!picked || job) return;
  const previousIndex = seriesList.findIndex((entry) => entry.file === source?.file);
  const current = begin("loading", `Reading ${picked.label}…`);
  const activeSignal = current.controller.signal;
  try {
    const vol = await readNiftiGeometry(picked.file);
    activeSignal.throwIfAborted();
    if (job !== current) return;

    source = { file: picked.file, dims: vol.dims, affine: vol.affine };
    $("seriesSelect").value = String(index);
    $("fileInfo").textContent = describeVolume(picked.file, vol);
    $("fileInfo").hidden = false;
    $("emptyState").hidden = true;
    $("dropZone").classList.add("has-files");
    clearResults();
    end(current, `Ready · ${picked.file.name}`);
    await show();
  } catch (error) {
    if (job === current && previousIndex >= 0) $("seriesSelect").value = String(previousIndex);
    const cancelled = error?.name === "AbortError" || activeSignal.aborted;
    end(current, cancelled ? "Cancelled" : (error.message || "Could not load series"), { success: false, error: !cancelled });
  }
}

async function loadInputFiles(fileList, { signal, assertCurrent = () => {}, onCommit, onJob } = {}) {
  const files = Array.from(fileList || []);
  if (!files.length) return false;
  const current = begin("loading", "Reading fetal MRI scan…");
  onJob?.(current);
  const abort = () => current.controller.abort(signal?.reason ?? new DOMException("Cancelled", "AbortError"));
  signal?.addEventListener("abort", abort, { once: true });
  const activeSignal = current.controller.signal;
  try {
    activeSignal.throwIfAborted();
    const images = await readImageFiles(files, { signal: activeSignal });
    assertCurrent();
    activeSignal.throwIfAborted();
    if (job !== current) return false;

    if (!images?.length) throw new Error("No readable 3D NIfTI or DICOM volume found.");
    const list = images.map((file) => ({ file, label: file.name }));
    const firstVol = await readNiftiGeometry(list[0].file);
    assertCurrent();
    activeSignal.throwIfAborted();
    if (job !== current) return false;

    seriesList = list;
    $("seriesField").hidden = list.length <= 1;
    $("seriesSelect").replaceChildren(
      ...list.map((entry, idx) => createElement("option", { value: String(idx), text: entry.label })),
    );
    source = { file: list[0].file, dims: firstVol.dims, affine: firstVol.affine };
    $("fileInfo").textContent = describeVolume(list[0].file, firstVol);
    $("fileInfo").hidden = false;
    $("emptyState").hidden = true;
    $("dropZone").classList.add("has-files");
    onCommit?.();
    clearResults();
    end(current, `Ready · ${list[0].file.name}`);
    await show();
    return true;
  } catch (error) {
    const cancelled = error?.name === "AbortError" || activeSignal.aborted;
    end(current, cancelled ? "Cancelled" : (error.message || "Could not load scan"), { success: false, error: !cancelled });
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function runSegmentation(overrideParams = null, reportProgress = null, { onJob } = {}) {
  if (!source) return Promise.reject(new Error("Load a 3D fetal MRI scan first."));
  if (job) return Promise.reject(new Error("A job is already running."));
  const runSource = source;

  let params;
  try {
    clearFieldError($("gaInput"));
    params = overrideParams ? { ...readParamsFromUi(), ...overrideParams } : readParamsFromUi();
    if (params.gaWeeks !== null && params.gaWeeks !== undefined) {
      params.gaWeeks = parseGaWeeks(params.gaWeeks);
    }
    resolveSegmentationPlan({
      protocol: params.protocol,
      mode: params.mode,
      skipBet: params.skipBet,
    });
  } catch (error) {
    if (/gestational age/i.test(error.message)) {
      showFieldError($("gaInput"), error.message);
    }
    status(error.message, true);
    return Promise.reject(error);
  }

  const cancelledEdit = closeEdit();
  const current = begin("running", "Starting SVRTK Fetal Segmentation…");
  onJob?.(current);

  return new Promise((resolve, reject) => {
    current.completion = { resolve, reject };
    Promise.resolve(cancelledEdit).then(() => {
      if (job !== current) return;
      const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      current.worker = worker;

      worker.onmessage = async ({ data }) => {
        if (job !== current) return;
        if (data.type === "progress") {
          progress.setProgress(data.value, data.message);
          reportProgress?.({ value: data.value, message: data.message });
          return;
        }
        if (data.type === "log") {
          log.log(data.message, "info");
          return;
        }
        if (data.type === "error") {
          end(current, data.message || "Segmentation failed", { success: false, error: true });
          return;
        }
        if (data.type === "result") {
          try {
            progress.setProgress(0.98, "Writing NIfTI and volumetry reports…");
            const names = buildOutputFilenames(runSource.file.name, data.protocol);
            const segBytes = writeLabelNiftiGz(data.labels, data.dims, data.affine, {
              description: data.protocol === "bet"
                ? "SVRTK fetal brain extraction (BET)"
                : `SVRTK BOUNTI 19-label (${data.protocol})`,
            });
            const segFile = new File([segBytes], names.segmentation, { type: "application/gzip" });

            let betFile = null;
            if (data.betMask && data.protocol !== "bet") {
              const betBytes = writeLabelNiftiGz(data.betMask, data.dims, data.affine, {
                description: "SVRTK fetal brain extraction (BET)",
              });
              betFile = new File([betBytes], names.betMask, { type: "application/gzip" });
            }

            let csvFile = null;
            let csvRawFile = null;
            let jsonFile = null;
            if (data.volumetry) {
              csvFile = new File([buildVolumetryCsv(data.volumetry, { neutralizeFormula: true })], names.csv, { type: "text/csv" });
              csvRawFile = new File([buildVolumetryCsv(data.volumetry, { neutralizeFormula: false })], names.csv, { type: "text/csv" });
              jsonFile = new File(
                [buildVolumetryJson(data.volumetry, { inputFile: runSource.file.name, provenance: data.provenance })],
                names.json,
                { type: "application/json" },
              );
            }

            if (job !== current) return;
            lastResult = {
              protocol: data.protocol,
              sourceFile: runSource.file,
              imageData: data.imageData,
              volumetry: data.volumetry,
              betVoxels: data.betVoxels,
              betVolumeMl: data.betVolumeMl,
              segFile,
              betFile,
              csvFile,
              jsonFile,
              provenance: data.provenance,
            };
            activeOverlayStage = "segmentation";
            overlayVisible = true;
            outputs = buildResultMap({
              sourceFile: runSource.file,
              protocol: data.protocol,
              segFile,
              betFile,
              csvFile,
              csvRawFile,
              jsonFile,
            });
            populateReportGroups(data.volumetry?.structures ?? []);

            const artifacts = [{ role: "segmentation", file: segFile }];
            if (betFile) artifacts.push({ role: "brain_mask", file: betFile });
            if (csvFile) artifacts.push({ role: "volumetry_csv", file: csvFile });
            if (jsonFile) artifacts.push({ role: "volumetry_json", file: jsonFile });

            const summary = data.volumetry
              ? `Segmentation complete · ${data.volumetry.detectedCount}/19 structures · ICV ${data.volumetry.totalIcvMl.toFixed(1)} mL (${data.provenance.seconds} s)`
              : `Brain extraction complete · ${data.betVolumeMl.toFixed(1)} mL (${data.provenance.seconds} s)`;

            end(current, summary, {
              success: true,
              value: {
                artifacts,
                measurements: data.volumetry ?? { betVoxels: data.betVoxels, betVolumeMl: data.betVolumeMl },
                provenance: data.provenance,
              },
            });
            await show();
          } catch (error) {
            end(current, error.message || "Failed to write outputs", { success: false, error: true });
          }
        }
      };

      worker.onerror = (event) => {
        if (job !== current) return;
        end(current, event.message || "Worker error", { success: false, error: true });
      };

      worker.postMessage({
        file: runSource.file,
        protocol: params.protocol,
        mode: params.mode,
        skipBet: params.skipBet,
        gaWeeks: params.gaWeeks,
        backend: params.backend,
      });
    }, (error) => {
      if (job !== current) return;
      end(current, error?.message || "Failed to start segmentation", { success: false, error: true });
    });
  });
}

// Wire controls.
const exampleControl = createExampleSelector({
  examples,
  scope: $("controls"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const fetched = await fetchFiles();
    assertCurrent();
    await loadInputFiles(fetched, {
      signal,
      assertCurrent,
      onCommit: () => {
        if (example.automation?.parameters) applyParameters(example.automation.parameters, { fromExample: true });
      },
    });
  },
});
$("exampleControl").append(exampleControl);

$("imageInput").addEventListener("change", (event) => {
  void loadInputFiles(event.target.files, {
    onCommit: () => {
      if (gaFromExample) {
        $("gaInput").value = "";
        gaFromExample = false;
      }
    },
  }).catch(() => {});
});
$("seriesSelect").addEventListener("change", (event) => {
  void selectSeries(Number(event.target.value));
});
$("protocolSelect").addEventListener("change", () => syncProtocolControls());
$("modeSelect").addEventListener("change", () => syncProtocolControls());
$("skipBet").addEventListener("change", () => syncProtocolControls());
$("gaInput").addEventListener("input", () => {
  gaFromExample = false;
  clearFieldError($("gaInput"));
});
$("runButton").addEventListener("click", () => {
  void runSegmentation().catch(() => {});
});
$("cancelButton").addEventListener("click", () => cancelJob());

toolbar.control("overlayOpacity").addEventListener("input", (event) => {
  overlayOpacity = Number(event.target.value);
  toolbar.control("overlayOpacityValue").textContent = `${Math.round(overlayOpacity * 100)}%`;
  if (viewer?.volumes.length > 1) {
    void viewer.setVolume(1, { opacity: overlayVisible ? overlayOpacity : 0 });
  }
});

$("reportGroupFilter").addEventListener("change", () => renderReportTable());
$("reportSearch").addEventListener("input", () => renderReportTable());
$("downloadCsvBtn").addEventListener("click", () => {
  if (lastResult?.csvFile) downloadFile(lastResult.csvFile);
});
$("downloadJsonBtn").addEventListener("click", () => {
  if (lastResult?.jsonFile) downloadFile(lastResult.jsonFile);
});

syncProtocolControls();
refreshControls();
renderReportTable();

function cancelSpecificJob(target) {
  if (!target || job !== target) return;
  target.controller.abort(new DOMException("Cancelled by user", "AbortError"));
  end(target, "Cancelled", { success: false });
}

function cancelJob() {
  exampleControl.cancel();
  cancelSpecificJob(job);
}

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    segment: async ({ inputs, parameters, signal, progress: reportProgress }) => {
      const protocol = parameters?.protocol ?? "bounti";
      const mode = parameters?.mode ?? "standard";
      const skipBet = Boolean(parameters?.skipBet ?? false);
      const gaWeeks = parameters?.gaWeeks !== undefined ? parseGaWeeks(parameters.gaWeeks) : null;
      const backend = parameters?.backend ?? "auto";
      resolveSegmentationPlan({ protocol, mode, skipBet });
      if (!["auto", "wasm"].includes(backend)) {
        throw new Error(`Unsupported backend: ${backend}`);
      }
      if (job) throw new Error("Another operation is already running.");
      signal.throwIfAborted();
      exampleControl.cancel();

      let ownedJob = null;
      const cancelOwned = () => cancelSpecificJob(ownedJob);
      await runAbortable(
        signal,
        () => loadInputFiles(inputs.image, { signal, onJob: (j) => { ownedJob = j; } }),
        cancelOwned,
      );
      signal.throwIfAborted();
      const resolvedParams = { protocol, mode, skipBet, gaWeeks, backend };
      applyParameters(resolvedParams, { fromExample: true });
      return runAbortable(
        signal,
        () => runSegmentation(resolvedParams, reportProgress, { onJob: (j) => { ownedJob = j; } }),
        cancelOwned,
      );
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  cancelJob();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
