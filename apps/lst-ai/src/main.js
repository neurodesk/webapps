import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  applyLabelColormap,
  createResultList,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createFileField,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  detectScanContrast,
  LabelLegend,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createMaskEditor } from "@neurodesk/webapp-components/elements/mask-editor";
import { createElement } from "@neurodesk/webapp-components/core";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io/nifti";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { handoffId, takeHandoff } from "@neurodesk/webapp-components/handoff";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { outputNames } from "@neurodesk/lst-ai/results";
import {
  APP,
  legendOfRegions,
  mcdonaldColormap,
  overlayLayerOptions,
  parseLesionMin,
  parseThreshold,
  readinessHint,
} from "./config.js";
import {
  buildOutputEntries,
  lesionStatistics,
  lesionSummary,
  recomputeFromEditedMask,
} from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const OVERLAY_OPACITY = 0.7;

mountImagingWorkspace({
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
let shownBaseKey = null;
let overlayVisible = true;
let lesions = [];
let lesionIndex = -1;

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

const previousLesion = createElement("button", { type: "button", className: "nd-tool-btn", text: "‹", "aria-label": "Previous lesion", onClick: () => jumpToLesion(-1) });
const nextLesion = createElement("button", { type: "button", className: "nd-tool-btn", text: "›", "aria-label": "Next lesion", onClick: () => jumpToLesion(1) });
const lesionLabel = createElement("span", { className: "nd-viewer-label", "aria-live": "polite" });
const lesionNavigator = createElement("div", { className: "nd-tool-group", role: "group", "aria-label": "Lesions", hidden: true }, [previousLesion, lesionLabel, nextLesion]);
const overlayToggle = createElement("button", {
  type: "button",
  className: "nd-tool-btn",
  text: "Overlay",
  title: "Show or hide the lesion overlay to check the FLAIR beneath",
  "aria-pressed": "true",
  hidden: true,
  onClick: () => setOverlayVisible(!overlayVisible),
});

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: "multiplanar", label: "3-Plane", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
  ].map((view) => ({
    ...view,
    onClick: () => {
      if (!viewer) return;
      layouts[view.id]();
      viewer.drawScene();
      toolbar.setActive(view.id);
    },
  })),
  actions: [lesionNavigator, overlayToggle],
});
$("viewer").prepend(toolbar);

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [{ id: "analysis", label: "Analysis" }, { id: "technical", label: "Technical" }],
});
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

const t1Field = createFileField({
  id: "t1Input",
  rootId: "t1Drop",
  text: "Drop a T1 image or DICOM series",
  label: "Choose a T1-weighted image or DICOM series",
});
t1Field.input.dataset.contrast = "t1";
$("t1Field").querySelector("label").after(t1Field);

const legend = new LabelLegend({ element: $("regionLegend") });

const inputs = { flair: null, t1: null };
let outputs = {};
let job = null;
let loads = Promise.resolve();

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (editing) return;
    void show(stage);
  },
  onDownload: (_stage, item) => downloadFile(item.file),
  onEdit: (stage, item) => void editResult(stage, item),
});

function logMessage(message, { level = "info", channel = "technical" } = {}) {
  log.log(message, level, channel);
}

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  logMessage(message, { level: error ? "error" : "info", channel: error ? "analysis" : "technical" });
}

function refreshControls() {
  const busy = job !== null;
  exampleControl.setDisabled(busy);
  $("imageInput").disabled = busy;
  $("t1Input").disabled = busy;
  $("modelMode").disabled = busy;
  $("annotateMode").disabled = busy;
  $("skullStripped").disabled = busy;
  $("thresholdInput").disabled = busy;
  $("lesionMinInput").disabled = busy;
  $("backend").disabled = busy;
  const flairDetected = inputs.flair ? detectScanContrast(inputs.flair.file.name) : null;
  const t1Detected = inputs.t1 ? detectScanContrast(inputs.t1.file.name) : null;
  const mismatch =
    flairDetected === "t1" && t1Detected === "flair"
      ? "Check inputs: FLAIR and T1 filenames look swapped."
      : flairDetected === "t1"
        ? "Check inputs: FLAIR slot holds a T1 filename."
        : t1Detected === "flair"
          ? "Check inputs: T1 slot holds a FLAIR filename."
          : null;
  $("modeHint").textContent = mismatch ?? readinessHint(inputs);
  $("runButton").disabled = busy || !inputs.flair || !inputs.t1;
}

function begin(phase, message) {
  const controller = new AbortController();
  job = { phase, controller, worker: null };
  progress.begin(message);
  status(message);
  refreshControls();
  return job;
}

function end(current, message, { success = true, error = false, result } = {}) {
  if (job !== current) return false;
  current.worker?.terminate();
  job = null;
  progress.end(message, { success });
  status(message, error);
  refreshControls();
  if (current.completion) {
    if (success) current.completion.resolve(result);
    else current.completion.reject(current.controller.signal.aborted
      ? current.controller.signal.reason : new Error(message));
  }
  return true;
}

function closeEdit() {
  editing = null;
  const cancelled = editor?.cancel();
  results.setEditingEnabled(!editor || editor.session.state === "idle");
  overlayToggle.disabled = false;
  return cancelled;
}

function setLesions(next = [], regions = null) {
  lesions = next;
  lesionIndex = -1;
  const legendEl = $("regionLegend");
  if (regions?.length) {
    const { labels, metrics } = legendOfRegions(regions);
    legend.render(labels, metrics);
    legendEl.hidden = false;
  } else {
    legendEl.hidden = true;
  }
  const stats = $("lesionStats");
  stats.hidden = !outputs.mask;
  stats.tBodies[0].replaceChildren(...lesionStatistics(lesions, regions).map(([label, value]) => createElement("tr", {}, [
    createElement("th", { scope: "row", text: label }),
    createElement("td", { className: "nd-numeric", text: value }),
  ])));
  lesionNavigator.hidden = !lesions.length;
  renderLesionNavigator();
}

function renderLesionNavigator() {
  const lesion = lesions[lesionIndex];
  lesionLabel.textContent = lesion
    ? `Lesion ${lesionIndex + 1} of ${lesions.length} · ${lesion.ml.toFixed(2)} mL · ${lesion.region}`
    : `${lesions.length} ${lesions.length === 1 ? "lesion" : "lesions"}`;
}

function inViewer(change) {
  viewQueue = viewQueue.then(change).catch((error) => logMessage(error.message, { level: "error" }));
  return viewQueue;
}

function jumpToLesion(step) {
  if (!lesions.length) return;
  lesionIndex = lesionIndex < 0
    ? (step > 0 ? 0 : lesions.length - 1)
    : (lesionIndex + step + lesions.length) % lesions.length;
  renderLesionNavigator();
  const { world } = lesions[lesionIndex];
  inViewer(async () => {
    const nv = await ensureViewer();
    nv.setCrosshairPos(world);
    nv.drawScene();
  });
}

function setOverlayVisible(visible) {
  overlayVisible = visible;
  overlayToggle.setAttribute("aria-pressed", String(visible));
  inViewer(async () => {
    if (viewer?.volumes.length > 1) await viewer.setVolume(1, { opacity: overlayVisible ? OVERLAY_OPACITY : 0 });
  });
}

async function editResult(stage, item) {
  if (job || editing || !inputs.flair) return;
  const session = {};
  editing = session;
  results.setEditingEnabled(false);
  setOverlayVisible(true);
  overlayToggle.disabled = true;
  try {
    await show(stage);
    if (editing !== session) return;
    if (!await editor.start({ stage, file: item.file, label: "Lesion mask", overlayIndex: 1 })) closeEdit();
  } catch (error) {
    if (editing !== session) return;
    status(error.message, true);
    closeEdit();
  }
}

function renderOutputs() {
  results.render(outputs);
  const primary = outputs.annotated ?? outputs.mask;
  setLesions(primary?.lesions ?? [], primary?.regions ?? null);
  $("outputSection").open = Boolean(outputs.mask);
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
      onApply: async (stage, file) => {
        const session = editing;
        if (session === null || !inputs.flair) return;
        const names = outputNames(inputs.flair.file.name, { annotated: Boolean(outputs.annotated) });
        const updated = await recomputeFromEditedMask(file, outputs.annotated?.file ?? null, names);
        if (editing !== session) return;
        outputs.mask = {
          ...outputs.mask,
          description: `Lesion mask · ${lesionSummary(updated.summary)}`,
          file,
          lesions: updated.lesions,
          regions: updated.summary.regions,
          edited: true,
        };
        outputs.stats = { ...outputs.stats, file: updated.statsFile, edited: true };
        outputs.table = { ...outputs.table, file: updated.tableFile, edited: true };
        if (updated.annotatedStatsFile && outputs.annotatedStats) {
          outputs.annotatedStats = { ...outputs.annotatedStats, file: updated.annotatedStatsFile, edited: true };
        }
        renderOutputs();
        closeEdit();
        status(`${outputs.mask.description} · edited`);
        await show(stage);
        logMessage(`Updated mask: ${lesionSummary(updated.summary)}`, { channel: "analysis" });
      },
      onCancel: () => {
        if (!editing) return;
        closeEdit();
        status("Edit discarded");
      },
    });
    editor.addEventListener("nd-mask-edit-end", () => results.setEditingEnabled(true));
    editor.addEventListener("nd-mask-edit-start", ({ detail }) => status(detail.message));
    toolbar.after(editor);
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string || "";
    });
    return viewer;
  })();
  return viewerReady;
}

function overlayLayer(stage, file) {
  return overlayLayerOptions(stage, file, overlayVisible ? OVERLAY_OPACITY : 0);
}

async function show(stage) {
  const revision = ++viewRevision;
  const target = outputs[stage];
  if (!target?.file) return;
  const isBase = stage === "flair" || stage === "t1";
  const baseKey = isBase ? stage : "flair";
  const baseEntry = outputs[baseKey];
  if (!baseEntry?.file) return;
  return inViewer(async () => {
    if (revision !== viewRevision) return;
    const nv = await ensureViewer();
    if (revision !== viewRevision) return;
    const layers = [{ url: baseEntry.file, name: baseEntry.file.name }];
    if (!isBase) layers.push(overlayLayer(stage, target.file));
    const crosshair = shownBaseKey === baseKey && nv.volumes.length > 0 && nv.getCrosshairPos();
    await nv.loadVolumes(layers);
    if (stage === "annotated" && layers.length > 1) await applyLabelColormap(nv, 1, mcdonaldColormap());
    if (crosshair) nv.setCrosshairPos(crosshair);
    shownBaseKey = baseKey;
    if (revision !== viewRevision) return;
    overlayToggle.hidden = layers.length < 2;
    $("gl1").hidden = false;
    toolbar.contrast?.setAvailable(true);
    $("emptyState").hidden = true;
    $("viewerNotice").hidden = true;
    for (const [index, key] of Object.keys(outputs).entries()) {
      $("resultList").children[index]?.querySelector(".nd-view-btn")?.classList.toggle("active", key === stage);
    }
  });
}

async function summarizeNifti(file) {
  const desc = await describeNiftiFile(file);
  if (desc.dimensionality !== 3 || desc.frames !== 1) throw new Error(`${file.name} must be a single 3D volume.`);
  const dims = desc.dims.join(" × ");
  const zooms = desc.spacingMm.map((z) => z.toFixed(1)).join(" × ");
  return `${file.name} (${dims}, ${zooms} mm)`;
}

function setSlot(slot, file, summary) {
  closeEdit();
  inputs[slot] = { file, summary };
  const infoEl = slot === "flair" ? $("fileInfo") : $("t1Info");
  infoEl.textContent = summary;
  infoEl.hidden = false;
  outputs = {};
  if (inputs.flair) outputs.flair = { description: "FLAIR", isInput: true, file: inputs.flair.file };
  if (inputs.t1) outputs.t1 = { description: "T1-weighted", isInput: true, file: inputs.t1.file };
  shownBaseKey = null;
  renderOutputs();
  refreshControls();
  void show(slot);
}

async function loadIntoSlot(slot, fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const current = begin("loading", `Reading ${slot === "flair" ? "FLAIR" : "T1-weighted"} files…`);
  try {
    const images = await readImageFiles(files, {
      signal: current.controller.signal,
    });
    if (job !== current) return;
    if (!images.length) throw new Error("No readable NIfTI or DICOM volume found.");
    const picked = images[0];
    const summary = await summarizeNifti(picked);
    if (job !== current) return;
    setSlot(slot, picked, summary);
    end(current, `Loaded ${picked.name}`);
  } catch (error) {
    if (job === current) {
      const aborted = current.controller.signal.aborted;
      end(current, aborted ? "Cancelled" : (error?.message || String(error)), { success: false, error: !aborted });
    }
  }
}

function queueLoad(slot, files) {
  const next = loads.then(() => loadIntoSlot(slot, files));
  loads = next.catch(() => {});
  return next;
}

function importFiles(slot, filesPromise) {
  exampleControl.cancel();
  return Promise.resolve(filesPromise)
    .then((files) => queueLoad(slot, files))
    .catch((error) => status(error.message, true));
}

const exampleControl = createExampleSelector({
  examples,
  scope: $("inputSection"),
  onStatus: (message, error) => status(message, Boolean(error)),
  onLoad: async (example, { signal, fetchFiles, assertCurrent }) => {
    closeEdit();
    const current = begin("loading", `Loading ${example.label}…`);
    signal.addEventListener("abort", () => current.controller.abort(), { once: true });
    try {
      const files = await fetchFiles();
      assertCurrent();
      const flairFile = files.find((_, idx) => example.files[idx].role === "flair");
      const t1File = files.find((_, idx) => example.files[idx].role === "t1");
      if (!flairFile || !t1File) throw new Error("Example is missing paired FLAIR and T1 files.");
      const [flairSummary, t1Summary] = await Promise.all([
        summarizeNifti(flairFile),
        summarizeNifti(t1File),
      ]);
      assertCurrent();
      setSlot("t1", t1File, t1Summary);
      setSlot("flair", flairFile, flairSummary);
      end(current, `Loaded ${example.label}`);
    } catch (error) {
      if (job === current) {
        const aborted = signal.aborted || current.controller.signal.aborted;
        end(current, aborted ? "Cancelled" : (error?.message || String(error)), { success: false, error: !aborted });
      }
      throw error;
    }
  },
});
$("exampleControl").append(exampleControl);

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  if (files.length) void importFiles("flair", files);
});
bindFileDrop($("dropZone"), (files) => {
  void importFiles("flair", files);
});
t1Field.onFiles((files) => {
  void importFiles("t1", files);
});

function runSegmentation(overrideParams = {}) {
  if (!inputs.flair || !inputs.t1 || job) return Promise.reject(new Error("Load both a FLAIR and a T1 image first."));
  closeEdit();
  const mode = overrideParams.mode ?? $("modelMode").value;
  const annotate = overrideParams.annotate ?? $("annotateMode").value;
  const skullStripped = overrideParams.skullStripped ?? $("skullStripped").checked;
  const threshold = parseThreshold(overrideParams.threshold ?? $("thresholdInput").value);
  const lesionThresholdMm3 = parseLesionMin(overrideParams.lesionThresholdMm3 ?? $("lesionMinInput").value);
  const backend = overrideParams.backend ?? $("backend").value;

  const current = begin("running", "Starting LST-AI…");
  let resolveRun, rejectRun;
  const promise = new Promise((resolve, reject) => { resolveRun = resolve; rejectRun = reject; });
  current.completion = { resolve: resolveRun, reject: rejectRun };

  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  current.worker = worker;
  worker.onmessage = ({ data }) => {
    if (job !== current) return;
    if (data.type === "progress") {
      progress.setProgress(data.value, data.message);
      $("statusText").textContent = data.message;
    } else if (data.type === "log") {
      logMessage(data.message, { channel: data.channel || "technical" });
    } else if (data.type === "result") {
      outputs = buildOutputEntries(inputs.flair.file, inputs.t1.file, data);
      renderOutputs();
      const viewStage = outputs.annotated ? "annotated" : "mask";
      void show(viewStage);
      const summary = lesionSummary(data.summary);
      const count6Note = data.summary.count6 !== undefined ? ` (26-connected; ${data.summary.count6} 6-connected)` : "";
      logMessage(`LST-AI (${mode}, ${data.provenance.backend}): ${summary}${count6Note} in ${data.provenance.seconds} s`, { channel: "analysis" });
      if (data.summary.regions) {
        for (const r of data.summary.regions) {
          const regionCount = r.numLesions26 ?? r.numLesions;
          logMessage(`  ${r.region}: ${regionCount} lesions (26-connected; ${r.numLesions} 6-connected, ${r.volumeMl.toFixed(2)} mL)`, { channel: "analysis" });
        }
      }
      end(current, `Done · ${summary}`, {
        success: true,
        result: {
          artifacts: [
            { role: "mask", file: outputs.mask.file },
            ...(outputs.annotated ? [{ role: "annotated", file: outputs.annotated.file }] : []),
            { role: "probability", file: outputs.probability.file },
            { role: "stats", file: outputs.stats.file },
            { role: "table", file: outputs.table.file },
          ],
          measurements: data.summary,
          provenance: data.provenance,
        },
      });
    } else if (data.type === "error") {
      end(current, data.message || "Segmentation failed.", { success: false, error: true });
    }
  };
  worker.onerror = (event) => {
    if (job === current) end(current, event.message || "Worker error.", { success: false, error: true });
  };

  worker.postMessage({
    flairFile: inputs.flair.file,
    t1File: inputs.t1.file,
    mode,
    annotate,
    skullStripped,
    threshold,
    lesionThresholdMm3,
    backend,
    baseUrl: new URL("./", window.location.href).href,
  });
  return promise;
}

$("runButton").addEventListener("click", () => {
  void runSegmentation().catch(() => {});
});

$("cancelButton").addEventListener("click", () => {
  if (!job) return;
  job.controller.abort(new Error("Cancelled"));
  end(job, "Cancelled", { success: false, error: false });
});

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    segment: async ({ inputs: autoInputs, parameters = {}, signal }) => runAbortable(signal, async () => {
      if (autoInputs?.flair?.[0]) await queueLoad("flair", autoInputs.flair);
      if (autoInputs?.t1?.[0]) await queueLoad("t1", autoInputs.t1);
      if (parameters.mode) $("modelMode").value = parameters.mode;
      if (parameters.annotate) $("annotateMode").value = parameters.annotate;
      if (typeof parameters.skullStripped === "boolean") $("skullStripped").checked = parameters.skullStripped;
      if (parameters.threshold !== undefined) $("thresholdInput").value = String(parameters.threshold);
      if (parameters.lesionThresholdMm3 !== undefined) $("lesionMinInput").value = String(parameters.lesionThresholdMm3);
      if (parameters.backend) $("backend").value = parameters.backend;
      return runSegmentation(parameters);
    }),
  },
});

// Check for an incoming DICOM View handoff (loads into primary FLAIR slot without auto-running).
if (handoffId()) {
  void takeHandoff().then(async (handoff) => {
    if (!handoff?.file) return;
    const summary = await summarizeNifti(handoff.file);
    setSlot("flair", handoff.file, summary);
    status(`Loaded ${handoff.file.name} from DICOM View`);
  }).catch((error) => status(error.message, true));
}

refreshControls();
