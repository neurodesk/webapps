import { sendHandoff } from "@neurodesk/webapp-components/handoff";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  applyLabelColormap,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createFileField,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  LabelLegend,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createMaskEditor } from "@neurodesk/webapp-components/elements/mask-editor";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { createNiivueAdapter, registerAppAutomation, registerViewer } from "@neurodesk/webapp-components/automation";
import { readDiffusionSeries, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  boneNames,
  buildEditableLabelColormap,
  buildRoiDisplayColormap,
  formatMetricsTable,
  parseNiftiBuffer,
  resampleVolumeToGrid,
  writeNiftiBuffer,
} from "@neurodesk/limbstack";
import {
  APP,
  defaultAcqMatrixForBodyPart,
  resolveAcqMatrixOption,
  selectInitialResultArtifact,
} from "./config.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

// 1. Shell
const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: APP.subtitle,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// 2. NiiVue viewer & shared toolbar
const SLICE_TYPES = {
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  render: SLICE_TYPE.RENDER,
};

let nv = null;
let viewerReady = Promise.resolve();
let activeView = "coronal";

try {
  nv = new NiiVue({
    isDragDropEnabled: false,
    backgroundColor: [0, 0, 0, 1],
  });
  viewerReady = nv.attachTo("gl1").then(() => {
    nv.sliceType = SLICE_TYPE.CORONAL;
    nv.isLegendVisible = false;
    toolbar.contrast?.attach?.(nv);
    nv.createExtensionContext().on("locationChange", (event) => {
      if ($("location")) $("location").textContent = event.detail?.string || "";
    });
  }).catch((err) => {
    log?.log?.(`Viewer initialization failed: ${err?.message || err}`, "warning", "technical");
    nv = null;
  });
} catch {
  nv = null;
}

/** Removes the tracts, and the cut and shading of their 3D view, which loading other volumes would keep. */
async function clearTracts() {
  while (nv.meshes.length > 0) {
    await nv.removeMesh(nv.meshes.length - 1);
  }
  nv.setClipPlanes?.([]);
  nv.volumeIllumination = 0;
}

const toolbar = createViewerToolbar({
  views: [
    { id: "coronal", label: "Coronal", active: true },
    { id: "axial", label: "Axial" },
    { id: "sagittal", label: "Sagittal" },
    { id: "multiplanar", label: "Multi" },
    { id: "render", label: "3D" },
    { id: "report", label: "Report" },
  ],
  contrast: true,
  overlay: true,
  colormap: true,
  download: false,
  screenshot: true,
});
$("viewer").prepend(toolbar);

function setViewerMode(mode) {
  activeView = mode;
  toolbar.setActive(mode);
  const isReport = mode === "report";
  $("reportView").hidden = !isReport;
  $("gl1").hidden = isReport;
  if (!isReport && nv && SLICE_TYPES[mode] !== undefined) {
    nv.sliceType = SLICE_TYPES[mode];
  }
}

toolbar.addEventListener("nd-view-change", ({ detail }) => setViewerMode(detail.value));
toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  if (nv && nv.volumes.length > 1) {
    void nv.setVolume(1, { opacity: detail.value });
  }
});
toolbar.addEventListener("nd-colormap-change", ({ detail }) => {
  if (nv && nv.volumes.length > 1) {
    void nv.setVolume(1, { colormap: detail.value });
  }
});
toolbar.addEventListener("nd-screenshot", () => {
  if (nv) void nv.saveBitmap("limbstack-view.png");
});

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(log);

const legend = new LabelLegend({ element: "legendBar" });
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// 3. Secondary file slots (muscle masks & Slicer transforms)
const segField = createFileField({
  id: "segInput",
  label: "Muscle segmentation or ROI masks",
  text: "Choose muscle label map or binary masks",
  kind: "mask",
  multiple: true,
});
$("segFieldSlot").append(segField);

const transformField = createFileField({
  id: "transformInput",
  label: "3D Slicer stack transforms",
  text: "Choose ITK .mat or .tfm transform(s)",
  kind: "metadata",
  accept: ".mat,.tfm,.zip", // or a page drop sends the study's tables here
  multiple: true,
});
$("transformFieldSlot").append(transformField);

// 4. State
let loadedFiles = []; // { name, buffer, roleHint }
let extraSegFiles = [];
let extraTransformFiles = [];
let studySummary = null;
let lastResult = null;
let trackTransfer;
$("openTractStudio").onclick = async () => {
  if (busy || editing || trackTransfer || !lastResult) return;
  const controller = new AbortController();
  trackTransfer = controller;
  updateRunEnabled();
  try {
    const files = ["tracts", "fa"].map(id => lastResult.artifacts.find(item => item.id === id))
      .filter(Boolean).map(item => new File([item.bytes], item.filename));
    await sendHandoff({
      source: { app: "limbstack", title: "LimbStack MRI" },
      target: "tractstudio",
      files,
      signal: controller.signal,
    });
  } catch (error) {
    if (!controller.signal.aborted) setStatus(error.message, true);
  } finally {
    trackTransfer = null;
    updateRunEnabled();
  }
};
let exampleLabelScheme = "auto";
let activeWorker = null; // dedicated to processing + retrack state
let auxWorkers = new Set(); // short-lived workers for ZIP extraction & classification
let busy = false;
let editing = false; // an open mask edit holds the viewer and the results it was opened on
let maskEditor = null;
let editedBodyMaskBytes = null; // Uint8Array | null (manual MaskEditor body mask override)
let editedLabels = null; // the last applied label edit: { bytes, labelSpaceId, engine, source, offeredLabels }
let resultLabelSource = null; // what the labels of `lastResult` were made from, see labelSource()

function setStatus(message, isError = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", isError);
  log.log(message, isError ? "error" : "info", channel);
}

function updateRunEnabled() {
  const locked = busy || editing;
  $("runButton").disabled = locked || !loadedFiles.length;
  $("retrackButton").disabled = locked || !activeWorker || !$("optTrack").checked;
  $("downloadAllButton").disabled = locked;
  $("openTractStudio").disabled = locked || Boolean(trackTransfer);
  $("imageInput").disabled = locked;
  segField.disabled = locked;
  transformField.disabled = locked;
  exampleControl.setDisabled(locked);
  results.setEditingEnabled(!locked);
}

function setEditing(value) {
  editing = value;
  updateRunEnabled();
}

function createWorker() {
  return new Worker(new URL("./pipeline-worker.js", import.meta.url), { type: "module" });
}

function terminateAuxWorkers() {
  for (const w of auxWorkers) w.terminate();
  auxWorkers.clear();
}

function terminatePipelineWorker() {
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }
}

function invalidateResults() {
  trackTransfer?.abort();
  $("openTractStudio").hidden = true;
  lastResult = null;
  terminatePipelineWorker();
  results.render();
  renderReportTable({ metrics: [], seams: {} });
  $("reportSummary").textContent = "";
  if (activeView === "report") setViewerMode("coronal");
  $("outputSection").open = false;
  $("downloadAllButton").hidden = true;
  $("retrackButton").hidden = true;
  $("legendBar").hidden = true;
}

function clearSecondaryInputs() {
  extraSegFiles = [];
  extraTransformFiles = [];
  segField.setText("Choose muscle label map or binary masks");
  segField.setHasFiles(false);
  transformField.setText("Choose ITK .mat or .tfm transform(s)");
  transformField.setHasFiles(false);
}

/** Sends one request to a short-lived worker and resolves to its `replyType` message. */
function askWorker(request, replyType, signal) {
  const worker = createWorker();
  auxWorkers.add(worker);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      auxWorkers.delete(worker);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      const err = new Error("Archive processing cancelled.");
      err.name = "AbortError";
      reject(err);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.onmessage = ({ data: msg }) => {
      if (msg.type === replyType) {
        cleanup();
        resolve(msg);
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.message));
      }
    };
    worker.onerror = (ev) => {
      cleanup();
      reject(new Error(ev.message || "Archive worker failed."));
    };
    worker.postMessage(request);
  });
}

/**
 * Unpack ZIP archives (off the UI thread with size/count budgets) and convert any
 * DICOM files (including mixed NIfTI+DICOM or ZIP-archived DICOM) via `readDiffusionSeries`.
 */
async function normalizeDroppedFiles(fileList, roleHint = null, signal = null) {
  const entries = [];
  const potentialDicoms = [];
  const ignoredExt = /\.(m|sh|txt|cnf|md|png|jpg|jpeg|gif|csv|tsv|pdf|py)$/i;

  for (const file of fileList) {
    signal?.throwIfAborted();
    const relPath = (file.webkitRelativePath || file.name).replace(/\\/g, "/").replace(/^\/+/, "");
    const base = relPath.split("/").pop();
    if (!base || base.startsWith(".") || relPath.includes("__MACOSX/")) continue;
    const lower = base.toLowerCase();

    if (lower.endsWith(".zip")) {
      const buf = await file.arrayBuffer();
      signal?.throwIfAborted();
      const { direct, dicomCandidates } = await askWorker(
        { type: "extract-zip", buffer: buf, name: base, roleHint },
        "zip-extracted",
        signal,
      );
      for (const d of direct) entries.push(d);
      for (const c of dicomCandidates) {
        potentialDicoms.push(new File([c.buffer], c.name.split("/").pop() || "dicom"));
      }
    } else if (/\.(nii\.gz|nii|json|bvals?|bvecs?|mat|tfm)$/i.test(lower)) {
      entries.push({
        name: relPath,
        buffer: await file.arrayBuffer(),
        roleHint,
      });
    } else if (!ignoredExt.test(lower)) {
      potentialDicoms.push(file);
    }
  }

  if (potentialDicoms.length > 0) {
    setStatus(`Converting ${potentialDicoms.length} DICOM file(s) with dcm2niix…`, false, "technical");
    const converted = await readDiffusionSeries(potentialDicoms, { signal });
    const enc = new TextEncoder();
    for (const item of converted) {
      signal?.throwIfAborted();
      if (item?.image) {
        const imgName = item.image.name;
        const stem = imgName.replace(/\.nii(\.gz)?$/i, "");
        entries.push({
          name: imgName,
          buffer: await item.image.arrayBuffer(),
          roleHint,
        });
        if (item.sidecar) {
          entries.push({
            name: `${stem}.json`,
            buffer: enc.encode(JSON.stringify(item.sidecar)).buffer,
            roleHint,
          });
        }
        if (item.bval) {
          entries.push({
            name: `${stem}.bval`,
            buffer: await item.bval.arrayBuffer(),
            roleHint,
          });
        }
        if (item.bvec) {
          entries.push({
            name: `${stem}.bvec`,
            buffer: await item.bvec.arrayBuffer(),
            roleHint,
          });
        }
      }
    }
  }

  return entries;
}

function allStudyEntries() {
  return [...loadedFiles, ...extraSegFiles, ...extraTransformFiles];
}

function formatSummaryLine(summary) {
  const c = summary.counts;
  const parts = [`${c.stacks} stack${c.stacks === 1 ? "" : "s"}`];
  if (c.fse) parts.push(`FSE ${c.fse}`);
  if (c.utePairs) parts.push(`UTE ${c.utePairs}`);
  if (c.dwiStacks) parts.push(`DTI ${c.dwiStacks}${c.dwiPairs === c.dwiStacks ? " AP+PA" : ""}`);
  if (c.bodyMasks) parts.push(`masks ${c.bodyMasks}`);
  if (c.hasSegmentation) parts.push("labels loaded");
  if (c.transforms) parts.push(`transforms ${c.transforms}`);
  return parts.join(" · ");
}

async function classifyLoadedStudy(signal = null) {
  const entries = allStudyEntries();
  if (!entries.length) {
    studySummary = null;
    $("fileInfo").hidden = true;
    return null;
  }

  // Classify in a dedicated short-lived worker so activeWorker (and retrack state) is never disrupted
  const worker = createWorker();
  auxWorkers.add(worker);
  const payload = entries.map((e) => ({
    name: e.name,
    buffer: e.buffer.slice(0),
    roleHint: e.roleHint,
  }));

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      auxWorkers.delete(worker);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      const err = new Error("Loading cancelled.");
      err.name = "AbortError";
      reject(err);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.onmessage = ({ data: msg }) => {
      if (msg.type === "log") {
        log.log(msg.message, "info", msg.channel);
      } else if (msg.type === "classified") {
        cleanup();
        studySummary = msg.summary;
        $("bodyPart").value = studySummary.bodyPart;
        $("acqMatrix").value = String(studySummary.acqMatrix);
        $("fileInfo").textContent = formatSummaryLine(studySummary);
        $("fileInfo").hidden = false;
        $("dropZone").classList.add("has-files");
        for (const w of studySummary.warnings ?? []) {
          log.log(w, "warning", "analysis");
        }
        resolve(studySummary);
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.message));
      }
    };
    worker.onerror = (ev) => {
      cleanup();
      reject(new Error(ev.message || "Classification worker failed."));
    };
    worker.postMessage(
      { type: "classify", files: payload },
      payload.map((p) => p.buffer),
    );
  });
}

async function previewFirstInputVolume() {
  if (!nv) return;
  await viewerReady;
  await viewing;
  const firstFse = loadedFiles.find((f) => /fse/i.test(f.name) && /\.nii/i.test(f.name))
    ?? loadedFiles.find((f) => /\.nii/i.test(f.name));
  if (!firstFse) return;
  try {
    const base = firstFse.name.split("/").pop();
    const file = new File([firstFse.buffer], base);
    await clearTracts();
    setViewerMode(activeView);
    await nv.loadVolumes([{ url: file, name: file.name }]);
    nv.crosshairPos = [0.5, 0.5, 0.5];
    $("location").textContent = "";
    toolbar.contrast?.setAvailable?.(true);
    nv.drawScene();
    $("emptyState").hidden = true;
  } catch (err) {
    log.log(`Viewer preview skipped: ${err?.message || err}`, "warning", "technical");
  }
}

let activeAbort = null;

async function loadPrimaryFiles(filesPromise, signal = null, { labelScheme = "auto" } = {}) {
  if (busy) throw new Error("Processing is active. Cancel or wait before loading new files.");
  if (editing) throw new Error("Apply or cancel the mask edit before loading new files.");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  activeAbort = controller;
  busy = true;
  updateRunEnabled();
  progress.begin("Inspecting study files…");
  progress.setCancellable(true);

  try {
    const rawFiles = await filesPromise;
    controller.signal.throwIfAborted();
    const entries = await normalizeDroppedFiles(rawFiles, null, controller.signal);
    controller.signal.throwIfAborted();
    if (!entries.some((e) => /\.nii(\.gz)?$/i.test(e.name))) {
      throw new Error("No NIfTI or DICOM volumes found in the selected files.");
    }

    // Commit primary study transactionally: clear stale secondary files & previous outputs
    clearSecondaryInputs();
    editedBodyMaskBytes = null;
    editedLabels = null;
    invalidateResults();
    loadedFiles = entries;
    exampleLabelScheme = labelScheme;

    const summary = await classifyLoadedStudy(controller.signal);
    controller.signal.throwIfAborted();
    await previewFirstInputVolume();

    progress.end("Study ready");
    setStatus(`Loaded ${formatSummaryLine(summary)}`);
    return summary;
  } finally {
    signal?.removeEventListener("abort", abort);
    activeAbort = null;
    busy = false;
    progress.stopTimer();
    progress.setCancellable(false);
    updateRunEnabled();
  }
}

function importPrimaryFiles(files) {
  exampleControl.cancel();
  return loadPrimaryFiles(Promise.resolve(files), null, { labelScheme: "auto" }).catch((error) => {
    setStatus(
      error.name === "AbortError" ? "Loading cancelled" : error.message,
      error.name !== "AbortError",
    );
  });
}

// Primary input: shell's bindPageDrop sets #imageInput.files and fires change (no app-local drop code)
$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importPrimaryFiles(files);
});

/** Adds the masks or transforms (names like `pattern`) to the study, which stays locked while they are read. */
async function importStudyFiles(field, filesPromise, { role, noun, pattern, store }) {
  if (busy) return;
  const controller = new AbortController();
  activeAbort = controller;
  busy = true;
  updateRunEnabled();
  try {
    const files = await filesPromise;
    if (!files.length) return;
    progress.begin(`Reading ${noun} files…`);
    progress.setCancellable(true);
    const entries = (await normalizeDroppedFiles(files, role, controller.signal)).filter(({ name }) => pattern.test(name));
    controller.signal.throwIfAborted();
    if (!entries.length) throw new Error(`No ${noun} found in the selected files.`);
    progress.setCancellable(false);
    store(entries);
    field.setText(`${entries.length} ${noun} file(s)`);
    field.setHasFiles(true);
    if (loadedFiles.length) await classifyLoadedStudy();
    progress.end("Files added");
    setStatus(`Added ${entries.length} ${noun} file(s)`);
  } catch (error) {
    const cancelled = error.name === "AbortError";
    progress.reset(cancelled ? "Import cancelled" : "Import failed");
    setStatus(cancelled ? "Import cancelled" : error.message, !cancelled);
  } finally {
    activeAbort = null;
    busy = false;
    progress.stopTimer();
    progress.setCancellable(false);
    updateRunEnabled();
  }
}

segField.onFiles((files) => importStudyFiles(segField, files, {
  role: "segmentation",
  noun: "muscle segmentation",
  pattern: /\.nii(\.gz)?$/i,
  store: (entries) => { extraSegFiles = entries; },
}));
transformField.onFiles((files) => importStudyFiles(transformField, files, {
  role: "transform",
  noun: "Slicer transform",
  pattern: /\.(mat|tfm)$/i,
  store: (entries) => { extraTransformFiles = entries; },
}));

$("bodyPart").addEventListener("change", () => {
  if (!studySummary?.acqMatrixFromSidecar) {
    $("acqMatrix").value = String(defaultAcqMatrixForBodyPart($("bodyPart").value));
  }
});
$("bodyMaskMode").addEventListener("change", () => {
  editedBodyMaskBytes = null;
});
$("bodyMaskThreshold").addEventListener("change", () => {
  editedBodyMaskBytes = null;
});
$("optTrack").addEventListener("change", updateRunEnabled);

const exampleControl = createExampleSelector({
  examples,
  onStatus: (msg, isError) => setStatus(msg, isError),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    // Preserve the user's selected algorithm controls; only record the example's label scheme metadata
    const scheme = example.automation?.parameters?.labelScheme ?? "auto";
    await loadPrimaryFiles(Promise.resolve(files), signal, { labelScheme: scheme });
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

// 5. Viewer display helpers
function artifactGridMatches(a, b) {
  if (!a?.dims || !b?.dims || !a?.affine || !b?.affine) return false;
  if (a.dims[0] !== b.dims[0] || a.dims[1] !== b.dims[1] || a.dims[2] !== b.dims[2]) return false;
  return a.affine.every((v, i) => Math.abs(v - b.affine[i]) <= 1e-2);
}

function findMatchingBaseArtifact(overlayArt, result = lastResult) {
  if (!result) return overlayArt;
  const candidates = ["fse-resampled", "fse-stitched", "dti-stitched", "fa"]
    .map((id) => result.artifacts.find((a) => a.id === id))
    .filter(Boolean);
  return candidates.find((c) => artifactGridMatches(c, overlayArt))
    ?? candidates[0]
    ?? overlayArt;
}

// Result views load one at a time; an edit and the preview of a new study wait for them.
let viewing = Promise.resolve();
function viewResult(artifact) {
  const result = lastResult;
  viewing = viewing
    .then(() => result === lastResult && showResultInViewer(artifact, result)) // skipped once these results are replaced
    .catch((err) => log.log(`Viewer render warning: ${err?.message || err}`, "warning", "technical"));
}

async function showResultInViewer(artifact, result) {
  if (artifact.kind === "table" || artifact.kind === "sidecar") {
    if (artifact.kind === "table") {
      setViewerMode("report");
      results.setActive(artifact.id);
    }
    return;
  }
  setViewerMode(artifact.kind === "tracts" ? "render" : activeView === "report" ? "coronal" : activeView);
  if (!nv || !result) return;
  await viewerReady;

  const baseArt = findMatchingBaseArtifact(artifact, result);

  try {
    await clearTracts();
    if (artifact.kind === "base" || artifact.kind === "volume") {
      const file = new File([artifact.bytes], artifact.filename);
      await nv.loadVolumes([{ url: file, name: file.name }]);
    } else if (artifact.kind === "tracts") {
      const baseFile = new File([baseArt.bytes], baseArt.filename);
      await nv.loadVolumes([{ url: baseFile, name: baseFile.name, opacity: 1 }]);
      const meshes = result.tractOverlays.map((tr) => {
        const meshFile = new File([tr.tckBytes], `${tr.code}.tck`);
        const rgba = [...tr.color, 255];
        return {
          url: meshFile,
          name: meshFile.name,
          rgba255: rgba,
          tractOptions: { colorBy: "fixed", fixedColor: rgba },
        };
      });
      if (meshes.length) await nv.loadMeshes(meshes);
      nv.setClipPlanes?.([[0.0, 180, 0]]);
      nv.volumeIllumination = 0.5;
      nv.sliceType = SLICE_TYPE.RENDER;
    } else if (artifact.kind === "labels") {
      // Build a 1..K display label volume with exact per-ROI RGB LUT so high MuscleMap IDs (6101..8222)
      // render in distinct colors matching the LabelLegend while downloads keep official label values.
      const baseFile = new File([baseArt.bytes], baseArt.filename);
      const segVol = parseNiftiBuffer(artifact.bytes);
      const valToIdx = new Map();
      const rois = result.rois ?? [];
      for (let rIdx = 0; rIdx < rois.length; rIdx++) {
        const dispId = rIdx + 1;
        for (const lv of rois[rIdx].labelValues) valToIdx.set(lv, dispId);
      }
      const dispData = new Uint8Array(segVol.data.length);
      for (let i = 0; i < segVol.data.length; i++) {
        const mapped = valToIdx.get(Math.round(segVol.data[i]));
        if (mapped) dispData[i] = mapped;
      }
      const dispBytes = writeNiftiBuffer({
        dims: segVol.dims.slice(0, 3),
        affine: segVol.affine,
        data: dispData,
        datatype: "uint8",
        compress: false,
      });
      const ovFile = new File([dispBytes], "muscle_labels_display.nii");
      await nv.loadVolumes([
        { url: baseFile, name: baseFile.name },
        {
          url: ovFile,
          name: ovFile.name,
          isNearestInterpolation: true,
          opacity: 0.6,
        },
      ]);
      if (nv.volumes.length > 1) {
        await applyLabelColormap(nv, 1, buildRoiDisplayColormap(rois));
      }
    } else if (artifact.kind === "mask") {
      const baseFile = new File([baseArt.bytes], baseArt.filename);
      const ovFile = new File([artifact.bytes], artifact.filename);
      await nv.loadVolumes([
        { url: baseFile, name: baseFile.name },
        {
          url: ovFile,
          name: ovFile.name,
          isNearestInterpolation: true,
          opacity: 0.45,
        },
      ]);
      if (nv.volumes.length > 1) {
        await applyLabelColormap(nv, 1, {
          R: [0, 46],
          G: [0, 204],
          B: [0, 113],
          A: [0, 180],
          labels: ["Background", "Limb compartment"],
        });
      }
    } else {
      const baseFile = new File([baseArt.bytes], baseArt.filename);
      const ovFile = new File([artifact.bytes], artifact.filename);
      await nv.loadVolumes([
        { url: baseFile, name: baseFile.name },
        {
          url: ovFile,
          name: ovFile.name,
          colormap: artifact.colormap || "warm",
          calMin: artifact.calMin,
          calMax: artifact.calMax,
          isNearestInterpolation: false,
          opacity: 0.75,
        },
      ]);
    }
    toolbar.contrast?.setAvailable?.(true);
    nv.drawScene();
    $("emptyState").hidden = true;
    results.setActive(artifact.id);
  } catch (err) {
    log.log(`Viewer render warning: ${err?.message || err}`, "warning", "technical");
  }
}

function renderLegend(result) {
  const bar = $("legendBar");
  if (!result.rois?.length) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  const metricsByCode = new Map((result.metrics ?? []).map((m) => [m.code, m]));
  const labelVolumes = {};
  const items = result.rois.map((roi, idx) => {
    const key = idx + 1;
    const volMl = metricsByCode.get(roi.code)?.volumeMl;
    if (Number.isFinite(volMl)) labelVolumes[key] = volMl;
    return {
      index: key,
      name: `${roi.code} · ${roi.name}`,
      color: [...roi.color, 255],
    };
  });
  legend.render(items, { labelVolumes });
  bar.hidden = false;
}

function renderReportTable(result) {
  const tbody = $("metricsBody");
  tbody.replaceChildren();
  const fmt = (v, d = 3) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(d));

  for (const row of result.metrics) {
    const tr = document.createElement("tr");
    if (row.tractCount === 0 && row.note) tr.dataset.flag = "warn";
    const cells = [
      row.code,
      row.name,
      fmt(row.volumeMl, 1),
      fmt(row.dtiCoveragePct, 0),
      fmt(row.meanFA, 3),
      fmt(row.meanMD, 3),
      fmt(row.meanAD, 3),
      fmt(row.meanRD, 3),
      String(row.tractCount),
      fmt(row.medianLengthMm, 1),
      fmt(row.iqrLengthMm, 1),
      fmt(row.pennationProxyDeg, 1),
      fmt(row.meanDes, 3),
    ];
    for (const text of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }

  $("reportSummary").textContent = result.metrics.length
    ? `${result.metrics.length} muscle ROI(s)`
    : "No segmented muscle ROIs";

  const notes = [];
  for (const s of result.seams.fse ?? []) {
    const gap = s.gapSlices > 0 ? ` — WARNING: ${s.gapSlices} missing slice(s) (${(s.gapMm ?? 0).toFixed(1)} mm) gap` : "";
    notes.push(`FSE ${s.upperLabel}–${s.lowerLabel}: ${s.overlapSlices} overlap slices, gain ${s.gainFactor.toFixed(3)}${s.correlation !== null ? `, r=${s.correlation.toFixed(3)}` : ""}${gap}`);
  }
  for (const s of result.seams.dti ?? []) {
    const gap = s.gapSlices > 0 ? ` — WARNING: ${s.gapSlices} missing slice(s) (${(s.gapMm ?? 0).toFixed(1)} mm) gap` : "";
    notes.push(`DTI ${s.upperLabel}–${s.lowerLabel}: ${s.overlapSlices} overlap slices, b0 gain ${s.gainFactor.toFixed(3)}${s.correlation !== null ? `, r=${s.correlation.toFixed(3)}` : ""}${gap}`);
  }
  for (const s of result.seams.ute ?? []) {
    if (s.gapSlices > 0) {
      notes.push(`UTE ${s.upperLabel}–${s.lowerLabel}: WARNING: ${s.gapSlices} missing slice(s) (${(s.gapMm ?? 0).toFixed(1)} mm) gap`);
    }
  }
  $("seamNotes").textContent = notes.join(" · ");
}

function matchBaseFileForMask(maskArtifact, maskVol) {
  const baseArt = findMatchingBaseArtifact(maskArtifact);
  // The editor refuses a base image whose grid differs from the mask's even by float32 rounding
  if (artifactGridMatches(baseArt, maskArtifact) && baseArt.affine.every((v, i) => v === maskArtifact.affine[i])) {
    return new File([baseArt.bytes], baseArt.filename);
  }
  const baseVol = parseNiftiBuffer(baseArt.bytes);
  const dims = baseVol.dims.slice(0, 3);
  const firstVolume = baseVol.data.subarray(0, dims[0] * dims[1] * dims[2]); // the diffusion stacks are 4D
  const resampledBase = resampleVolumeToGrid(
    { dims, affine: baseVol.affine, data: firstVolume },
    { dims: maskVol.dims.slice(0, 3), affine: maskVol.affine },
    { interpolation: "linear" },
  );
  const resBytes = writeNiftiBuffer({
    dims: resampledBase.dims.slice(0, 3),
    affine: resampledBase.affine,
    data: resampledBase.data,
    datatype: "float32",
    compress: false,
  });
  return new File([resBytes], "edit_base.nii");
}

function prepareEditableBodyMask(maskArtifact) {
  const maskVol = parseNiftiBuffer(maskArtifact.bytes);
  const bin = new Uint8Array(maskVol.data.length);
  for (let i = 0; i < maskVol.data.length; i++) {
    bin[i] = maskVol.data[i] > 0.5 ? 1 : 0;
  }
  const editNifti = writeNiftiBuffer({
    dims: maskVol.dims.slice(0, 3),
    affine: maskVol.affine,
    data: bin,
    datatype: "uint8",
    compress: true,
  });
  return {
    baseFile: matchBaseFileForMask(maskArtifact, maskVol),
    editFile: new File([editNifti], "editable_body_mask.nii.gz"),
    editLabelNames: { 1: "Limb compartment" },
    editColormap: {
      R: [0, 46],
      G: [0, 204],
      B: [0, 113],
      A: [0, 255],
      I: [0, 1],
      labels: ["Background", "Limb compartment"],
    },
    editToOrig: null,
  };
}

/**
 * Prepare a uint8 [1..K] remapped label volume + matching base volume + full drawing
 * colormap for MaskEditor so high anatomical label IDs (e.g. MuscleMap WholeBody 6101..8222)
 * are never clamped to 255, every ROI 1..K is vividly colored, and the base grid matches.
 */
function prepareEditableLabels(labelArtifact) {
  const segVol = parseNiftiBuffer(labelArtifact.bytes);
  const origToEdit = new Map();
  const editToOrig = new Map();
  const editLabelNames = {};
  const roiNameByVal = new Map();
  for (const r of lastResult?.rois ?? []) {
    for (const v of r.labelValues) roiNameByVal.set(v, `${r.code} (${r.name})`);
  }
  const carriedLabels = (lastResult?.provenance?.labelsEdited && editedLabels?.offeredLabels) || new Map();

  const bones = boneNames(lastResult?.labelSpaceId);
  let nextId = 1;
  const registerLabel = (orig, fallbackName) => {
    let editId = origToEdit.get(orig);
    if (editId !== undefined) return editId;
    if (nextId > 254) {
      throw new Error("Label map has more than 254 distinct labels and cannot be edited interactively.");
    }
    editId = nextId++;
    origToEdit.set(orig, editId);
    editToOrig.set(editId, orig);
    editLabelNames[editId] = roiNameByVal.get(orig)
      ?? fallbackName
      ?? bones.get(orig)
      ?? `Label ${orig}`;
    return editId;
  };

  for (const [orig, { name }] of carriedLabels) registerLabel(orig, name);

  const remapped = new Uint8Array(segVol.data.length);
  for (let i = 0; i < segVol.data.length; i++) {
    const orig = Math.round(segVol.data[i]);
    if (orig <= 0) continue;
    remapped[i] = registerLabel(orig);
  }

  const editColormap = buildEditableLabelColormap(editToOrig, lastResult?.rois ?? [], editLabelNames, carriedLabels);
  const offeredLabels = new Map();
  for (const [editId, orig] of editToOrig) {
    offeredLabels.set(orig, {
      name: editLabelNames[editId],
      color: [editColormap.R[editId], editColormap.G[editId], editColormap.B[editId]],
    });
  }

  const editNifti = writeNiftiBuffer({
    dims: segVol.dims.slice(0, 3),
    affine: segVol.affine,
    data: remapped,
    datatype: "uint8",
    compress: true,
  });

  return {
    baseFile: matchBaseFileForMask(labelArtifact, segVol),
    editFile: new File([editNifti], "editable_labels.nii.gz"),
    editLabelNames,
    editColormap,
    editToOrig,
    offeredLabels,
  };
}

function restoreEditedLabels(editedBytes, editToOrig) {
  const editedVol = parseNiftiBuffer(editedBytes);
  const restored = new Uint16Array(editedVol.data.length);
  for (let i = 0; i < editedVol.data.length; i++) {
    const e = Math.round(editedVol.data[i]);
    if (e <= 0) continue;
    restored[i] = editToOrig.get(e) ?? e;
  }
  return writeNiftiBuffer({
    dims: editedVol.dims.slice(0, 3),
    affine: editedVol.affine,
    data: restored,
    datatype: "uint16",
    compress: true,
  });
}

// 6. Result list & mask editor
const results = createResultList({
  element: $("resultList"),
  onView: (_stage, entry) => {
    if (editing) {
      setStatus("Apply or cancel the mask edit before viewing another result");
      return;
    }
    viewResult(entry.artifact);
  },
  onDownload: (_stage, entry) => {
    downloadFile(entry.file);
  },
  onEdit: async (stage, entry) => {
    if (!nv || !lastResult || busy || editing) return;
    const isBodyMask = stage === "body-mask";
    if (!isBodyMask && !activeWorker) {
      setStatus("Process the study again before editing the muscle labels", true);
      return;
    }
    setEditing(true);
    try {
      // Neither may replace the study or leave the page once the edit is open
      exampleControl.cancel();
      trackTransfer?.abort();
      await viewing;
      await viewerReady;
      if (!nv) throw new Error("The viewer is not available, so masks cannot be edited.");
      const { baseFile, editFile, editLabelNames, editColormap, editToOrig, offeredLabels } = isBodyMask
        ? prepareEditableBodyMask(entry.artifact)
        : prepareEditableLabels(entry.artifact);

      setViewerMode(activeView === "report" || activeView === "render" ? "multiplanar" : activeView);
      await clearTracts();
      await nv.loadVolumes([
        { url: baseFile, name: baseFile.name },
        { url: editFile, name: editFile.name, isNearestInterpolation: true, opacity: isBodyMask ? 0.45 : 0.6 },
      ]);
      if (nv.volumes.length > 1) {
        await applyLabelColormap(nv, 1, editColormap);
      }
      nv.drawScene();

      const editorOptions = {
        nv,
        labelNames: editLabelNames,
        onApply: async (editStage, editedFile) => {
          if (!editedFile) return;
          const rawBytes = new Uint8Array(await editedFile.arrayBuffer());
          if (editStage === "body-mask") {
            const editedVol = parseNiftiBuffer(rawBytes);
            const bin = new Uint8Array(editedVol.data.length);
            for (let i = 0; i < editedVol.data.length; i++) {
              bin[i] = editedVol.data[i] > 0.5 ? 1 : 0;
            }
            editedBodyMaskBytes = writeNiftiBuffer({
              dims: editedVol.dims.slice(0, 3),
              affine: editedVol.affine,
              data: bin,
              datatype: "uint8",
              compress: true,
            });
            setStatus("Re-running pipeline with edited limb body mask…");
            void runPipeline({ editedBodyMaskBytes }).catch(() => {});
          } else {
            editedLabels = {
              bytes: restoreEditedLabels(rawBytes, editToOrig),
              labelSpaceId: lastResult.labelSpaceId,
              engine: lastResult.provenance.engines.segmentation,
              source: resultLabelSource,
              offeredLabels,
            };
            void runRetrack(editedLabels.bytes);
          }
        },
        onCancel: () => setStatus("Edit discarded"),
        onError: (_editStage, err) => setStatus(err?.message ?? String(err), true),
      };

      if (!maskEditor) {
        maskEditor = createMaskEditor(editorOptions);
        maskEditor.addEventListener("nd-mask-edit-start", ({ detail }) => setStatus(detail.message));
        maskEditor.addEventListener("nd-mask-edit-end", () => setEditing(false));
        toolbar.after(maskEditor);
      } else {
        maskEditor.configure(editorOptions);
      }
      await maskEditor.start({
        stage,
        file: editFile,
        label: isBodyMask ? "limb body mask" : "muscle labels",
        overlayIndex: nv.volumes.length > 1 ? 1 : null,
        colormap: editColormap,
      });
    } catch (err) {
      setEditing(false);
      setStatus(err?.message ?? String(err), true);
    }
  },
});

/**
 * What the muscle labels are made from. A label edit is only used again while all of this is the same.
 * Leg and thigh share one MuscleMap model, so only a switch to or from the arm changes the labels.
 */
function labelSource({ segmentationMode, bodyPart }) {
  return [segmentationMode, bodyPart === "arm", extraSegFiles, extraTransformFiles];
}

function readUiOptions(overrides = {}) {
  const uiBodyPart = $("bodyPart").value;
  const bodyPart = overrides.bodyPart ?? uiBodyPart;
  const acqMatrix = resolveAcqMatrixOption({
    overrideAcqMatrix: overrides.acqMatrix,
    overrideBodyPart: overrides.bodyPart,
    uiBodyPart,
    uiAcqMatrix: $("acqMatrix").value,
    acqMatrixFromSidecar: Boolean(studySummary?.acqMatrixFromSidecar),
  });
  return {
    bodyPart,
    acqMatrix,
    blendMode: overrides.blendMode ?? $("blendMode").value,
    bodyMaskMode: overrides.bodyMaskMode ?? $("bodyMaskMode").value,
    bodyMaskThreshold: overrides.bodyMaskThreshold ?? (Number($("bodyMaskThreshold").value) || 0.25),
    scaleFseIntensity: overrides.scaleFseIntensity ?? $("scaleFse").checked,
    scaleDtiIntensity: overrides.scaleDtiIntensity ?? $("scaleDti").checked,
    registrationMode: overrides.registrationMode ?? $("registrationMode").value,
    segmentationMode: overrides.segmentationMode ?? $("segmentationMode").value,
    labelScheme: overrides.labelScheme ?? exampleLabelScheme,
    degibbs: overrides.degibbs ?? $("optDegibbs").checked,
    sdcAndEddy: overrides.sdcAndEddy ?? $("optSdcEddy").checked,
    denoise: overrides.denoise ?? $("optDenoise").checked,
    jointApPaTensor: overrides.jointApPaTensor ?? $("optJointTensor").checked,
    runTractography: overrides.runTractography ?? $("optTrack").checked,
    faCutoff: overrides.faCutoff ?? (Number($("faCutoff").value) || 0.1),
    maxAngleDeg: overrides.maxAngleDeg ?? (Number($("maxAngle").value) || 60),
    trackScale: overrides.trackScale ?? (Number($("trackScale").value) || 0.5),
  };
}

function applyRunResult(result) {
  trackTransfer?.abort();
  lastResult = result;
  $("openTractStudio").hidden = !result.artifacts.some(a => a.id === "tracts");
  const map = {};
  for (const art of result.artifacts) {
    if (art.kind === "sidecar") continue; // included in ZIP & WebMCP outputs without cluttering the 3D list
    const file = new File([art.bytes], art.filename);
    map[art.id] = {
      description: art.description,
      file,
      artifact: art,
      editable: Boolean(art.editable),
    };
  }
  results.render(map);
  $("outputSection").open = true;
  $("downloadAllButton").hidden = false;
  $("retrackButton").hidden = !(result.rois.length && result.artifacts.some((a) => a.id === "dti-stitched"));
  renderLegend(result);
  renderReportTable(result);

  for (const w of result.warnings ?? []) {
    log.log(w, "warning", "analysis");
  }

  const firstView = selectInitialResultArtifact(result.artifacts, result.rois);
  if (firstView) viewResult(firstView);
}

async function runPipeline(optionOverrides = {}, externalSignal = null) {
  if (busy) throw new Error("A processing run is already active.");
  const entries = allStudyEntries();
  if (!entries.length) throw new Error("Load limb MRI files before processing.");

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  externalSignal?.throwIfAborted();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  activeAbort = controller;

  busy = true;
  updateRunEnabled();
  progress.begin("Starting LimbStack pipeline…");
  progress.setCancellable(true);

  const { editedBodyMaskBytes: overrideBodyMask, ...uiOverrides } = optionOverrides;
  const options = readUiOptions(uiOverrides);
  const bodyMaskToUse = overrideBodyMask !== undefined ? overrideBodyMask : editedBodyMaskBytes;
  const source = labelSource(options);
  const usesLabelEdit = Boolean(editedLabels?.source.every((value, i) => value === source[i]));
  const skipsLabelEdit = Boolean(editedLabels) && !usesLabelEdit;
  if (skipsLabelEdit) {
    log.log("Your label edits are not used, because the segmentation settings or files changed", "warning", "analysis");
  }
  terminatePipelineWorker();
  const worker = createWorker();
  activeWorker = worker;

  const payload = entries.map((e) => ({
    name: e.name,
    buffer: e.buffer.slice(0),
    roleHint: e.roleHint,
  }));

  try {
    const result = await new Promise((resolve, reject) => {
      const onAbort = () => {
        const err = new Error("Processing cancelled.");
        err.name = "AbortError";
        reject(err);
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });

      worker.onmessage = ({ data: msg }) => {
        if (msg.type === "progress") {
          progress.setProgress(msg.value, msg.message);
        } else if (msg.type === "log") {
          log.log(msg.message, "info", msg.channel);
        } else if (msg.type === "complete") {
          controller.signal.removeEventListener("abort", onAbort);
          resolve(msg.result);
        } else if (msg.type === "error") {
          controller.signal.removeEventListener("abort", onAbort);
          reject(new Error(msg.message));
        }
      };
      worker.onerror = (ev) => {
        controller.signal.removeEventListener("abort", onAbort);
        reject(new Error(ev.message || "Processing worker crashed."));
      };
      const transfer = payload.map((p) => p.buffer);
      const runMessage = { type: "run", files: payload, options };
      if (bodyMaskToUse) {
        const copy = bodyMaskToUse.slice(0).buffer;
        runMessage.editedBodyMaskBuffer = copy;
        transfer.push(copy);
      }
      if (usesLabelEdit) {
        const { bytes, labelSpaceId, engine } = editedLabels;
        const { buffer } = bytes.slice();
        runMessage.editedLabels = { buffer, labelSpaceId, engine };
        transfer.push(buffer);
      }
      worker.postMessage(runMessage, transfer);
    });

    if (!result.artifacts.length) {
      throw new Error(result.warnings?.[0] || "No outputs were produced; check that all required series files are loaded.");
    }
    resultLabelSource = source;
    applyRunResult(result);
    const modalityGaps = [result.seams?.fse, result.seams?.dti, result.seams?.ute]
      .map((seams) => {
        const gaps = (seams ?? []).filter((s) => s.gapSlices > 0);
        if (!gaps.length) return null;
        return {
          slices: gaps.reduce((sum, s) => sum + s.gapSlices, 0),
          mm: gaps.reduce((sum, s) => sum + (s.gapMm ?? 0), 0),
        };
      })
      .filter(Boolean);
    const maxGap = modalityGaps.reduce(
      (best, cur) => (!best || cur.mm > best.mm || (cur.mm === best.mm && cur.slices > best.slices) ? cur : best),
      null,
    );
    const gapSuffix = maxGap
      ? ` · warning: gap of ${maxGap.slices} missing slice(s) (${maxGap.mm.toFixed(1)} mm) between stations`
      : "";
    progress.end(maxGap ? "Processing complete with warnings" : "Processing complete");
    setStatus(`Done · ${result.artifacts.length} output(s) ready${skipsLabelEdit ? " · label edits not used" : ""}${gapSuffix}`);
    return {
      artifacts: result.artifacts.map((a) => ({
        role: a.role,
        file: new File([a.bytes], a.filename),
      })),
      provenance: result.provenance,
    };
  } catch (error) {
    terminatePipelineWorker();
    if (error.name === "AbortError") {
      progress.reset("Processing cancelled");
      setStatus("Processing cancelled");
    } else {
      progress.reset("Processing failed");
      setStatus(error.message, true);
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    activeAbort = null;
    busy = false;
    progress.stopTimer();
    progress.setCancellable(false);
    updateRunEnabled();
  }
}

async function runRetrack(editedLabelsBytes = null) {
  if (busy || !activeWorker) return;
  const options = readUiOptions();
  const tracking = options.runTractography;
  const controller = new AbortController();
  activeAbort = controller;
  busy = true;
  updateRunEnabled();
  progress.begin(tracking ? "Re-running tractography…" : "Updating muscle metrics…");
  progress.setCancellable(true);

  const worker = activeWorker;
  const kept = editedLabelsBytes ? " (your label edits are kept)" : "";
  try {
    const result = await new Promise((resolve, reject) => {
      const onAbort = () => {
        const err = new Error(tracking ? "Tractography cancelled." : "Muscle metrics update cancelled.");
        err.name = "AbortError";
        reject(err);
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });

      worker.onmessage = ({ data: msg }) => {
        if (msg.type === "progress") progress.setProgress(msg.value, msg.message);
        else if (msg.type === "log") log.log(msg.message, "info", msg.channel);
        else if (msg.type === "complete") {
          controller.signal.removeEventListener("abort", onAbort);
          resolve(msg.result);
        } else if (msg.type === "error") {
          controller.signal.removeEventListener("abort", onAbort);
          reject(new Error(msg.message));
        }
      };
      worker.onerror = (ev) => {
        controller.signal.removeEventListener("abort", onAbort);
        reject(new Error(ev.message || (tracking ? "Tractography worker crashed." : "Muscle metrics worker crashed.")));
      };

      const transfer = [];
      const payload = { type: "retrack", options };
      if (editedLabelsBytes) {
        const copy = editedLabelsBytes.slice(0).buffer;
        payload.editedLabelsBuffer = copy;
        transfer.push(copy);
      }
      worker.postMessage(payload, transfer);
    });
    applyRunResult(result);
    progress.end(tracking ? "Tractography updated" : "Muscle metrics updated");
    setStatus(`${tracking ? "Tractography" : "Muscle metrics"} updated · ${result.metrics.length} ROI(s)`);
  } catch (error) {
    terminatePipelineWorker(); // it may not have the label edit, so only a full run may follow
    if (error.name === "AbortError") {
      progress.reset(tracking ? "Tractography cancelled" : "Muscle metrics update cancelled");
      setStatus(`${tracking ? "Tractography" : "Muscle metrics update"} cancelled${kept}`);
    } else {
      progress.reset(tracking ? "Tractography failed" : "Muscle metrics update failed");
      setStatus(`${error.message}${kept}`, true);
    }
  } finally {
    activeAbort = null;
    busy = false;
    progress.stopTimer();
    progress.setCancellable(false);
    updateRunEnabled();
  }
}

async function downloadBundle() {
  if (busy || !lastResult) return;
  const controller = new AbortController();
  activeAbort = controller;
  busy = true;
  updateRunEnabled();
  progress.begin("Preparing the ZIP bundle…");
  try {
    const { bytes } = await askWorker(
      { type: "bundle", files: lastResult.bundleFiles },
      "bundled",
      controller.signal,
    );
    downloadFile(new File([bytes], "limbstack-outputs.zip", { type: "application/zip" }));
    progress.end("Bundle ready");
  } catch (error) {
    if (error.name === "AbortError") {
      progress.reset("Bundle cancelled");
    } else {
      progress.reset("Bundle failed");
      setStatus(error.message, true);
    }
  } finally {
    activeAbort = null;
    busy = false;
    updateRunEnabled();
  }
}

$("runButton").addEventListener("click", () => {
  void runPipeline().catch(() => {});
});
$("retrackButton").addEventListener("click", () => {
  void runRetrack();
});
$("downloadAllButton").addEventListener("click", () => {
  void downloadBundle();
});
$("downloadCsvBtn").addEventListener("click", () => {
  if (!lastResult?.metrics?.length) return;
  const csv = formatMetricsTable(lastResult.metrics, ",");
  downloadFile(new File([csv], "muscle_metrics.csv", { type: "text/csv" }));
});
$("downloadTsvBtn").addEventListener("click", () => {
  if (!lastResult?.metrics?.length) return;
  const tsv = formatMetricsTable(lastResult.metrics, "\t");
  downloadFile(new File([tsv], "muscle_metrics.tsv", { type: "text/tab-separated-values" }));
});
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeAbort?.abort();
  terminateAuxWorkers();
};

// 7. WebMCP automation registration (must precede registerViewer)
registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    process: async ({ inputs, parameters, signal }) => {
      const primary = [
        ...(inputs.images ?? []),
        ...(inputs.bval ?? []),
        ...(inputs.bvec ?? []),
        ...(inputs.sidecar ?? []),
      ];
      // Read these first: once the study is loaded, the run has to start before another study can replace it
      const segmentation = await normalizeDroppedFiles(inputs.segmentation ?? [], "segmentation", signal);
      const transforms = await normalizeDroppedFiles(inputs.transform ?? [], "transform", signal);
      await loadPrimaryFiles(Promise.resolve(primary), signal, {
        labelScheme: parameters?.labelScheme ?? "auto",
      });
      extraSegFiles = segmentation;
      extraTransformFiles = transforms;
      return runPipeline(parameters ?? {}, signal);
    },
  },
});

void viewerReady.then(() => {
  if (nv) registerViewer("main", createNiivueAdapter(nv));
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  activeAbort?.abort();
  terminateAuxWorkers();
  terminatePipelineWorker();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
