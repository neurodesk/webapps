// InstanSeg in the browser: bounded 2D RGB brightfield histology in, calibrated 16/32-bit instance
// label TIFF and per-nucleus morphometry CSV out.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  createConsole,
  createInfoDialog,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { DEFAULTS } from "@neurodesk/instanseg";
import { DEFAULT_MODEL_ID } from "@neurodesk/instanseg/models";
import { readBrightfieldImage, stemName, writeLabelsTiff } from "@neurodesk/instanseg/image-io";
import { nucleiCsv } from "@neurodesk/instanseg/results";
import { niftiFile, rgbaNiftiFile } from "@neurodesk/microscopy-core/niivue";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import { APP, displayLabels, labelColormap, normalizeSettings, outputName } from "./config.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

let display = "filled";
let overlayOpacity = 0.55;
let input = null; // { file, width, height, format, rgbChw, planes, pixelSize }
let outputs = {};
let lastLabels = null; // { data: Int32Array, count: number, width, height, pixelSize }
let job = null;

const toolbar = createViewerToolbar({
  views: [
    { id: "filled", label: "Filled", active: true },
    { id: "outlines", label: "Outlines" },
    { id: "image", label: "Image" },
  ],
  viewsLabel: "Labels",
  contrast: true,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: false,
});
toolbar.control("overlayOpacity").value = String(overlayOpacity);
toolbar.control("overlayOpacityValue").textContent = `${Math.round(overlayOpacity * 100)}%`;

const log = createConsole({ id: "technicalLog", resizable: true });
const info = createInfoDialog();

const viewer = new NiiVue({ isDragDropEnabled: false });
const nv = createNiivueController({
  viewer,
  initialLayout: SLICE_TYPE.AXIAL,
  crosshairWidth: 0,
  onAttach: (v) => { toolbar.contrast?.attach(v); },
});

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  toolbar,
  log,
  info,
  aboutBtnId: null,
  examples,
  exampleOptions: {
    scope: $("inputSection"),
    onStatus: (message, error) => status(message, error),
    onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
      const fetched = await fetchFiles();
      assertCurrent();
      await load(fetched, signal);
      assertCurrent();
    },
  },
  resultsOptions: {
    onView: (stage) => {
      if (job?.kind === "running") return;
      if (stage === "labels") {
        display = display === "image" ? "filled" : "image";
        toolbar.setActive(display);
        void nv.enqueue(() => nv.applyLabelDisplay(1, { display, opacity: overlayOpacity }))
          .catch((error) => log.log(error.message, "error"));
      }
    },
  },
  primaryInputId: "imageInput",
  dropZoneId: "dropZone",
  onPrimaryFiles: async (filesPromise) => {
    if (job) {
      log.log("Wait for the current operation to finish or cancel it before loading another image.", "warn");
      return;
    }
    const chosen = await filesPromise;
    await load(Array.from(chosen));
  },
  onCancel: () => {
    cancelJob();
    return true;
  },
  onPageHide: () => cancelJob(),
});
const { progress, results, status, exampleControl } = shell;

function refreshControls() {
  const busy = job !== null;
  exampleControl.setDisabled(busy);
  for (const id of ["imageInput", "pixelSize", "seedThreshold", "maskThreshold", "overlapThreshold", "tileSize", "backend", "resetSettings"]) {
    $(id).disabled = busy;
  }
  results.inert = job?.kind === "running";
  $("runButton").disabled = busy || !input;
}

function beginJob(kind, message) {
  const controller = new AbortController();
  job = { kind, controller };
  progress.begin(message);
  if (kind === "running") progress.setCancellable(true);
  status(message);
  refreshControls();
  return job;
}

function endJob(current, message, { success = true, error = false } = {}) {
  if (job !== current) return false;
  job = null;
  progress.end(message, { success });
  progress.setCancellable(false);
  status(message, error);
  refreshControls();
  return true;
}

function spacingFor(image, pixelSize) {
  const um = pixelSize || image.pixelSize;
  const mm = um && um > 0 ? um * 1e-3 : 1;
  return [mm, mm, 1];
}

function show() {
  const snapInput = input;
  const snapLabels = lastLabels;
  return nv.enqueue(async (isCurrent) => {
    if (!snapInput) return;
    try {
      const spacing = spacingFor(snapInput, snapLabels?.pixelSize);
      const layers = [{ url: rgbaNiftiFile(snapInput, snapInput.planes, "image.nii", spacing, { scaleUnitInterval: true }), name: "image.nii" }];
      if (snapLabels) {
        layers.push({
          url: niftiFile(snapInput, displayLabels(snapLabels.data), "labels.nii", 1, spacing),
          name: "labels.nii",
          opacity: display === "image" ? 0 : overlayOpacity,
        });
      }
      await nv.loadWithLabels(layers, {
        colormap: snapLabels ? labelColormap(snapLabels.count) : null,
        display,
        opacity: overlayOpacity,
      });
      if (isCurrent()) $("viewerNotice").hidden = true;
    } catch (error) {
      if (!isCurrent()) return;
      $("viewerNotice").hidden = false;
      $("viewerNotice").textContent = `Visualization unavailable. ${error.message}. Downloads remain available.`;
      log.log(error.message, "error");
    }
  });
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  display = detail.value;
  void nv.enqueue(() => nv.applyLabelDisplay(1, { display, opacity: overlayOpacity }))
    .catch((error) => log.log(error.message, "error"));
});
toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  overlayOpacity = detail.value;
  void nv.enqueue(() => nv.applyLabelDisplay(1, { display, opacity: overlayOpacity }))
    .catch((error) => log.log(error.message, "error"));
});

function clearOutputs() {
  shell.clearOutputs(() => {
    lastLabels = null;
    outputs = {};
  });
}

async function load(chosen, signal) {
  if (job) throw new Error("Wait for the current operation to finish or cancel it, then retry.");
  const current = beginJob("loading", "Reading microscopy image…");
  const abort = () => current.controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    if (chosen.length !== 1) throw new Error("Choose one 2D RGB TIFF, OME-TIFF or PNG image.");
    const [file] = chosen;
    const buffer = await file.arrayBuffer();
    current.controller.signal.throwIfAborted();
    const parsed = await readBrightfieldImage(file.name, buffer);
    current.controller.signal.throwIfAborted();
    input = { file, ...parsed };
    syncInputFiles("imageInput", [file]);
    $("dropZone").classList.add("has-files");
    $("fileInfo").hidden = false;
    const calText = parsed.pixelSize ? ` · ${parsed.pixelSize.toFixed(3)} µm/px` : "";
    $("fileInfo").textContent = `${file.name} · ${parsed.width} × ${parsed.height} · ${parsed.format}${calText}`;
    $("pixelSize").placeholder = parsed.pixelSize ? `Metadata (${parsed.pixelSize.toFixed(3)} µm)` : "Auto (0.50 µm)";
    $("emptyState").hidden = true;
    clearOutputs();
    endJob(current, `${file.name} loaded`);
    await show();
  } catch (error) {
    const cancelled = error.name === "AbortError";
    endJob(current, cancelled ? "Loading cancelled" : error.message, { success: false, error: !cancelled });
    if (signal) throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

$("resetSettings").addEventListener("click", () => {
  $("pixelSize").value = "";
  $("seedThreshold").value = String(DEFAULTS.seedThreshold);
  $("maskThreshold").value = String(DEFAULTS.maskThreshold);
  $("overlapThreshold").value = String(DEFAULTS.overlapThreshold);
  $("tileSize").value = String(DEFAULTS.tileSize);
  $("backend").value = "auto";
});

function readFormSettings() {
  return normalizeSettings(
    {
      pixelSize: $("pixelSize").value.trim(),
      seedThreshold: $("seedThreshold").value,
      maskThreshold: $("maskThreshold").value,
      overlapThreshold: $("overlapThreshold").value,
      tileSize: $("tileSize").value,
      backend: $("backend").value,
    },
    input?.pixelSize ?? null,
  );
}

async function segment(onProgress = () => {}) {
  if (!input || job) throw new Error("Load a 2D RGB brightfield image and wait for the current step to finish.");
  const settings = readFormSettings();
  clearOutputs();
  const current = beginJob("running", "Starting InstanSeg segmentation…");
  const snapInput = input;
  const stem = stemName(snapInput.file.name);
  log.log(`InstanSeg ${DEFAULT_MODEL_ID} on ${snapInput.file.name} (${snapInput.width} × ${snapInput.height})`);
  try {
    const copy = snapInput.rgbChw.slice();
    const data = await runWorker(
      () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
      {
        rgbChw: copy,
        width: snapInput.width,
        height: snapInput.height,
        modelId: DEFAULT_MODEL_ID,
        settings,
      },
      {
        signal: current.controller.signal,
        transfer: [copy.buffer],
        onProgress: (msg) => {
          progress.setProgress(msg.value, msg.message);
          onProgress({ message: msg.message, value: msg.value });
        },
        onLog: (message) => log.log(message),
        errorMessage: "The InstanSeg worker failed. Reload the page and try again.",
        unreadableMessage: "The InstanSeg worker returned an unreadable message.",
      },
    );
    if (job !== current) return null;
    const tiffBytes = writeLabelsTiff(data.labels, data.width, data.height, settings.pixelSize);
    const labelFile = new File([tiffBytes], outputName(stem, "labels.tif"), { type: "image/tiff" });
    const csvText = nucleiCsv(data.nuclei);
    const tableFile = new File([csvText], outputName(stem, "nuclei.csv"), { type: "text/csv" });
    if (job !== current) return null;

    lastLabels = {
      data: data.labels,
      count: data.nuclei.length,
      width: data.width,
      height: data.height,
      pixelSize: settings.pixelSize,
    };
    outputs = {
      labels: { description: `Nuclei labels (${data.nuclei.length})`, file: labelFile },
      table: { description: "Nuclei morphometry (CSV)", file: tableFile, viewable: false },
    };
    results.render(outputs);
    $("outputSection").open = true;
    if (display === "image") {
      display = "filled";
      toolbar.setActive("filled");
    }
    log.log(`Detected ${data.nuclei.length} nuclei in ${data.provenance.seconds} s (${data.provenance.backend}, ${data.provenance.tiles} ${data.provenance.tiles === 1 ? "tile" : "tiles"})`);
    log.log(`Run: ${JSON.stringify(data.provenance)}`);

    const areas = data.nuclei.map((n) => n.areaUm2 ?? n.areaPx);
    const medianArea = areas.length ? [...areas].sort((a, b) => a - b)[Math.floor(areas.length / 2)] : 0;
    const areaUnit = settings.pixelSize ? `${medianArea.toFixed(1)} µm²` : `${Math.round(medianArea)} px`;
    const summary = data.nuclei.length
      ? `Segmented ${data.nuclei.length} ${data.nuclei.length === 1 ? "nucleus" : "nuclei"} · median area ${areaUnit}`
      : "Segmentation complete · 0 nuclei detected";

    endJob(current, summary);
    await show();
    return {
      artifacts: [
        { role: "labels", file: labelFile },
        { role: "table", file: tableFile },
      ],
      measurements: {
        nucleiCount: data.nuclei.length,
        medianAreaPx: data.nuclei.length ? [...data.nuclei].sort((a, b) => a.areaPx - b.areaPx)[Math.floor(data.nuclei.length / 2)].areaPx : 0,
        pixelSizeUm: settings.pixelSize,
      },
      provenance: data.provenance,
    };
  } catch (error) {
    const cancelled = error.name === "AbortError";
    endJob(current, cancelled ? "Segmentation cancelled" : error.message, { success: false, error: !cancelled });
    throw error;
  }
}

$("runButton").addEventListener("click", () => {
  void segment().catch((error) => {
    if (error.name !== "AbortError") status(error.message, true);
  });
});

function cancelJob() {
  if (!job) return;
  const current = job;
  current.controller.abort();
  endJob(current, current.kind === "running" ? "Segmentation cancelled" : "Loading cancelled", { success: false });
}

registerAppAutomation({
  app: APP.id,
  operations: {
    segment: async ({ inputs, parameters, signal, progress: reportProgress }) => {
      exampleControl.cancel();
      const chosen = inputs.image ?? [];
      await load(chosen, signal);
      signal.throwIfAborted();
      const normalized = normalizeSettings(parameters, input?.pixelSize ?? null);
      $("pixelSize").value = parameters.pixelSize != null && parameters.pixelSize !== "" ? String(normalized.pixelSize) : "";
      $("seedThreshold").value = String(normalized.seedThreshold);
      $("maskThreshold").value = String(normalized.maskThreshold);
      $("overlapThreshold").value = String(normalized.overlapThreshold);
      $("tileSize").value = String(normalized.tileSize);
      $("backend").value = normalized.backend;
      return runAbortable(signal, () => segment(reportProgress), () => {
        exampleControl.cancel();
        cancelJob();
      });
    },
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results });
