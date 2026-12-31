// AURORA in the browser: native full-head or prepared SRI24 T1c MRI (NIfTI or DICOM) in;
// automatic rigid SRI24 alignment, skull stripping (SynthStrip, MindGrab or BET), two-region
// brain metastasis labels, channel masks, brain mask, lesion count and volume table out.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  applyLabelColormap,
  createResultList,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  LabelLegend,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io/nifti";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { ATLAS_DIMS } from "@neurodesk/aurora";
import { DEFAULT_MODEL_ID } from "@neurodesk/aurora/models";
import { segmentationResults, stemName } from "@neurodesk/aurora/results";
import { UserFacingError, formatBorderError } from "@neurodesk/brats-preprocess";
import { APP, labelColormap, legendOf, normalizeThreshold } from "./config.js";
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
let shownBase = null;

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
  ].map((view) => ({
    ...view,
    onClick: () => {
      if (!viewer) return;
      layouts[view.id]();
      viewer.drawScene();
      toolbar.setActive(view.id);
    },
  })),
});
$("viewer").prepend(toolbar);

let overlayOpacity = 0.65;
toolbar.control("overlayOpacity").value = String(overlayOpacity);
toolbar.control("overlayOpacityValue").textContent = `${Math.round(overlayOpacity * 100)}%`;

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));
const legend = new LabelLegend({ element: $("labelLegend") });

let t1cFile = null;
let t1cDescription = null;
let outputs = {};
let result = null;
const view = { overlay: true, brainMask: true };
let job = null;

function brainMaskColormap() {
  return {
    R: [0, 64],
    G: [0, 180],
    B: [0, 255],
    A: [0, 255],
    I: [0, 1],
    labels: ["", "Brain mask"],
  };
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (job?.kind === "running") return;
    if (stage === "segmentation") view.overlay = !view.overlay;
    else if (stage === "brain_mask") view.brainMask = !view.brainMask;
    else if (stage === "t1c") {
      view.overlay = false;
      view.brainMask = false;
    }
    void show();
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function refreshControls() {
  const busy = job !== null;
  exampleControl.setDisabled(busy);
  $("imageInput").disabled = busy;
  $("preprocess").disabled = busy;
  $("skullStrip").disabled = busy || $("preprocess").value === "never";
  $("threshold").disabled = busy;
  $("backend").disabled = busy;
  results.inert = job?.kind === "running";
  $("runButton").disabled = busy || !t1cFile;
}

function begin(kind, message) {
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
    else current.completion.reject(current.controller.signal.aborted ? current.controller.signal.reason : new UserFacingError(message));
  }
  return true;
}

function inputRows() {
  return t1cFile ? { t1c: { description: "T1c input", isInput: true, file: t1cFile } } : {};
}

function renderOutputs() {
  results.render(outputs);
  $("labelLegend").hidden = !result;
  if (result) {
    const { labels, metrics } = legendOf(result.rows);
    legend.render(labels, metrics);
  }
  const notice = $("resultNotice");
  if (result?.warnings?.length) {
    notice.textContent = result.warnings.join(" ");
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }
  const limitation = $("resultLimitationNotice");
  if (result?.notices?.length) {
    limitation.textContent = result.notices.join(" ");
    limitation.hidden = false;
  } else {
    limitation.hidden = true;
  }
  $("outputSection").open = Boolean(result);
  for (const [index, key] of Object.keys(outputs).entries()) {
    const active =
      (key === "t1c" && !view.overlay && !view.brainMask)
      || (key === "segmentation" && view.overlay)
      || (key === "brain_mask" && view.brainMask);
    $("resultList").children[index]?.querySelector(".nd-view-btn")?.classList.toggle("active", active);
  }
}

function clearResults() {
  result = null;
  outputs = inputRows();
  renderOutputs();
}

async function ensureViewer() {
  viewerReady ??= (async () => {
    viewer = new NiiVue({ isDragDropEnabled: false });
    await viewer.attachTo("gl1");
    toolbar.contrast?.attach(viewer);
    layouts.multiplanar();
    viewer.isLegendVisible = false;
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string;
    });
    return viewer;
  })();
  return viewerReady;
}

function show() {
  const revision = ++viewRevision;
  renderOutputs();
  viewQueue = viewQueue.then(async () => {
    if (revision !== viewRevision) return;
    if (!t1cFile) return;
    const nv = await ensureViewer();
    const layers = [{ url: t1cFile, name: t1cFile.name }];
    const brainMask = view.brainMask && outputs.brain_mask?.file;
    const segmentation = view.overlay && outputs.segmentation?.file;
    if (brainMask) {
      layers.push({
        url: brainMask,
        name: brainMask.name,
        opacity: Math.min(0.25, overlayOpacity),
        isColorbarVisible: false,
      });
    }
    if (segmentation) {
      layers.push({
        url: segmentation,
        name: segmentation.name,
        opacity: overlayOpacity,
        isColorbarVisible: false,
      });
    }
    const crosshair = shownBase && nv.getCrosshairPos();
    await nv.loadVolumes(layers);
    let idx = 1;
    if (brainMask) await applyLabelColormap(nv, idx++, brainMaskColormap());
    if (segmentation) await applyLabelColormap(nv, idx++, labelColormap());
    if (crosshair) nv.setCrosshairPos(crosshair);
    shownBase = t1cFile;
    $("viewerNotice").hidden = true;
  }).catch((error) => {
    if (revision !== viewRevision) return;
    const msg = formatBorderError("Viewer", "could not display image", error);
    $("viewerNotice").hidden = false;
    $("viewerNotice").textContent = `Visualization unavailable. ${msg} Downloads remain available.`;
    log.log(msg, "error");
  });
  return viewQueue;
}

toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  overlayOpacity = detail.value;
  viewQueue = viewQueue.then(async () => {
    if (!viewer || viewer.volumes.length <= 1) return;
    const hasBrain = Boolean(view.brainMask && outputs.brain_mask?.file);
    const hasSeg = Boolean(view.overlay && outputs.segmentation?.file);
    let idx = 1;
    if (hasBrain && idx < viewer.volumes.length) {
      await viewer.setVolume(idx++, { opacity: Math.min(0.25, overlayOpacity) });
    }
    if (hasSeg && idx < viewer.volumes.length) {
      await viewer.setVolume(idx++, { opacity: overlayOpacity });
    }
  }).catch((error) => log.log(formatBorderError("Viewer", "could not update overlay", error), "error"));
});

function assertAtlasGridIfStrict(description) {
  if ($("preprocess").value !== "never") return;
  const onGrid = description.dims.length === 3 && description.dims.every((n, a) => n === ATLAS_DIMS[a]);
  if (!onGrid || description.spacingMm.some((mm) => Math.abs(mm - 1) > 1e-3)) {
    throw new UserFacingError(
      `T1c image is ${description.dims.join(" × ")} at ${description.spacingMm.map((mm) => mm.toFixed(2)).join(" × ")} mm. AURORA needs the 240 × 240 × 155, 1 mm BraTS/SRI24 grid.`,
    );
  }
}

async function checkImage(file) {
  if (!/\.nii(\.gz)?$/i.test(file.name)) {
    throw new UserFacingError("Selected file is not a NIfTI or DICOM image. AURORA reads .nii, .nii.gz or DICOM.");
  }
  let description;
  try {
    description = await describeNiftiFile(file);
  } catch (error) {
    throw new UserFacingError(formatBorderError("T1c", "could not read image", error));
  }
  if (description.dims.length !== 3) {
    throw new UserFacingError(`T1c image must be a 3D volume (got ${description.dims.join(" × ")}).`);
  }
  assertAtlasGridIfStrict(description);
  return description;
}

async function load(chosen, signal) {
  if (job) throw new UserFacingError("Wait for the current operation to finish or cancel it, then retry.");
  const current = begin("loading", "Reading T1c image…");
  const abort = () => current.controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    if (!chosen.length) throw new UserFacingError("Choose one T1c NIfTI image or a DICOM series.");
    let images;
    if (chosen.length === 1 && /\.nii(\.gz)?$/i.test(chosen[0].name)) {
      images = chosen;
    } else {
      const hasNifti = chosen.some((f) => /\.nii(\.gz)?$/i.test(f.name));
      if (hasNifti && chosen.length > 1) {
        throw new UserFacingError("Choose one T1c NIfTI image or one DICOM series.");
      }
      if (chosen.length === 1 && /\.(txt|json|csv|tsv|md|png|jpe?g|pdf)$/i.test(chosen[0].name)) {
        throw new UserFacingError("Selected file is not a NIfTI or DICOM image. AURORA reads .nii, .nii.gz or DICOM.");
      }
      try {
        images = await readImageFiles(chosen, { signal: current.controller.signal });
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        throw new UserFacingError(formatBorderError("T1c", "DICOM conversion failed", error));
      }
      current.controller.signal.throwIfAborted();
    }
    if (images.length !== 1) {
      throw new UserFacingError("Choose one T1c NIfTI image or one DICOM series.");
    }
    const [file] = images;
    const description = await checkImage(file);
    current.controller.signal.throwIfAborted();
    t1cFile = file;
    t1cDescription = description;
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [file] } }));
    $("dropZone").classList.add("has-files");
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${description.dims.join(" × ")} · ${description.spacingMm.map((mm) => mm.toFixed(2)).join(" × ")} mm`;
    $("emptyState").hidden = true;
    clearResults();
    end(current, `T1c loaded (${description.dims.join(" × ")})`);
    await show();
  } catch (error) {
    const cancelled = error?.name === "AbortError";
    const kept = t1cFile ? " (kept loaded T1c image)" : "";
    const safeMsg = formatBorderError("T1c", "could not read image", error);
    end(current, cancelled ? `Loading cancelled${kept}` : `${safeMsg}${kept}`, { success: false, error: !cancelled });
    if (signal) throw (cancelled ? error : new UserFacingError(safeMsg));
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function importFiles(filesPromise) {
  if (job) {
    log.log("Wait for the current operation to finish or cancel it before loading another image.", "warn");
    return Promise.resolve();
  }
  exampleControl.cancel();
  return Promise.resolve(filesPromise)
    .then((chosen) => load(Array.from(chosen)))
    .catch((error) => status(formatBorderError("T1c", "could not read image", error), true));
}

$("imageInput").addEventListener("change", (event) => {
  const chosen = Array.from(event.target.files);
  event.target.value = "";
  if (chosen.length) void importFiles(chosen);
});
function invalidateResultsOnSettingChange() {
  refreshControls();
  if (!result) return;
  clearResults();
  if (t1cFile) {
    status("Settings changed · T1c ready to re-run");
    void show();
  }
}

bindFileDrop($("dropZone"), importFiles);
$("preprocess").addEventListener("change", invalidateResultsOnSettingChange);
$("skullStrip").addEventListener("change", invalidateResultsOnSettingChange);
$("threshold").addEventListener("change", invalidateResultsOnSettingChange);
$("backend").addEventListener("change", invalidateResultsOnSettingChange);

const exampleControl = createExampleSelector({
  examples,
  scope: $("inputSection"),
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const fetched = await fetchFiles();
    assertCurrent();
    await load(fetched, signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

const gzip = (bytes) => new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();

async function segment(onProgress = () => {}) {
  if (!t1cFile || job) throw new UserFacingError("Load a T1c image and wait for the current step to finish.");
  if (t1cDescription) assertAtlasGridIfStrict(t1cDescription);
  const threshold = normalizeThreshold($("threshold").value);
  const preprocessMode = $("preprocess").value;
  const skullStrip = $("skullStrip").value;
  clearResults();
  const current = begin("running", "Starting AURORA segmentation…");
  current.completion = Promise.withResolvers();
  void current.completion.promise.catch(() => {});
  const name = stemName(t1cFile.name);
  const dimsLabel = t1cDescription ? t1cDescription.dims.join("×") : "unknown";
  log.log(`AURORA ${DEFAULT_MODEL_ID} on t1c (${dimsLabel}; preprocess=${preprocessMode}, skullStrip=${skullStrip}, threshold=${threshold.toFixed(2)})`);
  current.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  current.worker.onmessage = ({ data }) => {
    if (job !== current) return;
    if (data.type === "progress") {
      progress.setProgress(data.value, data.message);
      onProgress({ message: data.message, value: data.value });
    } else if (data.type === "log") {
      log.log(data.message);
    } else if (data.type === "error") {
      end(current, data.message, { success: false, error: true });
    } else if (data.type === "result") {
      void finish(current, data, name).catch((error) =>
        end(current, formatBorderError("Output", "could not package results", error), { success: false, error: true }),
      );
    }
  };
  current.worker.onerror = (event) => {
    event.preventDefault?.();
    end(current, "The AURORA worker failed. Reload the page and try again.", { success: false, error: true });
  };
  current.worker.onmessageerror = () => {
    end(current, "The AURORA worker returned an unreadable message.", { success: false, error: true });
  };
  current.worker.postMessage({
    file: t1cFile,
    modelId: DEFAULT_MODEL_ID,
    threshold,
    preprocess: preprocessMode,
    skullStrip,
    backend: $("backend").value,
    assetBase: new URL(import.meta.env.BASE_URL, window.location.href).href,
  });
  return current.completion.promise;
}

async function finish(current, data, name) {
  const { segmentation, wholeMask, enhancingMask, brainMask, table, rows, lesions } = segmentationResults(
    {
      ...data,
      grid: data.preprocessed ? "native" : null,
    },
    name,
  );
  const segFile = new File([await gzip(segmentation.bytes)], `${segmentation.name}.gz`, { type: "application/gzip" });
  const wholeFile = new File([await gzip(wholeMask.bytes)], `${wholeMask.name}.gz`, { type: "application/gzip" });
  const enhFile = new File([await gzip(enhancingMask.bytes)], `${enhancingMask.name}.gz`, { type: "application/gzip" });
  const brainFile = brainMask
    ? new File([await gzip(brainMask.bytes)], `${brainMask.name}.gz`, { type: "application/gzip" })
    : null;
  const tableFile = new File([table.text], table.name, { type: "text/tab-separated-values" });
  if (job !== current) return;
  const warnings = data.qc?.warnings ?? [];
  const notices = data.qc?.notices ?? [];
  result = { rows, lesions, warnings, notices };
  outputs = {
    ...inputRows(),
    segmentation: { description: "Metastasis labels", file: segFile },
    ...(brainFile ? { brain_mask: { description: "Brain mask", file: brainFile } } : {}),
    whole_mask: { description: "Whole lesion mask", file: wholeFile, viewable: false },
    metastasis_mask: { description: "Metastasis mask", file: enhFile, viewable: false },
    volumes: { description: "Volumes (TSV)", file: tableFile, viewable: false },
  };
  view.overlay = true;
  view.brainMask = Boolean(brainFile);
  for (const row of rows) log.log(`${row.name}: ${row.ml.toFixed(3)} ml (${row.voxels} voxels)`);
  log.log(`Metastasis lesions (26-connected, >= 5 voxels): ${lesions.length}`);
  if (data.qc) log.log(`QC: ${JSON.stringify(data.qc)}`);
  for (const warning of warnings) log.log(`Warning: ${warning}`, "warn");
  for (const notice of notices) log.log(`Notice: ${notice}`);
  log.log(`Run: ${JSON.stringify(data.provenance)}`);
  const whole = rows.find(({ id }) => id === "WL");
  const met = rows.find(({ id }) => id === "MET");
  const artifacts = [
    { role: "segmentation", file: segFile },
    { role: "whole_mask", file: wholeFile },
    { role: "metastasis_mask", file: enhFile },
    ...(brainFile ? [{ role: "brain_mask", file: brainFile }] : []),
    { role: "volumes", file: tableFile },
  ];
  end(
    current,
    `Segmentation complete · ${lesions.length} ${lesions.length === 1 ? "lesion" : "lesions"} · whole ${whole.ml.toFixed(1)} ml, metastasis ${met.ml.toFixed(1)} ml`,
    {
      value: {
        artifacts,
        measurements: {
          volumes: rows,
          metastasisLesionCount: lesions.length,
          ...(data.qc ? { qc: data.qc } : {}),
        },
        provenance: data.provenance,
      },
    },
  );
  await show();
}

$("runButton").addEventListener("click", () => {
  void segment().catch((error) => {
    if (error?.name !== "AbortError") status(formatBorderError("T1c", "segmentation failed", error), true);
  });
});

function cancel() {
  exampleControl.cancel();
  if (!job) return;
  const current = job;
  current.controller.abort();
  end(current, current.kind === "running" ? "Segmentation cancelled" : "Loading cancelled", { success: false });
}
$("cancelButton").onclick = cancel;

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    segment: async ({ inputs, parameters, signal, progress: reportProgress }) => {
      if (job) throw new UserFacingError("Wait for the current operation to finish or cancel it, then retry.");
      const prev = {
        preprocess: $("preprocess").value,
        skullStrip: $("skullStrip").value,
        threshold: $("threshold").value,
        backend: $("backend").value,
      };
      exampleControl.cancel();
      if (parameters.preprocess) $("preprocess").value = parameters.preprocess;
      if (parameters.skullStrip) $("skullStrip").value = parameters.skullStrip;
      refreshControls();
      const chosen = inputs.t1c ?? [];
      try {
        await load(chosen, signal);
      } catch (error) {
        $("preprocess").value = prev.preprocess;
        $("skullStrip").value = prev.skullStrip;
        $("threshold").value = prev.threshold;
        $("backend").value = prev.backend;
        refreshControls();
        throw error;
      }
      signal.throwIfAborted();
      $("threshold").value = String(normalizeThreshold(parameters.threshold ?? 0.5));
      $("backend").value = parameters.backend ?? "auto";
      refreshControls();
      return runAbortable(signal, () => segment(reportProgress), cancel);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  cancel();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
