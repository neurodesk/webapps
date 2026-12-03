import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createFileField,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { APP } from "./config.js";
import { loadImage } from "./input.js";
import { computePlan } from "./compute/device";
import {
  cancelJob, deleteJob, getJob, jobDetail, jobFiles, jobOutputs,
  computeProvenance, stageSeconds, startJob, subscribe,
} from "./runs/localJobs";
import { CortexViewer, SURFACES, formatLocation } from "./viewer/viewer";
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
let viewer;
let viewerReady;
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

function setBusy(busy) {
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
  $("emptyState").hidden = false;
}

function clearResults() {
  canRetry = false;
  hasOutputs = false;
  results.render();
  $("outputSection").open = false;
}

function makeViewer(entries, buffer) {
  const current = new CortexViewer($("gl1"), entries, buffer, false, source.dims);
  viewer = current;
  current.onLocation = location => {
    if (viewer === current) $("location").textContent = formatLocation(location);
  };
  current.onNotice = message => log.log(message, "warn");
  viewerReady = current.attach();
  return current;
}

function show(space, view, key) {
  const current = viewer;
  const request = ++viewRequest;
  if (!current) return Promise.resolve();
  const stillCurrent = () => viewer === current && request === viewRequest;
  const ready = viewerReady;
  viewQueue = viewQueue.then(async () => {
    try {
      await ready;
      if (!stillCurrent()) return;
      const switchedSpace = current.space !== space;
      if (switchedSpace) {
        await current.showSpace(space);
        if (!stillCurrent()) return;
      }
      if (current.layersAvailable(space).includes("t1")) {
        await current.setVolume("t1", { visible: true });
        if (!stillCurrent()) return;
      }
      for (const sid of SURFACES) {
        current.setSurface(sid, { visible: view === "surfaces" && (!key || key.startsWith(sid)) });
      }
      await current.setVolume("seg9", { visible: key === "seg9" });
      if (!stillCurrent()) return;
      await current.setVolume("ribbon", { visible: key === "ribbon_prob" });
      if (!stillCurrent()) return;
      current.setView(view);
      toolbar.setActive(view);
      if (!switchedSpace || view === "surfaces") current.fit();
      $("emptyState").hidden = true;
    } catch (error) {
      if (!stillCurrent()) return;
      log.log(error.message, "error");
      if (!active) progress.setError("Could not display the image or surface.");
    }
  });
  return viewQueue;
}

const toolbar = createViewerToolbar({
  views: [
    { id: "slices", label: "MRI", active: true, onClick: () => void show(hasOutputs ? "MNI152" : "native", "slices") },
    { id: "surfaces", label: "Surfaces", onClick: () => { if (hasOutputs) void show("MNI152", "surfaces"); } },
  ],
  window: false, overlay: false, colormap: false, download: false, screenshot: false,
});
$("viewer").prepend(toolbar);

const results = createResultList({
  element: $("resultList"),
  onView: (_key, result) => {
    const { entry } = result;
    void show(entry.space, entry.kind === "surface" ? "surfaces" : "slices", entry.key);
  },
  onDownload: (_key, result) => downloadFile(result.file),
});

function syncInputFiles(files) {
  imageField.input.dispatchEvent(new CustomEvent("nd-files", {
    bubbles: true,
    detail: { files },
  }));
}

async function selectInput(files, signal, assertCurrent) {
  const selected = await runAbortable(signal, () => files, () => {});
  const input = await loadImage(selected, signal);
  signal.throwIfAborted();
  assertCurrent?.();
  clearResults();
  source = input;
  await showInput();
  $("fileInfo").textContent = input.file.name;
  $("fileInfo").hidden = false;
  imageField.setHasFiles(true);
  syncInputFiles([input.file]);
}

function showInput() {
  detachViewer();
  const { preview } = source;
  makeViewer([{ key: "t1w_native", filename: "native_preview.nii" }], () => Promise.resolve(preview.slice(0)));
  return show("native", "slices");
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
        await selectInput(fetchFiles(), signal, assertCurrent);
        progress.end("MRI loaded", { success: false });
        setMessage("MRI loaded", { inline: false });
      });
    } catch (error) {
      if (source) syncInputFiles([source.file]);
      throw error;
    }
  },
});
$("exampleControl").append(exampleControl);

async function task(message, parentSignal, execute) {
  if (active) throw new Error("Cancel the current operation before starting another.");
  parentSignal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(parentSignal.reason);
  parentSignal?.addEventListener("abort", abort, { once: true });
  active = controller;
  setBusy(true);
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
    setBusy(false);
  }
}

imageField.onFiles(files => {
  void task("Loading MRI…", null, async signal => {
    await selectInput(files, signal);
    progress.end("MRI loaded", { success: false });
  }).catch(() => {
    syncInputFiles(source ? [source.file] : []);
  });
});
$("cancelButton").onclick = () => {
  active?.abort();
  exampleControl.cancel();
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
  if (hasOutputs) showInput();
  clearResults();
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
    const rows = Object.fromEntries(artifacts.map(({ entry, file }) => [entry.key, {
      entry, file, description: entry.label, viewable: entry.kind === "volume" || (entry.kind === "surface" && !entry.postprocessed),
    }]));
    const viewerOutputs = outputs.map(entry => (
      entry.key === "t1w_native" ? { ...entry, filename: "native_preview.nii" } : entry
    ));
    detachViewer();
    makeViewer(viewerOutputs, key => (
      key === "t1w_native" ? Promise.resolve(source.preview.slice(0)) : byKey[key].arrayBuffer()
    ));
    hasOutputs = true;
    const compute = computeProvenance(jobDetail(id));
    results.render(rows);
    $("outputSection").open = true;
    progress.end("Reconstruction ready");
    log.log(`Backend: ${compute?.backend ?? "unknown"}`);
    void show("MNI152", "surfaces");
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
  active?.abort();
  if (event.persisted) return;
  exampleControl.destroy();
  clearResults();
  detachViewer();
});
