import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./simcortex.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createFileField,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  ProgressManager,
  bindInfoTooltips,
  renderInfoIcon,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { APP } from "./config.js";
import { loadImage } from "./input.js";
import { computePlan } from "./compute/device";
import {
  cancelJob, deleteJob, getJob, jobDetail, jobFiles, jobOutputs,
  computeProvenance, stageSeconds, startJob, subscribe,
} from "./runs/localJobs";
import { CAMERA_PRESETS, CortexViewer, formatLocation } from "./viewer/viewer";
import { LAYOUTS, SPACE_LABELS, applyDisplay, bindDisplayControls, cloneDisplay, layoutOf, viewHint, viewResult } from "./display.js";
import { OUTPUT_GROUPS, OUTPUT_NOTES, isViewable, outputLabel } from "./outputs.js";
import examples from "../examples.json";

const $ = id => document.getElementById(id);
mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});
const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
const imageField = createFileField({
  id: "imageInput",
  kind: "image",
  text: "Drop NIfTI, MGH/MGZ or DICOM",
  label: "Choose a T1-weighted MRI or DICOM series",
});
$("imageField").replaceWith(imageField);
const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

let source;
let active;
let activeKind;
let activeDone = Promise.resolve();
let pendingFiles;
let pendingRestore = false;
let drainingFiles = false;
let viewer;
let viewerReady;
let committedViewer;
let screenshotButton;
let contextRecoveryDone = false;
let lastContrastImage;
let viewRequest = 0;
let hasOutputs = false;
let viewQueue = Promise.resolve();
let canRetry = false;

function reportError(error) {
  progress.end(error.name === "AbortError" ? "Cancelled" : error.message, { success: false });
  if (error.name !== "AbortError") {
    progress.setError(error.message);
    log.log(error.message, "error");
  }
}

function syncDownloadAll() {
  const button = $("downloadAll");
  button.disabled = !archiveFile;
  button.textContent = archiveFile ? `Download all results (ZIP, ${formatBytes(archiveFile.size)})` : "Download all results";
  button.title = archiveFile ? `${archiveFile.name}: every output, the native input MRI and provenance` : "";
}

function formatBytes(bytes) {
  return bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`;
}

function syncBusy() {
  const busy = Boolean(active || pendingFiles || pendingRestore || drainingFiles);
  imageField.disabled = busy;
  $("runButton").disabled = busy || !source;
  $("retryCpu").hidden = busy || !canRetry;
  exampleControl.setDisabled(busy);
}

function detachViewer() {
  viewRequest++;
  const pendingView = viewQueue;
  viewQueue = Promise.resolve();
  const previous = viewer;
  viewer = undefined;
  previous?.cancelPendingLoads();
  previous?.detachOverlay();
  if (previous) {
    // NiiVue can still be attaching or uploading textures on the detached canvas.
    void Promise.allSettled([viewerReady, pendingView]).then(() => previous.destroy());
  }
  viewerReady = undefined;
  if (previous) {
    const canvas = $("gl1");
    canvas.replaceWith(canvas.cloneNode(false));
  }
  $("location").textContent = "";
  $("viewHint").textContent = "";
  $("emptyState").textContent = "Drop an image anywhere, or choose an example.";
  $("emptyState").hidden = false;
  lastContrastImage = undefined;
  syncContrast();
  syncScreenshotButton();
}

function clearResults() {
  canRetry = false;
  hasOutputs = false;
  archiveFile = undefined;
  renderResults({});
  syncDownloadAll();
  $("outputSection").open = false;
  display.setAvailability({ outputs: false });
  syncLayoutTabs();
}

function makeViewer(entries, buffer, dims = source.previewDims) {
  const current = new CortexViewer($("gl1"), entries, buffer, false, dims);
  viewer = current;
  current.onLocation = location => {
    if (viewer === current && current.state.view === "slices") $("location").textContent = formatLocation(location);
  };
  current.onNotice = message => log.log(message, "warn");
  current.onContextLost = () => {
    if (viewer !== current) return;
    if (committedViewer?.viewer === current && !contextRecoveryDone) {
      contextRecoveryDone = true;
      log.log("WebGL context lost; rebuilding the viewer.", "warn");
      if (!active) progress.setText("Recovering viewer…");
      void restoreCommittedView().then(outcome => {
        if (viewer !== committedViewer?.viewer) return;
        if (!outcome.ok && !active) progress.setError("WebGL context was lost and could not be restored.");
        else if (outcome.ok && !active) progress.setText("Viewer restored");
      });
      return;
    }
    log.log("WebGL context lost.", "error");
    if (!active) progress.setError("WebGL context lost. Reload the page to restore the viewer.");
  };
  viewerReady = current.attach();
  return current;
}

let pendingViews = 0;

function syncScreenshotButton() {
  if (!screenshotButton) return;
  screenshotButton.disabled = !viewer || pendingViews > 0 || !hasViewerImage() || !viewer.space;
}

/**
 * Bring the viewer to the current display state. Requests are serialized; a request that a
 * newer one for the same viewer overtakes returns early, and the newer one does the work.
 */
function show(stateOverride) {
  const current = viewer;
  const request = ++viewRequest;
  if (!current) return Promise.resolve({ ok: true, superseded: false });
  const targetState = stateOverride ? cloneDisplay(stateOverride) : null;
  // The viewer region is busy while display updates are queued (assistive technology and
  // tests wait for it); a newer request keeps it busy until the queue drains.
  pendingViews += 1;
  $("viewer").setAttribute("aria-busy", "true");
  syncScreenshotButton();
  const sameViewer = () => viewer === current;
  const stillCurrent = () => sameViewer() && request === viewRequest;
  const ready = viewerReady;
  const run = viewQueue.then(async () => {
    try {
      await ready;
      if (!sameViewer()) return { ok: true, superseded: true };
      if (!stillCurrent()) return { ok: true, superseded: false };
      const desired = targetState ?? cloneDisplay(display.state);
      if (!await applyDisplay(current, desired, stillCurrent)) {
        return { ok: true, superseded: !sameViewer() };
      }
      syncViewerChrome(current, desired);
      if (current.space === "native" && desired.view === "slices" && !current.t1Image) showPreviewUnavailable();
      else $("emptyState").hidden = true;
      return { ok: true, superseded: false };
    } catch (error) {
      if (!sameViewer()) return { ok: true, superseded: true };
      log.log(error.message, "error");
      if (!active) progress.setError("Could not display the image or surface.");
      return { ok: false, superseded: false, error };
    }
  });
  viewQueue = run.then(() => {});
  void run.finally(() => {
    pendingViews -= 1;
    if (!pendingViews) $("viewer").removeAttribute("aria-busy");
    syncScreenshotButton();
  });
  return run;
}

/** Toolbar, info bar and contrast control for the view that is now displayed. */
function syncViewerChrome(current, state = display.state) {
  const slices = state.view === "slices";
  toolbar.setActive(layoutOf(state));
  $("viewHint").textContent = viewHint(state.view, window.matchMedia("(pointer: coarse)").matches);
  const location = current.currentLocation();
  $("location").textContent = location ? formatLocation(location) : "";
  cameraSelect.hidden = slices;
  fitButton.title = slices ? "Fit the slices to the view" : "Fit the surfaces to the view";
  fitButton.setAttribute("aria-label", fitButton.title);
  syncContrast(current, state);
}

function syncContrast(current = viewer, state = display.state) {
  const image = current?.t1Image ?? null;
  const available = Boolean(image && state.view === "slices");
  toolbar.contrast?.setAvailable(available);
  if (!available) {
    lastContrastImage = undefined;
    return;
  }
  const changed = image !== lastContrastImage;
  lastContrastImage = image;
  toolbar.contrast?.sync(changed ? { recalculateDomain: true } : undefined);
}

function syncLayoutTabs() {
  for (const tab of toolbar.viewTabs.querySelectorAll(".nd-view-tab")) {
    tab.disabled = tab.dataset.view === "render" && !hasOutputs;
  }
  toolbar.setActive(layoutOf(display.state));
}

function committedShow() {
  if (viewer && viewer === committedViewer?.viewer) void show();
}

function restoreCommittedView() {
  if (!committedViewer) {
    detachViewer();
    if (source) showPreviewUnavailable();
    return Promise.resolve({ ok: true, superseded: false });
  }
  const { entries, buffer, dims } = committedViewer;
  detachViewer();
  committedViewer.viewer = makeViewer(entries, buffer, dims);
  return show();
}

// The coordinate space is a viewer-wide choice, so it sits in the viewer toolbar (after reconstruction).
const spaceSelect = document.createElement("select");
spaceSelect.id = "spaceSelect";
spaceSelect.setAttribute("aria-label", "Coordinate space");
spaceSelect.title = "Native: your MRI with native surfaces. MNI152: template space, with the segmentation.";
spaceSelect.hidden = true;
for (const [value, label] of Object.entries(SPACE_LABELS)) spaceSelect.append(new Option(`${label} space`, value));
const display = bindDisplayControls($("controls"), { onChange: committedShow, spaceSelect });
bindInfoTooltips($("controls"));

const cameraSelect = document.createElement("select");
cameraSelect.id = "cameraPreset";
cameraSelect.setAttribute("aria-label", "Look at the surfaces from");
cameraSelect.title = "Look at the surfaces from a standard direction";
cameraSelect.hidden = true;
cameraSelect.append(new Option("View from…", ""));
for (const preset of Object.keys(CAMERA_PRESETS)) {
  cameraSelect.append(new Option(preset[0].toUpperCase() + preset.slice(1), preset));
}
cameraSelect.addEventListener("change", () => {
  if (cameraSelect.value && viewer && display.state.view === "surfaces") viewer.setCamera(cameraSelect.value);
  cameraSelect.value = "";
});
const fitButton = document.createElement("button");
fitButton.id = "fitView";
fitButton.type = "button";
fitButton.className = "nd-btn nd-btn-secondary nd-btn-sm";
fitButton.textContent = "Fit";
fitButton.title = "Fit the slices to the view";
fitButton.setAttribute("aria-label", fitButton.title);
fitButton.addEventListener("click", () => viewer?.resetView());

const toolbar = createViewerToolbar({
  views: LAYOUTS.map(layout => ({
    id: layout.id,
    label: layout.label,
    active: layout.id === "all",
    disabled: layout.id === "render",
    onClick: () => {
      const surfaces = layout.id === "render";
      if (surfaces && !hasOutputs) return;
      // A staged (not yet committed) viewer ignores layout changes; with no viewer the
      // chosen 2-D layout is kept for the next MRI.
      if (viewer && viewer !== committedViewer?.viewer) return;
      display.set({ ...display.state, view: surfaces ? "surfaces" : "slices", plane: surfaces ? display.state.plane : layout.id });
      if (viewer) void show();
      else syncLayoutTabs();
    },
  })),
  viewsLabel: "Layout",
  contrast: () => viewer?.niivue ?? null,
  contrastOptions: {
    filter: volume => Boolean(viewer?.isT1Image(volume)),
    label: () => "T1-weighted MRI",
  },
  overlay: false,
  colormap: false,
  download: false,
  screenshotLabel: "Screenshot",
  screenshotAriaLabel: "Save a screenshot of the viewer as PNG",
  actions: [spaceSelect, cameraSelect, fitButton],
});
toolbar.addEventListener("nd-screenshot", () => {
  if (!viewer || pendingViews > 0 || !hasViewerImage() || !viewer.space) return;
  const space = viewer.space;
  const { view, plane } = viewer.state;
  void viewer.screenshot(`simcortex-${space}-${view === "surfaces" ? "3d" : plane}.png`).catch(error => log.log(error.message, "error"));
});
$("viewer").prepend(toolbar);
screenshotButton = toolbar.control("screenshotViewer");
syncScreenshotButton();

function hasViewerImage() {
  return $("emptyState").hidden;
}

let archiveFile;
$("downloadAll").addEventListener("click", () => {
  if (archiveFile) downloadFile(archiveFile);
});

function onViewResult(_key, result) {
  if (!viewer || viewer !== committedViewer?.viewer) return;
  display.set(viewResult(display.state, result.entry));
  void show();
}

/** Individual outputs, grouped by space; the archive is the Download all button. */
function renderResults(rows) {
  const container = $("resultList");
  container.replaceChildren();
  const present = OUTPUT_GROUPS.map(group => ({ ...group, keys: group.keys.filter(key => rows[key]) }))
    .filter(group => group.keys.length);
  if (!present.length) {
    const empty = document.createElement("p");
    empty.className = "nd-empty-state";
    empty.textContent = "No results yet";
    container.append(empty);
    return;
  }
  for (const group of present) {
    const section = document.createElement("div");
    section.setAttribute("role", "group");
    section.setAttribute("aria-label", group.title);
    const title = document.createElement("p");
    title.className = "nd-hint";
    title.textContent = group.title;
    const list = createResultList({ element: document.createElement("div"), onView: onViewResult, onDownload: (_key, result) => downloadFile(result.file) });
    section.append(title, list);
    container.append(section);
    list.render(Object.fromEntries(group.keys.map(key => [key, rows[key]])), group.keys);
    for (const row of list.querySelectorAll(".nd-volume-toggle")) {
      const { entry, file } = rows[row.dataset.stage];
      const name = outputLabel(entry);
      const explanation = OUTPUT_NOTES[entry.key];
      const label = row.querySelector(".nd-stage-label");
      if (label) label.title = file.name;
      row.querySelector(".nd-download-btn")?.setAttribute("aria-label", `Download ${name}`);
      row.querySelector(".nd-view-btn")?.setAttribute("aria-label", `View ${name}`);
      if (explanation) {
        const info = renderInfoIcon(explanation, { label: `About the ${name.toLowerCase()}`, button: true });
        label.after(info);
      }
    }
    bindInfoTooltips(section);
  }
}

function syncInputFiles(files) {
  imageField.input.dispatchEvent(new CustomEvent("nd-files", {
    bubbles: true,
    detail: { files },
  }));
}

function finishLoad(displayed) {
  progress.end("MRI loaded", { success: false });
  if (!displayed) {
    progress.setError("MRI loaded, but could not display the image preview.");
  }
}

async function selectInput(files, signal, assertCurrent) {
  const selected = await runAbortable(signal, () => files, () => {});
  const input = await loadImage(selected, signal);
  signal.throwIfAborted();
  assertCurrent?.();
  const entries = input.preview ? [{ key: "t1w_native", filename: "native_preview.nii" }] : [];
  const buffer = () => Promise.resolve(input.preview);
  const previousDisplay = cloneDisplay(display.state);
  const stagedDisplay = { ...cloneDisplay(previousDisplay), space: "native", view: "slices" };
  let stagedViewer;
  let outcome;
  display.setStaging(true);
  try {
    detachViewer();
    display.set(stagedDisplay);
    if (input.preview) {
      stagedViewer = makeViewer(entries, buffer, input.previewDims);
      outcome = await runAbortable(signal, () => show(stagedDisplay), () => {});
    }
    signal.throwIfAborted();
    assertCurrent?.();
  } catch (error) {
    display.set(previousDisplay);
    if (pendingFiles || pendingRestore) detachViewer();
    else void restoreCommittedView();
    throw error;
  } finally {
    display.setStaging(false);
  }
  source = input;
  clearResults();
  display.setAvailability({ input: true });
  contextRecoveryDone = false;
  committedViewer = stagedViewer ? { viewer: stagedViewer, entries, buffer, dims: input.previewDims } : undefined;
  if (input.previewError) log.log(input.previewError, "warn");
  const displayed = Boolean(outcome?.ok && !outcome.superseded && stagedViewer?.t1Image);
  if (!displayed) showPreviewUnavailable();
  if (input.resampled) {
    log.log("The preview uses a bounded axis-aligned grid in scanner space. Processing and downloads use the original file.");
  }
  $("fileInfo").textContent = input.file.name;
  $("fileInfo").hidden = false;
  imageField.setHasFiles(true);
  syncInputFiles([input.file]);
  return { displayed };
}

function showPreviewUnavailable() {
  $("emptyState").textContent = hasOutputs
    ? "Native MRI preview unavailable. View MNI152 slices or the 3D surfaces."
    : "MRI preview unavailable. The selected MRI can still be reconstructed.";
  $("emptyState").hidden = false;
  syncScreenshotButton();
}

function showInput() {
  detachViewer();
  if (!source.preview) {
    committedViewer = undefined;
    showPreviewUnavailable();
    return Promise.resolve({ ok: false, superseded: false });
  }
  const entries = [{ key: "t1w_native", filename: "native_preview.nii" }];
  const buffer = () => Promise.resolve(source.preview);
  const current = makeViewer(entries, buffer, source.previewDims);
  committedViewer = { viewer: current, entries, buffer, dims: source.previewDims };
  return show();
}

const exampleControl = createExampleSelector({
  examples,
  scope: $("controls"),
  onStatus(message, error) {
    if (error) progress.setError(message);
    else if (active) progress.setText(message);
  },
  onLoad: async (_example, { fetchFiles, signal, setMessage, assertCurrent }) => {
    try {
      await task("Loading example…", signal, async signal => {
        const { displayed } = await selectInput(fetchFiles(), signal, assertCurrent);
        setMessage(displayed ? "MRI loaded" : "MRI loaded (preview unavailable)", { inline: false });
        finishLoad(displayed);
      }, "load");
    } catch (error) {
      if (source && !pendingFiles && !pendingRestore) syncInputFiles([source.file]);
      throw error;
    }
  },
});
$("exampleControl").append(exampleControl);

async function task(message, parentSignal, execute, kind = "run") {
  if (active) throw new Error("Cancel the current operation before starting another.");
  parentSignal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(parentSignal.reason);
  parentSignal?.addEventListener("abort", abort, { once: true });
  let settleDone;
  activeDone = new Promise(resolve => { settleDone = resolve; });
  active = controller;
  activeKind = kind;
  syncBusy();
  progress.begin(message);
  try {
    return await execute(controller.signal);
  } catch (error) {
    const failure = controller.signal.aborted ? controller.signal.reason : error;
    reportError(failure);
    throw failure;
  } finally {
    parentSignal?.removeEventListener("abort", abort);
    active = undefined;
    activeKind = undefined;
    syncBusy();
    settleDone();
  }
}

function isCommittedFile(files) {
  // Strict File identity guarantees the Undo replay is the exact committed object;
  // any distinct or cloned File falls back to normal loading rather than risking a metadata collision.
  return Boolean(files.length === 1 && source && files[0] === source.file);
}

async function drainPendingFiles() {
  if (drainingFiles) return;
  drainingFiles = true;
  syncBusy();
  try {
    while (pendingFiles || pendingRestore) {
      if (active && activeKind === "load") {
        active.abort();
        exampleControl.cancel();
        await activeDone;
        continue;
      }
      if (pendingRestore) {
        pendingRestore = false;
        let outcome = { ok: true, superseded: false };
        if (committedViewer && viewer !== committedViewer.viewer) {
          progress.setText("Restoring MRI…");
          outcome = await restoreCommittedView();
        }
        if (pendingFiles || pendingRestore || active) continue;
        if (source) syncInputFiles([source.file]);
        const displayed = outcome.ok && Boolean(viewer?.t1Image);
        if (!displayed) showPreviewUnavailable();
        finishLoad(displayed);
        continue;
      }
      const files = pendingFiles;
      pendingFiles = undefined;
      await task("Loading MRI…", null, async signal => {
        const { displayed } = await selectInput(files, signal);
        finishLoad(displayed);
      }, "load").catch(() => {
        if (!pendingFiles && !pendingRestore) {
          syncInputFiles(source ? [source.file] : []);
          if (committedViewer && viewer !== committedViewer.viewer) {
            void restoreCommittedView();
          }
        }
      });
    }
  } finally {
    drainingFiles = false;
    syncBusy();
  }
}

function queueInputFiles(files) {
  pendingRestore = false;
  pendingFiles = files;
  syncBusy();
  if (active && activeKind === "load") {
    active.abort();
    exampleControl.cancel();
  }
  void drainPendingFiles();
}

let replacingDuringLoad = false;
imageField.input.addEventListener("nd-replace", () => {
  replacingDuringLoad = imageField.disabled && (activeKind === "load" || drainingFiles);
});
imageField.input.addEventListener("change", () => {
  if (!replacingDuringLoad) return;
  replacingDuringLoad = false;
  const files = Array.from(imageField.input.files || []);
  imageField.input.value = "";
  if (!files.length) return;
  if (isCommittedFile(files)) {
    pendingFiles = undefined;
    pendingRestore = true;
    syncBusy();
    active?.abort();
    exampleControl.cancel();
    void drainPendingFiles();
    return;
  }
  queueInputFiles(Promise.resolve(files));
});
imageField.onFiles(files => {
  queueInputFiles(files);
});
$("cancelButton").onclick = () => {
  pendingFiles = undefined;
  pendingRestore = false;
  active?.abort();
  exampleControl.cancel();
  syncBusy();
};

function awaitJob(id, signal, publish) {
  return new Promise((resolve, reject) => {
    let lastMessage;
    const update = () => {
      const job = getJob(id);
      if (job.state !== "running") {
        unsubscribe();
        signal.removeEventListener("abort", abort);
        if (signal.aborted) reject(signal.reason);
        else if (job.error) reject(Object.assign(new Error(job.error.message), { code: job.error.code }));
        else resolve(job);
        return;
      }
      const message = job.stages.find(stage => stage.state === "running")?.label || lastMessage || "Preparing";
      progress.setProgress(job.progress, message);
      publish?.({ message, value: job.progress });
      if (message !== lastMessage) log.log(message);
      lastMessage = message;
    };
    const abort = () => cancelJob(id);
    const unsubscribe = subscribe(id, update);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else update();
  });
}

function mediaType(entry) {
  return entry.filename.endsWith(".nii.gz") && entry.space === "MNI152" ? "application/gzip"
    : entry.kind === "archive" ? "application/zip"
    : entry.kind === "provenance" ? "application/json"
    : entry.kind === "transform" ? "text/plain"
    : "application/octet-stream";
}

async function reconstruct(signal, forceCpu, publish) {
  if (!source) throw new Error("Load a T1-weighted MRI first.");
  const hadOutputs = hasOutputs;
  clearResults();
  if (hadOutputs) showInput();
  const { file } = source;
  const plan = forceCpu ? undefined : await runAbortable(signal, computePlan, () => {});
  const prediction = plan ? { prediction: plan.prediction, reason: plan.reason } : undefined;
  signal.throwIfAborted();
  const id = await startJob({ file, signal, forceCpu, prediction, mode: "full" });
  try {
    const job = await awaitJob(id, signal, publish);
    signal.throwIfAborted();
    const outputs = jobOutputs(id);
    const artifacts = jobFiles(id).map((entry, index) => ({
      entry: outputs[index],
      file: new File([entry.data], entry.filename, { type: mediaType(entry) }),
    }));
    const byKey = Object.fromEntries(artifacts.map(({ entry, file }) => [entry.key, file]));
    const { preview, previewDims } = source;
    const canPreviewNative = Boolean(preview && (!viewer || viewer.fitsTexture("native", "t1")));
    const rows = Object.fromEntries(artifacts.map(({ entry, file }) => [entry.key, {
      entry, file, description: outputLabel(entry), viewable: isViewable(entry) && (entry.key !== "t1w_native" || canPreviewNative),
    }]));
    const viewerOutputs = outputs.filter(entry => canPreviewNative || entry.key !== "t1w_native").map(entry => (
      entry.key === "t1w_native" ? { ...entry, filename: "native_preview.nii" } : entry
    ));
    const outputBuffer = key => (
      key === "t1w_native" ? Promise.resolve(preview) : byKey[key].arrayBuffer()
    );
    detachViewer();
    const outputViewer = makeViewer(viewerOutputs, outputBuffer, previewDims);
    contextRecoveryDone = false;
    committedViewer = { viewer: outputViewer, entries: viewerOutputs, buffer: outputBuffer, dims: previewDims };
    hasOutputs = true;
    const compute = computeProvenance(jobDetail(id));
    archiveFile = byKey.archive;
    renderResults(rows);
    syncDownloadAll();
    display.setAvailability({ outputs: true });
    // Open on the scientific check: the input MRI with its native-space contours.
    display.set({ ...display.state, space: canPreviewNative ? "native" : "MNI152", view: "slices" });
    syncLayoutTabs();
    // Beside the viewer, show the display controls; on a stacked (phone) layout keep them
    // collapsed so the viewer is not pushed further down.
    const stacked = window.matchMedia("(max-width: 780px)").matches;
    $("displaySection").open = !stacked;
    // The input is done with; collapsing it brings Display and Output up (a drop still loads a new MRI).
    if (!stacked) $("inputSection").open = false;
    $("outputSection").open = true;
    progress.end("Reconstruction ready");
    log.log(`Backend: ${compute?.backend ?? "unknown"}`);
    void show();
    return {
      artifacts: artifacts.map(({ entry, file }) => ({ role: entry.key, file })),
      provenance: { method: "SimCortex", scientificVersion: "2.0.0", compute, stageSeconds: stageSeconds(job) },
    };
  } catch (error) {
    canRetry = !forceCpu && error.code === "gpu_lost";
    throw error;
  } finally {
    deleteJob(id);
  }
}

const run = forceCpu => void task("Preparing reconstruction…", null, signal => reconstruct(signal, forceCpu)).catch(() => {});
$("runButton").onclick = () => run(false);
$("retryCpu").onclick = () => run(true);

registerAppAutomation({
  app: APP.id,
  operations: {
    reconstruct: ({ inputs, signal, parameters, progress: publish }) => task("Loading MRI…", signal, async signal => {
      await selectInput(inputs.image, signal);
      return reconstruct(signal, parameters.forceCpu, publish);
    }),
  },
});

window.addEventListener("pagehide", event => {
  pendingFiles = undefined;
  pendingRestore = false;
  active?.abort();
  if (event.persisted) return;
  exampleControl.destroy();
  committedViewer = undefined;
  clearResults();
  detachViewer();
});
