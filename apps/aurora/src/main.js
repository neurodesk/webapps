// AURORA in the browser: native full-head or prepared SRI24 T1c MRI (NIfTI or DICOM) in;
// automatic rigid SRI24 alignment, skull stripping (SynthStrip, MindGrab or BET), two-region
// brain metastasis labels, channel masks, brain mask, lesion count and volume table out.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  applyLabelColormap,
  brainMaskColormap,
  createResultList,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  createNiivueWorkspace,
  createStatusReporter,
  NIIVUE_4_VIEWS,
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

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: false,
  views: NIIVUE_4_VIEWS,
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
const status = createStatusReporter({ progress, log });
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

const viewerWorkspace = createNiivueWorkspace({
  createViewer: () => new NiiVue({ isDragDropEnabled: false }),
  canvas: "gl1",
  toolbar,
  locationEl: "location",
  noticeEl: "viewerNotice",
  enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER },
  overlayOpacity: 0.65,
  onOverlayOpacityChange: async (opacity, nv) => {
    if (!nv || nv.volumes.length <= 1) return;
    const hasBrain = Boolean(view.brainMask && outputs.brain_mask?.file);
    const hasSeg = Boolean(view.overlay && outputs.segmentation?.file);
    let idx = 1;
    try {
      if (hasBrain && idx < nv.volumes.length) {
        await nv.setVolume(idx++, { opacity: Math.min(0.25, opacity) });
      }
      if (hasSeg && idx < nv.volumes.length) {
        await nv.setVolume(idx++, { opacity });
      }
    } catch (error) {
      log.log(formatBorderError("Viewer", "could not update overlay", error), "error");
    }
  },
  unavailableNotice: (error) => `Visualization unavailable. ${formatBorderError("Viewer", "could not display image", error)} Downloads remain available.`,
  onError: (error) => log.log(formatBorderError("Viewer", "could not display image", error), "error"),
});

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

function show() {
  renderOutputs();
  if (!t1cFile) return Promise.resolve();
  const base = t1cFile;
  const brainMask = view.brainMask && outputs.brain_mask?.file;
  const segmentation = view.overlay && outputs.segmentation?.file;
  const opacity = viewerWorkspace.getOverlayOpacity();
  const layers = [{ url: base, name: base.name }];
  if (brainMask) {
    layers.push({
      url: brainMask,
      name: brainMask.name,
      opacity: Math.min(0.25, opacity),
      isColorbarVisible: false,
    });
  }
  if (segmentation) {
    layers.push({
      url: segmentation,
      name: segmentation.name,
      opacity,
      isColorbarVisible: false,
    });
  }
  return viewerWorkspace.loadLayers(layers, {
    baseKey: base,
    preserveCrosshair: true,
    afterLoad: async (nv) => {
      let idx = 1;
      if (brainMask) await applyLabelColormap(nv, idx++, brainMaskColormap());
      if (segmentation) await applyLabelColormap(nv, idx++, labelColormap());
    },
  });
}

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
  viewerWorkspace.destroy();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
