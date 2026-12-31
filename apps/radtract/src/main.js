// RadTract: Browser-native radiomic tractometry (along-tract parcellation + 105 IBSI features).
// Ported from MIC-DKFZ/radtract (Apache-2.0) with PyRadiomics 3.1.0 mesh geometry (BSD-3-Clause).

import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVueGPU, { SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  applyLabelColormap,
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultArchive,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  showFieldError,
  clearFieldError,
} from "@neurodesk/webapp-components/ui";
import {
  assertNiftiDecodedSize,
  downloadFile,
} from "@neurodesk/webapp-components/file-io";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { APP } from "./config.js";
import { MAX_AGGREGATE_VOXELS, MAX_SCALAR_MAPS, MAX_TOTAL_INPUT_BYTES } from "./engine/pipeline.js";
import { createProfileView } from "./profiles.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Radiomic tractometry",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};

const viewer = new NiiVueGPU({
  isDragDropEnabled: false,
  backgroundColor: [0, 0, 0, 1],
});
const viewerReady = viewer.attachTo("gl1").then(() => {
  viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
  viewer.isLegendVisible = false;
  viewer.createExtensionContext().on("locationChange", (event) => {
    $("location").textContent = event.detail?.string ?? "";
  });
});

const toolbar = createViewerToolbar({
  deferUntilImage: true,
  views: [
    { id: "multiplanar", label: "Multiplanar", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "render", label: "3D" },
    { id: "profiles", label: "Profiles", disabled: true },
  ],
  contrast: viewer,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: true,
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Distinguishable categorical colormap for actual sorted parcel labels (0 = transparent background).
// When compact=true (for large/sparse integer labels >255), LUT indices use compact 1..K matching
// displayNifti while legend names retain the original P<label> IDs.
function buildParcelColormap(parcelLabelsOrCount, { compact = false } = {}) {
  const parcelLabels = Array.isArray(parcelLabelsOrCount) && parcelLabelsOrCount.length > 0
    ? parcelLabelsOrCount
    : Array.from({ length: Math.max(1, Number(parcelLabelsOrCount) || 1) }, (_, i) => i + 1);
  const R = [0];
  const G = [0];
  const B = [0];
  const A = [0];
  const I = [0];
  const labels = ["Background"];
  for (let idx = 0; idx < parcelLabels.length; idx += 1) {
    const p = parcelLabels[idx];
    const hue = (idx * 137.508) % 360;
    const sat = 0.82;
    const light = idx % 2 === 1 ? 0.56 : 0.46;
    const c = (1 - Math.abs(2 * light - 1)) * sat;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = light - c / 2;
    let r = 0, g = 0, b = 0;
    if (hue < 60) { r = c; g = x; }
    else if (hue < 120) { r = x; g = c; }
    else if (hue < 180) { g = c; b = x; }
    else if (hue < 240) { g = x; b = c; }
    else if (hue < 300) { r = x; b = c; }
    else { r = c; b = x; }
    R.push(Math.round((r + m) * 255));
    G.push(Math.round((g + m) * 255));
    B.push(Math.round((b + m) * 255));
    A.push(255);
    I.push(compact ? idx + 1 : p);
    labels.push(`P${p}`);
  }
  return { R, G, B, A, I, labels };
}

let activeView = "multiplanar";
let overlayOpacity = 0.75;

function setViewerMode(viewId) {
  activeView = viewId;
  const isProfile = viewId === "profiles";
  $("profileReport").hidden = !isProfile;
  $("gl1").hidden = isProfile;
  if (!isProfile) {
    viewer.sliceType = SLICE_TYPES[viewId] ?? SLICE_TYPE.MULTIPLANAR;
    viewer.drawScene();
  }
  toolbar.setActive(viewId);
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  setViewerMode(detail.value);
});

const opacitySlider = toolbar.control("overlayOpacity");
const opacityValue = toolbar.control("overlayOpacityValue");
if (opacitySlider) {
  opacitySlider.value = String(overlayOpacity);
  if (opacityValue) opacityValue.textContent = `${Math.round(overlayOpacity * 100)}%`;
}

toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  overlayOpacity = Number(detail.value);
  if (viewer.volumes.length > 1) {
    if (typeof viewer.setVolume === "function") {
      void viewer.setVolume(1, { opacity: overlayOpacity });
    } else {
      viewer.setOpacity(1, overlayOpacity);
    }
  }
});

toolbar.addEventListener("nd-screenshot", () => {
  if (viewer.volumes.length > 0) {
    void viewer.saveBitmap("radtract-view.png");
  }
});

const profileView = createProfileView({
  mapSelect: $("profileMapSelect"),
  classSelect: $("profileClassSelect"),
  featureSelect: $("profileFeatureSelect"),
  summaryEl: $("profileSummary"),
  chartHost: $("profileChartHost"),
  tableCaption: $("profileTableCaption"),
  tableHead: $("profileTableHead"),
  tableBody: $("profileTableBody"),
  onSelectParcel: (parcelName, val) => {
    status(`${parcelName} selected · value ${Number.isFinite(val) ? Number(val.toPrecision(5)) : "—"}`);
  },
});

// Application state, per-slot revision guards, and unified extraction/load controllers
let scalarFiles = [];
let tractFile = null;
let startFile = null;
let envelopeFile = null;
let lastResult = null;
let activeRun = null; // Extraction worker or blocking scalar-load run
let runSeq = 0;
let viewerLoadSeq = 0;
let pendingInputCount = 0;
const slotRev = { image: 0, tract: 0, start: 0, envelope: 0 };

function isPageDropPending() {
  return document.documentElement.hasAttribute("data-nd-page-drop-pending");
}

function beginPendingInput() {
  pendingInputCount += 1;
  updateRunEnabled();
}

function endPendingInput() {
  pendingInputCount = Math.max(0, pendingInputCount - 1);
  updateRunEnabled();
}

document.addEventListener("nd-page-drop-pending", () => updateRunEnabled());

function bumpAllSlots() {
  slotRev.image += 1;
  slotRev.tract += 1;
  slotRev.start += 1;
  slotRev.envelope += 1;
}

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function setProfileTabEnabled(enabled) {
  const btn = toolbar.viewTabs?.querySelector('[data-view="profiles"]');
  if (btn) btn.disabled = !enabled;
}

function setBusy(busy) {
  $("imageInput").disabled = busy;
  $("tractInput").disabled = busy;
  $("startInput").disabled = busy;
  $("envelopeInput").disabled = busy;
  $("clearStartBtn").disabled = busy;
  $("clearEnvelopeBtn").disabled = busy;
  exampleControl.setDisabled(busy);
  $("runButton").disabled = busy || pendingInputCount > 0 || isPageDropPending() || !(scalarFiles.length > 0 && tractFile);
}

function updateRunEnabled() {
  const ready = scalarFiles.length > 0 && Boolean(tractFile) && activeRun === null && pendingInputCount === 0 && !isPageDropPending();
  $("runButton").disabled = !ready;
}

async function clearViewerVolumes() {
  const seq = ++viewerLoadSeq;
  await viewerReady;
  if (seq !== viewerLoadSeq) return;
  if (viewer.volumes.length > 0) {
    await viewer.loadVolumes([]);
  }
  $("emptyState").hidden = false;
  $("location").textContent = "";
}

async function displayScalarAndOverlay(baseFile, overlayFile = null, parcelLabels = null, { compact = false } = {}) {
  const seq = ++viewerLoadSeq;
  await viewerReady;
  if (seq !== viewerLoadSeq) return;
  const volumes = [{ url: baseFile, name: baseFile.name, colormap: "gray" }];
  if (overlayFile) {
    volumes.push({ url: overlayFile, name: overlayFile.name, opacity: overlayOpacity });
  }
  await viewer.loadVolumes(volumes);
  if (seq !== viewerLoadSeq) return;
  if (overlayFile && viewer.volumes.length > 1) {
    const labelsArr = Array.isArray(parcelLabels) && parcelLabels.length > 0
      ? parcelLabels
      : Array.from({ length: Math.max(1, Number(parcelLabels) || 1) }, (_, i) => i + 1);
    const cmapName = `radtract-parcels-${compact ? "c" : "d"}-${labelsArr.length}-${labelsArr[0]}-${labelsArr[labelsArr.length - 1]}`;
    await applyLabelColormap(viewer, 1, buildParcelColormap(labelsArr, { compact }), cmapName);
    if (seq !== viewerLoadSeq) return;
    if (typeof viewer.setVolume === "function") {
      await viewer.setVolume(1, { opacity: overlayOpacity });
    } else {
      viewer.setOpacity(1, overlayOpacity);
    }
  }
  $("emptyState").hidden = true;
}

function clearResults({ stripOverlay = true } = {}) {
  lastResult = null;
  results.render();
  $("outputSection").open = false;
  profileView.clear();
  setProfileTabEnabled(false);
  if (activeView === "profiles") setViewerMode("multiplanar");
  if (stripOverlay) {
    if (scalarFiles.length > 0 && viewer.volumes.length > 1) {
      void displayScalarAndOverlay(scalarFiles[0]);
    } else if (scalarFiles.length === 0 && viewer.volumes.length > 0) {
      void clearViewerVolumes();
    }
  }
}

function isTractogramFile(name) {
  return /\.(trk(\.gz)?|tck)$/i.test(name || "");
}

function updateMethodAvailability() {
  const select = $("parcellationType");
  const geoOpt = select.querySelector('option[value="geodesic"]');
  const exOpt = select.querySelector('option[value="existing"]');
  const hpOpt = select.querySelector('option[value="hyperplane"]');
  const clOpt = select.querySelector('option[value="centerline"]');
  if (!tractFile) {
    if (hpOpt) hpOpt.disabled = false;
    if (clOpt) clOpt.disabled = false;
    if (geoOpt) geoOpt.disabled = false;
    if (exOpt) exOpt.disabled = false;
    return;
  }
  const stream = isTractogramFile(tractFile.name);
  if (stream) {
    if (hpOpt) hpOpt.disabled = false;
    if (clOpt) clOpt.disabled = false;
    if (geoOpt) geoOpt.disabled = true;
    if (exOpt) exOpt.disabled = true;
    if (select.value === "geodesic" || select.value === "existing") select.value = "hyperplane";
  } else {
    if (hpOpt) hpOpt.disabled = true;
    if (clOpt) clOpt.disabled = true;
    if (geoOpt) geoOpt.disabled = false;
    if (exOpt) exOpt.disabled = false;
    if (select.value === "hyperplane" || select.value === "centerline") select.value = "geodesic";
  }
}

const results = createResultList({
  element: $("resultList"),
  archive: createResultArchive("radtract-results.zip", (err) => status(err.message, true)),
  onView: async (stage, result) => {
    if (stage === "parcellation" && scalarFiles[0]) {
      setViewerMode("multiplanar");
      const displayFile = lastResult?.files?.displayOverlay ?? result.file;
      const compact = Boolean(lastResult?.files?.displayOverlay);
      const labels = lastResult?.labels ?? lastResult?.numParcels ?? 10;
      await displayScalarAndOverlay(scalarFiles[0], displayFile, labels, { compact });
      results.setActive("parcellation");
      status(`Viewing ${result.file.name} overlaid on ${scalarFiles[0].name}`);
    }
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function emitFiles(inputId, files, { cancelPending = false, restoreWithUndo = false } = {}) {
  const detail = { files };
  if (cancelPending) detail.cancelPending = true;
  if (restoreWithUndo) detail.restoreWithUndo = true;
  $(inputId).dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail }));
}

function commitOptionalMask(kind, file, opts = {}) {
  if (kind === "start") {
    startFile = file ?? null;
    $("startInfo").hidden = !startFile;
    $("startInfo").textContent = startFile ? startFile.name : "";
    $("startDrop").classList.toggle("has-files", Boolean(startFile));
    $("clearStartBtn").hidden = !startFile;
    emitFiles("startInput", startFile ? [startFile] : [], opts);
  } else {
    envelopeFile = file ?? null;
    $("envelopeInfo").hidden = !envelopeFile;
    $("envelopeInfo").textContent = envelopeFile ? envelopeFile.name : "";
    $("envelopeDrop").classList.toggle("has-files", Boolean(envelopeFile));
    $("clearEnvelopeBtn").hidden = !envelopeFile;
    emitFiles("envelopeInput", envelopeFile ? [envelopeFile] : [], opts);
  }
}

function commitScalarFiles(niftis, opts = {}) {
  scalarFiles = niftis;
  $("fileInfo").hidden = niftis.length === 0;
  $("fileInfo").textContent = niftis.length === 0
    ? ""
    : niftis.length === 1
      ? niftis[0].name
      : `${niftis.length} scalar maps: ${niftis.map((f) => f.name).join(", ")}`;
  $("dropZone").classList.toggle("has-files", niftis.length > 0);
  emitFiles("imageInput", niftis, opts);
}

function commitTractFile(file, opts = {}) {
  tractFile = file ?? null;
  $("tractInfo").hidden = !tractFile;
  $("tractInfo").textContent = tractFile ? tractFile.name : "";
  $("tractDrop").classList.toggle("has-files", Boolean(tractFile));
  emitFiles("tractInput", tractFile ? [tractFile] : [], opts);
  updateMethodAvailability();
}

async function validateScalarFiles(files, signal) {
  if (!files?.length) return [];
  // Enforce raw count and size limits BEFORE reading any bytes from File objects
  const niftiCount = files.filter((f) => /\.nii(?:\.gz)?$/i.test(f?.name || "")).length;
  if (niftiCount > MAX_SCALAR_MAPS) {
    throw new Error(`Too many scalar maps (${niftiCount}). At most ${MAX_SCALAR_MAPS} scalar maps are supported per run.`);
  }
  let rawBytes = 0;
  for (const f of files) rawBytes += f?.size ?? 0;
  if (rawBytes > MAX_TOTAL_INPUT_BYTES) {
    throw new Error(
      `Combined scalar input size (${(rawBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the ${MAX_TOTAL_INPUT_BYTES / (1024 * 1024)} MB browser limit.`,
    );
  }

  const read = await readImageFiles(files, { signal });
  signal?.throwIfAborted();
  if (read.length > MAX_SCALAR_MAPS) {
    throw new Error(`Too many scalar maps (${read.length}). At most ${MAX_SCALAR_MAPS} scalar maps are supported per run.`);
  }
  const niftis = [];
  let totalDecodedBytes = 0;
  const maxDecodedBytes = MAX_AGGREGATE_VOXELS * 4;
  for (const item of read) {
    const f = item.file ?? item;
    const decodedBytes = await assertNiftiDecodedSize(f);
    signal?.throwIfAborted();
    totalDecodedBytes += decodedBytes;
    if (totalDecodedBytes > maxDecodedBytes) {
      throw new Error(
        `Aggregate decoded scalar map size (${Math.round(totalDecodedBytes / 4).toLocaleString()} voxels) exceeds the browser memory budget (${MAX_AGGREGATE_VOXELS.toLocaleString()} voxels).`,
      );
    }
    niftis.push(f);
  }
  if (!niftis.length) throw new Error("Choose at least one valid NIfTI or DICOM scalar map.");
  return niftis;
}

async function validateTractFile(file, signal) {
  signal?.throwIfAborted();
  if (!file || !file.size) throw new Error("Choose a nonempty .trk, .tck, or tract mask NIfTI file.");
  if (!isTractogramFile(file.name)) {
    await assertNiftiDecodedSize(file);
  }
  signal?.throwIfAborted();
  return file;
}

async function validateOptionalMask(file, signal) {
  signal?.throwIfAborted();
  if (!file) return null;
  await assertNiftiDecodedSize(file);
  signal?.throwIfAborted();
  return file;
}

function beginRun(kind, externalSignal = null) {
  if (activeRun !== null) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  const id = ++runSeq;
  const controller = new AbortController();
  const onExternalAbort = () => {
    if (activeRun?.id === id) {
      cancelActiveRun();
    } else {
      controller.abort();
    }
  };
  if (externalSignal?.aborted) {
    controller.abort();
    throw new DOMException("Processing cancelled", "AbortError");
  }
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const run = {
    id,
    kind,
    controller,
    worker: null,
    reject: null,
    onCancel: null,
    cleanupExternal: () => externalSignal?.removeEventListener("abort", onExternalAbort),
  };
  activeRun = run;
  return run;
}

function cancelActiveRun() {
  exampleControl.cancel();
  const run = activeRun;
  if (!run) return;
  activeRun = null;
  run.cleanupExternal();
  run.controller.abort();
  if (run.worker) {
    run.worker.terminate();
    run.worker = null;
  }
  const reject = run.reject;
  run.reject = null;
  const onCancel = run.onCancel;
  run.onCancel = null;
  // Resynchronize uncommitted input history synchronously BEFORE re-enabling inputs
  onCancel?.();
  setBusy(false);
  progress.reset();
  updateRunEnabled();
  status(run.kind === "load" ? "Loading cancelled" : "Processing cancelled");
  if (reject) {
    reject(new DOMException("Processing cancelled", "AbortError"));
  }
}

$("cancelButton").onclick = cancelActiveRun;

// Coordinate same-turn input changes (including multi-input pageDrop & Undo replays)
// with per-slot revision guards so stale async validations never resurrect cleared slots
// and pageDrop Undo restores the complete 4-file session cleanly.
let pendingBatch = null;

function enqueueSlotUpdate(slot, files, preassignedRev = null) {
  if (activeRun?.kind === "extract") {
    status("Wait for the current extraction to finish, or cancel it.", true);
    return;
  }
  const rev = preassignedRev ?? ++slotRev[slot];
  if (rev !== slotRev[slot]) return;
  if (!pendingBatch) {
    pendingBatch = {};
    let settled = false;
    const finishPending = () => {
      if (settled) return;
      settled = true;
      endPendingInput();
    };
    beginPendingInput();
    queueMicrotask(() => {
      const batch = pendingBatch;
      pendingBatch = null;
      void applyInputBatch(batch, finishPending)
        .catch((err) => {
          if (err.name !== "AbortError") status(err.message, true);
        })
        .finally(finishPending);
    });
  }
  pendingBatch[slot] = { files, rev };
}

async function applyInputBatch(batch, finishPending = () => {}) {
  if (activeRun?.kind === "extract") {
    throw new Error("Wait for the current extraction to finish, or cancel it.");
  }

  // Split tractograms dropped alongside scalar maps into the image input
  let imageEntry = batch.image;
  let tractEntry = batch.tract;
  let tractSplitFromImage = false;
  let tractOnlyFromImage = false;
  if (imageEntry && imageEntry.files.length > 0) {
    const tracts = imageEntry.files.filter((f) => isTractogramFile(f.name));
    const others = imageEntry.files.filter((f) => !isTractogramFile(f.name));
    if (tracts.length > 0 && !tractEntry) {
      tractEntry = { files: [tracts[0]], rev: ++slotRev.tract };
      tractSplitFromImage = true;
    }
    if (others.length === 0 && tracts.length > 0) {
      tractOnlyFromImage = true;
      imageEntry = undefined;
    } else {
      imageEntry = { files: others, rev: imageEntry.rev };
    }
  }

  const hasImage = imageEntry !== undefined;
  const hasTract = tractEntry !== undefined;
  const hasStart = batch.start !== undefined;
  const hasEnvelope = batch.envelope !== undefined;
  const imageFiles = imageEntry?.files;
  const tractFiles = tractEntry?.files;

  const revs = {
    image: imageEntry?.rev ?? slotRev.image,
    tract: tractEntry?.rev ?? slotRev.tract,
    start: batch.start?.rev ?? slotRev.start,
    envelope: batch.envelope?.rev ?? slotRev.envelope,
  };

  // If replacing the primary scalar map without explicit same-turn optional mask updates
  // (i.e., not a multi-slot Undo replay), capture the existing optional mask versions so we can
  // clear stale masks with restoreWithUndo: true once the new scalar map validates.
  const hadScalarBefore = scalarFiles.length > 0;
  const sameScalarRefs = hasImage
    && imageFiles.length === scalarFiles.length
    && imageFiles.every((f, i) => f === scalarFiles[i]);
  const clearStaleStart = hasImage && imageFiles.length > 0 && hadScalarBefore && !sameScalarRefs && !hasStart && Boolean(startFile);
  const clearStaleEnvelope = hasImage && imageFiles.length > 0 && hadScalarBefore && !sameScalarRefs && !hasEnvelope && Boolean(envelopeFile);
  const startRevBefore = slotRev.start;
  const envelopeRevBefore = slotRev.envelope;

  if (hasImage && imageFiles.length > 0) {
    exampleControl.cancel();
    // If another load is active, cancel it first so Undo or a new drop takes precedence cleanly
    if (activeRun?.kind === "load") cancelActiveRun();
    const run = beginRun("load");
    let imageCommitted = false;
    let tractCommitted = false;
    let startCommitted = false;
    let envelopeCommitted = false;
    let resynced = false;
    const resyncUncommitted = () => {
      if (resynced) return;
      resynced = true;
      if (!imageCommitted && revs.image === slotRev.image) {
        emitFiles("imageInput", scalarFiles, { cancelPending: true });
      }
      if (hasTract && !tractCommitted && revs.tract === slotRev.tract) {
        emitFiles("tractInput", tractFile ? [tractFile] : [], { cancelPending: true });
      }
      if (hasStart && !startCommitted && revs.start === slotRev.start) {
        emitFiles("startInput", startFile ? [startFile] : [], { cancelPending: true });
      }
      if (hasEnvelope && !envelopeCommitted && revs.envelope === slotRev.envelope) {
        emitFiles("envelopeInput", envelopeFile ? [envelopeFile] : [], { cancelPending: true });
      }
    };
    run.onCancel = () => {
      resyncUncommitted();
      finishPending();
    };
    setBusy(true);
    progress.begin("Loading diffusion scalar map…");
    progress.setCancellable(true);
    try {
      const [validImages, validTract, validStart, validEnvelope] = await Promise.all([
        validateScalarFiles(imageFiles, run.controller.signal),
        hasTract && tractFiles[0] ? validateTractFile(tractFiles[0], run.controller.signal) : Promise.resolve(null),
        hasStart && batch.start.files[0] ? validateOptionalMask(batch.start.files[0], run.controller.signal) : Promise.resolve(null),
        hasEnvelope && batch.envelope.files[0] ? validateOptionalMask(batch.envelope.files[0], run.controller.signal) : Promise.resolve(null),
      ]);
      run.controller.signal.throwIfAborted();
      if (activeRun?.id !== run.id) return;

      if (revs.image === slotRev.image) {
        commitScalarFiles(validImages);
        imageCommitted = true;
      }
      if (hasTract && revs.tract === slotRev.tract) {
        commitTractFile(validTract, { restoreWithUndo: tractSplitFromImage });
        tractCommitted = true;
      }
      if (hasStart && revs.start === slotRev.start) {
        commitOptionalMask("start", validStart);
        startCommitted = true;
      } else if (clearStaleStart && slotRev.start === startRevBefore) {
        slotRev.start += 1;
        commitOptionalMask("start", null, { restoreWithUndo: true });
      }
      if (hasEnvelope && revs.envelope === slotRev.envelope) {
        commitOptionalMask("envelope", validEnvelope);
        envelopeCommitted = true;
      } else if (clearStaleEnvelope && slotRev.envelope === envelopeRevBefore) {
        slotRev.envelope += 1;
        commitOptionalMask("envelope", null, { restoreWithUndo: true });
      }

      clearResults({ stripOverlay: false });
      if (scalarFiles.length > 0) {
        await displayScalarAndOverlay(scalarFiles[0]);
      }
      status(tractFile ? "Ready to extract tract radiomics" : `${scalarFiles[0]?.name} loaded — choose a white-matter tract`);
    } finally {
      run.onCancel = null;
      // If loading was cancelled or rejected before committing, resync pageDrop's remembered
      // input history back to the actually committed files (guarded by revision token so newer
      // loads are never overwritten).
      resyncUncommitted();
      run.cleanupExternal();
      if (activeRun?.id === run.id) {
        activeRun = null;
        setBusy(false);
        progress.stopTimer();
        progress.setCancellable(false);
        updateRunEnabled();
      }
    }
    return;
  }

  // Handle empty image clear and/or tract/start/envelope updates with strict per-slot revision guards
  const jobs = [];
  if (hasImage && imageFiles.length === 0 && revs.image === slotRev.image) {
    commitScalarFiles([]);
    clearResults({ stripOverlay: false });
    void clearViewerVolumes();
    updateRunEnabled();
    status("Cleared diffusion scalar map");
  }
  if (hasTract) {
    if (!tractFiles[0]) {
      if (revs.tract === slotRev.tract) {
        commitTractFile(null);
        clearResults();
        updateRunEnabled();
        status("Cleared white-matter tract");
      }
    } else {
      exampleControl.cancel();
      jobs.push(
        validateTractFile(tractFiles[0]).then((valid) => {
          if (revs.tract !== slotRev.tract || activeRun?.kind === "extract") return;
          commitTractFile(valid, { restoreWithUndo: tractSplitFromImage });
          // If a tractogram-only drop arrived through imageInput, restore pageDrop's remembered
          // imageInput history to the actual loaded scalarFiles so subsequent Undo stays consistent.
          if (tractOnlyFromImage) {
            emitFiles("imageInput", scalarFiles);
          }
          clearResults();
          updateRunEnabled();
          status(`Loaded tract ${valid.name}`);
        }).catch((err) => {
          if (tractOnlyFromImage && revs.image === slotRev.image) emitFiles("imageInput", scalarFiles, { cancelPending: true });
          if (revs.tract === slotRev.tract) emitFiles("tractInput", tractFile ? [tractFile] : [], { cancelPending: true });
          throw err;
        }),
      );
    }
  }
  if (hasStart) {
    if (!batch.start.files[0]) {
      if (revs.start === slotRev.start) {
        commitOptionalMask("start", null);
        clearResults();
        status("Cleared start region mask");
      }
    } else {
      jobs.push(
        validateOptionalMask(batch.start.files[0]).then((valid) => {
          if (revs.start !== slotRev.start || activeRun?.kind === "extract") return;
          commitOptionalMask("start", valid);
          clearResults();
          status(`Loaded start region ${valid.name}`);
        }).catch((err) => {
          if (revs.start === slotRev.start) emitFiles("startInput", startFile ? [startFile] : [], { cancelPending: true });
          throw err;
        }),
      );
    }
  }
  if (hasEnvelope) {
    if (!batch.envelope.files[0]) {
      if (revs.envelope === slotRev.envelope) {
        commitOptionalMask("envelope", null);
        clearResults();
        status("Cleared tract envelope mask");
      }
    } else {
      jobs.push(
        validateOptionalMask(batch.envelope.files[0]).then((valid) => {
          if (revs.envelope !== slotRev.envelope || activeRun?.kind === "extract") return;
          commitOptionalMask("envelope", valid);
          clearResults();
          status(`Loaded tract envelope ${valid.name}`);
        }).catch((err) => {
          if (revs.envelope === slotRev.envelope) emitFiles("envelopeInput", envelopeFile ? [envelopeFile] : [], { cancelPending: true });
          throw err;
        }),
      );
    }
  }
  if (jobs.length) await Promise.all(jobs);
}

function clearOptionalMask(kind) {
  if (activeRun?.kind === "extract") return;
  slotRev[kind] += 1;
  commitOptionalMask(kind, null, { cancelPending: true });
  clearResults();
  status(kind === "start" ? "Cleared start region mask" : "Cleared tract envelope mask");
}

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  enqueueSlotUpdate("image", files);
});

$("tractInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  enqueueSlotUpdate("tract", files);
});

$("startInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  enqueueSlotUpdate("start", files);
});

$("envelopeInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  enqueueSlotUpdate("envelope", files);
});

$("clearStartBtn").addEventListener("click", () => clearOptionalMask("start"));
$("clearEnvelopeBtn").addEventListener("click", () => clearOptionalMask("envelope"));

function bindSlotDrop(element, slot, { single = false, cancelExample = false } = {}) {
  bindFileDrop(element, (filesPromise) => {
    if (activeRun?.kind === "extract") {
      status("Wait for the current extraction to finish, or cancel it.", true);
      return;
    }
    if (cancelExample) exampleControl.cancel();
    // Capture revision synchronously at drop start so explicit Clear or newer selections
    // invalidate delayed filesystem-entry resolution before it can resurrect a cleared slot.
    const dropRev = ++slotRev[slot];
    beginPendingInput();
    void filesPromise
      .then((files) => {
        if (dropRev !== slotRev[slot] || activeRun?.kind === "extract") return;
        const selected = single ? (files[0] ? [files[0]] : []) : files;
        if (selected.length > 0) {
          enqueueSlotUpdate(slot, selected, dropRev);
        }
      })
      .catch((err) => {
        if (dropRev === slotRev[slot]) status(err.message, true);
      })
      .finally(() => {
        endPendingInput();
      });
  });
}

bindSlotDrop($("dropZone"), "image", { single: false, cancelExample: true });
bindSlotDrop($("tractDrop"), "tract", { single: true, cancelExample: true });
bindSlotDrop($("startDrop"), "start", { single: true });
bindSlotDrop($("envelopeDrop"), "envelope", { single: true });

function applyExampleParameters(parameters) {
  $("numParcels").value = String(parameters?.numParcels ?? 0);
  if (parameters?.binWidth !== undefined) {
    $("binWidth").value = String(parameters.binWidth);
  }
  if (parameters?.parcellationType) {
    $("parcellationType").value = parameters.parcellationType;
  }
}

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    if (activeRun?.kind === "extract") {
      throw new Error("Wait for the current extraction to finish, or cancel it.");
    }
    beginPendingInput();
    try {
      const files = await fetchFiles();
      assertCurrent();
      if (activeRun?.kind === "extract") {
        throw new Error("Wait for the current extraction to finish, or cancel it.");
      }
      const byRole = new Map();
      example.files.forEach((meta, idx) => {
        const list = byRole.get(meta.role) ?? [];
        list.push(files[idx]);
        byRole.set(meta.role, list);
      });
      const images = byRole.get("image") ?? [];
      const tracts = byRole.get("tract") ?? [];
      const starts = byRole.get("start") ?? [];
      const envelopes = byRole.get("envelope") ?? [];

      // Stage and validate all files atomically before mutating any state or DOM
      const [validImages, validTract, validStart, validEnvelope] = await Promise.all([
        images.length ? validateScalarFiles(images, signal) : Promise.resolve([]),
        tracts.length ? validateTractFile(tracts[0], signal) : Promise.resolve(null),
        validateOptionalMask(starts[0] ?? null, signal),
        validateOptionalMask(envelopes[0] ?? null, signal),
      ]);
      assertCurrent();
      if (activeRun?.kind === "extract") {
        throw new Error("Wait for the current extraction to finish, or cancel it.");
      }
      if (activeRun?.kind === "load") cancelActiveRun();

      bumpAllSlots();
      commitOptionalMask("start", validStart);
      commitOptionalMask("envelope", validEnvelope);
      commitScalarFiles(validImages);
      commitTractFile(validTract);
      applyExampleParameters(example.parameters);
      $("optionalMasks").open = Boolean(validStart || validEnvelope);
      clearResults({ stripOverlay: false });
      if (validImages.length) {
        await displayScalarAndOverlay(validImages[0]);
        assertCurrent();
      }
      status(`Loaded example "${example.label}" — ready to extract tract radiomics`);
    } finally {
      endPendingInput();
    }
  },
});
$("exampleControl").append(exampleControl);

function readUiOptions() {
  const numParcels = Number($("numParcels").value);
  if (!Number.isInteger(numParcels) || numParcels < 0 || numParcels > 64) {
    showFieldError($("numParcels"), "Enter an integer between 0 (auto) and 64.");
    throw new Error("Parcels must be an integer between 0 and 64.");
  }
  clearFieldError($("numParcels"));

  const binWidth = Number($("binWidth").value);
  if (!Number.isFinite(binWidth) || binWidth < 0) {
    showFieldError($("binWidth"), "Enter a non-negative bin width (0 for auto).");
    throw new Error("Bin width must be 0 or a positive number.");
  }
  clearFieldError($("binWidth"));

  return {
    parcellationType: $("parcellationType").value,
    numParcels,
    binWidth,
    closeEnvelope: $("closeEnvelope").checked,
    dilateEnvelope: $("dilateEnvelope").checked,
    postprocess: $("postprocess").checked,
  };
}

async function runExtraction(optionsOverride = null, signal = null) {
  if (pendingInputCount > 0 || isPageDropPending()) {
    throw new Error("Wait for input files to finish loading before running.");
  }
  if (!scalarFiles.length || !tractFile) {
    throw new Error("Load both a diffusion scalar map and a white-matter tract before running.");
  }
  const options = optionsOverride ?? readUiOptions();
  // Enforce aggregate input limits on the main thread BEFORE allocating any ArrayBuffer
  if (scalarFiles.length > MAX_SCALAR_MAPS) {
    throw new Error(`Too many scalar maps (${scalarFiles.length}). At most ${MAX_SCALAR_MAPS} scalar maps are supported per run.`);
  }
  let totalInputBytes = (tractFile?.size ?? 0) + (envelopeFile?.size ?? 0) + (startFile?.size ?? 0);
  for (const f of scalarFiles) totalInputBytes += f?.size ?? 0;
  if (totalInputBytes > MAX_TOTAL_INPUT_BYTES) {
    throw new Error(
      `Combined input payload (${(totalInputBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the ${MAX_TOTAL_INPUT_BYTES / (1024 * 1024)} MB browser limit.`,
    );
  }
  // Invalidate any pending async slot validations and snapshot inputs atomically before starting
  bumpAllSlots();
  exampleControl.cancel();
  const snapshot = {
    scalarFiles: [...scalarFiles],
    tractFile,
    startFile,
    envelopeFile,
  };

  const run = beginRun("extract", signal);
  const runSignal = run.controller.signal;
  setBusy(true);
  progress.begin("Running RadTract parcellation and IBSI radiomics…");
  progress.setCancellable(true);
  status(`Running RadTract (${options.parcellationType})…`);

  try {
    const scalarPayloads = await Promise.all(
      snapshot.scalarFiles.map(async (f) => ({ name: f.name, buffer: await f.arrayBuffer() })),
    );
    runSignal.throwIfAborted();
    const tractBuf = await snapshot.tractFile.arrayBuffer();
    runSignal.throwIfAborted();
    const envPayload = snapshot.envelopeFile
      ? { name: snapshot.envelopeFile.name, buffer: await snapshot.envelopeFile.arrayBuffer() }
      : null;
    const startPayload = snapshot.startFile
      ? { name: snapshot.startFile.name, buffer: await snapshot.startFile.arrayBuffer() }
      : null;
    runSignal.throwIfAborted();

    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    run.worker = worker;

    const rawResult = await new Promise((resolve, reject) => {
      run.reject = reject;

      worker.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg || msg.id !== run.id) return;
        if (msg.type === "progress") {
          progress.setProgress(msg.fraction, msg.message);
          $("statusText").textContent = msg.message;
        } else if (msg.type === "result") {
          run.reject = null;
          resolve(msg.result);
        } else if (msg.type === "error") {
          run.reject = null;
          reject(new Error(msg.message));
        }
      });
      worker.addEventListener("error", (event) => {
        run.reject = null;
        reject(new Error(event.message || "RadTract worker failed."));
      });

      const transfers = [
        ...scalarPayloads.map((p) => p.buffer),
        tractBuf,
        ...(envPayload ? [envPayload.buffer] : []),
        ...(startPayload ? [startPayload.buffer] : []),
      ];
      worker.postMessage(
        {
          id: run.id,
          type: "run",
          payload: {
            scalarMaps: scalarPayloads,
            tract: { name: snapshot.tractFile.name, buffer: tractBuf },
            envelope: envPayload,
            startRegion: startPayload,
            options,
            appVersion: APP.version,
          },
        },
        transfers,
      );
    });

    runSignal.throwIfAborted();
    if (activeRun?.id !== run.id) {
      throw new DOMException("Processing cancelled", "AbortError");
    }

    // Package downloadable result files (original exact labels in parcellationNifti;
    // compact 1..K displayOverlay used for NiiVue whenever maxLabel > 255).
    const parcGzip = await gzipFile(rawResult.parcellationNifti, rawResult.parcellationName);
    runSignal.throwIfAborted();
    if (activeRun?.id !== run.id) {
      throw new DOMException("Processing cancelled", "AbortError");
    }

    const displayOverlay = rawResult.displayNifti
      ? new File([rawResult.displayNifti], "radtract_display_overlay.nii", { type: "application/octet-stream" })
      : null;

    const stem = rawResult.parcellationName.replace(/_parcellation\.nii\.gz$/i, "");
    const longCsvFile = new File([rawResult.longCsv], `${stem}_radtract_features.csv`, { type: "text/csv" });
    const wideCsvFile = new File([rawResult.wideCsv], `${stem}_radtract_wide.csv`, { type: "text/csv" });
    const jsonFile = new File([rawResult.jsonText], `${stem}_radtract_report.json`, { type: "application/json" });

    lastResult = {
      ...rawResult,
      files: {
        parcellation: parcGzip,
        displayOverlay,
        longCsv: longCsvFile,
        wideCsv: wideCsvFile,
        json: jsonFile,
      },
    };

    results.render({
      parcellation: {
        description: `Parcellated tract (${rawResult.numParcels} parcels)`,
        file: parcGzip,
      },
      longCsv: {
        description: "IBSI features — RadTract long CSV",
        file: longCsvFile,
        viewable: false,
      },
      wideCsv: {
        description: "IBSI features — parcel table CSV",
        file: wideCsvFile,
        viewable: false,
      },
      json: {
        description: "Full JSON feature & provenance report",
        file: jsonFile,
        viewable: false,
        handoffFile: null,
      },
    });
    $("outputSection").open = true;

    profileView.setResult(rawResult);
    setProfileTabEnabled(true);
    await displayScalarAndOverlay(
      snapshot.scalarFiles[0],
      displayOverlay ?? parcGzip,
      rawResult.labels,
      { compact: Boolean(displayOverlay) },
    );
    runSignal.throwIfAborted();
    results.setActive("parcellation");

    if (rawResult.svmConvergence?.unconvergedPairs > 0) {
      log.log(
        `Warning: ${rawResult.svmConvergence.unconvergedPairs}/${rawResult.svmConvergence.totalPairs} SVM-RBF pairs hit iteration cap.`,
        "warning",
      );
    }
    for (const m of rawResult.maps) {
      const globalExcluded = m.parcels.find((p) => p.parcel === "GLOBAL")?.excludedNonFiniteVoxels ?? 0;
      if (globalExcluded > 0) {
        log.log(`Excluded ${globalExcluded} non-finite voxel(s) from ${m.name} intensity statistics.`, "warning");
      }
    }

    const nFeat = rawResult.maps.reduce((s, m) => s + m.parcels.length * 105, 0);
    progress.end(`Extracted ${nFeat.toLocaleString()} radiomic features across ${rawResult.numParcels} parcels`);
    status(
      `Done: ${rawResult.numParcels} parcels (${rawResult.parcellationType}), ` +
      `${rawResult.envelopeVoxels.toLocaleString()} voxels, ${nFeat.toLocaleString()} features`,
    );

    return {
      artifacts: [
        { role: "parcellation", file: parcGzip },
        { role: "features_csv", file: longCsvFile },
        { role: "features_wide_csv", file: wideCsvFile },
        { role: "report_json", file: jsonFile },
      ],
      provenance: {
        method: `radtract-${rawResult.parcellationType}`,
        appVersion: APP.version,
        radtractVersion: "0.2.4",
        numParcels: rawResult.numParcels,
        labels: rawResult.labels,
        envelopeVoxels: rawResult.envelopeVoxels,
        maps: rawResult.maps.map((m) => ({ name: m.name, binWidth: m.binWidth })),
      },
    };
  } finally {
    run.cleanupExternal();
    if (run.worker) {
      run.worker.terminate();
      run.worker = null;
    }
    if (activeRun?.id === run.id) {
      activeRun = null;
      setBusy(false);
      progress.stopTimer();
      progress.setCancellable(false);
      updateRunEnabled();
    }
  }
}

$("runButton").addEventListener("click", () => {
  void runExtraction().catch((err) => {
    if (err.name !== "AbortError") {
      progress.reset();
      status(err.message, true);
    }
  });
});

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    analyze: async ({ inputs, parameters, signal }) => {
      if (activeRun !== null) {
        throw new Error("Wait for the current operation to finish, or cancel it.");
      }
      if (!inputs.image?.length || !inputs.tract?.length) {
        throw new Error("Provide both diffusion scalar map(s) and a white-matter tract.");
      }
      // Validate all inputs atomically before mutating state
      const [validImages, validTract, validStart, validEnvelope] = await Promise.all([
        validateScalarFiles(inputs.image, signal),
        validateTractFile(inputs.tract[0], signal),
        validateOptionalMask(inputs.start?.[0] ?? null, signal),
        validateOptionalMask(inputs.envelope?.[0] ?? null, signal),
      ]);
      signal?.throwIfAborted();
      if (activeRun !== null) {
        throw new Error("Wait for the current operation to finish, or cancel it.");
      }

      bumpAllSlots();
      commitOptionalMask("start", validStart);
      commitOptionalMask("envelope", validEnvelope);
      commitScalarFiles(validImages);
      commitTractFile(validTract);
      clearResults({ stripOverlay: false });
      await displayScalarAndOverlay(validImages[0]);
      signal?.throwIfAborted();

      const opts = {
        parcellationType: parameters?.parcellationType ?? $("parcellationType").value,
        numParcels: parameters?.numParcels ?? Number($("numParcels").value),
        binWidth: parameters?.binWidth ?? Number($("binWidth").value),
        closeEnvelope: parameters?.closeEnvelope ?? $("closeEnvelope").checked,
        dilateEnvelope: parameters?.dilateEnvelope ?? $("dilateEnvelope").checked,
        postprocess: parameters?.postprocess ?? $("postprocess").checked,
      };
      return runExtraction(opts, signal);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  cancelActiveRun();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
