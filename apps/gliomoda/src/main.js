// GlioMODA in the browser: up to four native or atlas-registered sequences (NIfTI or DICOM) in;
// automatic co-registration, rigid SRI24 alignment, skull stripping, BraTS tumour labels,
// brain mask and a volume table out.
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
import { createElement } from "@neurodesk/webapp-components/core";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io/nifti";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { ATLAS_DIMS } from "@neurodesk/gliomoda";
import { MODELS } from "@neurodesk/gliomoda/models";
import { caseName, segmentationResults } from "@neurodesk/gliomoda/results";
import { UserFacingError, formatBorderError } from "@neurodesk/brats-preprocess";
import { APP, SEQUENCES, assignSequences, labelColormap, legendOf, modelChoice } from "./config.js";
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
let overlayOpacity = 0.6;
toolbar.control("overlayOpacity").value = String(overlayOpacity);
toolbar.control("overlayOpacityValue").textContent = `${Math.round(overlayOpacity * 100)}%`;
const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));
const legend = new LabelLegend({ element: $("labelLegend") });

// The loaded files, their parsed NIfTI header descriptions, and sequence assignments.
let files = [];
let descriptions = [];
const assigned = Object.fromEntries(SEQUENCES.map(({ role }) => [role, null]));
// The Output rows: the inputs, then the run's files once it ends.
let outputs = {};
let result = null;
// What the viewer shows: an input role underneath, brain mask and segmentation over it when present.
const view = { base: null, overlay: true, brainMask: true };
// One job at a time: reading images or segmenting them. Cancel aborts it and ends its worker.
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
    else if (outputs[stage]?.role) view.base = stage;
    void show();
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

const selects = {};
for (const { role, label, name } of SEQUENCES) {
  const select = createElement("select", { id: `${role}Select`, "aria-label": `${name} image` });
  select.addEventListener("change", () => {
    const index = select.value === "" ? null : Number(select.value);
    for (const other of Object.keys(assigned)) if (other !== role && index !== null && assigned[other] === index) assigned[other] = null;
    assigned[role] = index;
    renderInputs();
    clearResults();
    void show();
  });
  selects[role] = select;
  $("sequenceFields").append(createElement("div", { className: "nd-field" }, [
    createElement("label", { for: select.id, text: label }),
    select,
  ]));
}

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

const roles = () => SEQUENCES.map(({ role }) => role).filter((role) => assigned[role] !== null);
const MODEL_IDS = MODELS.map(({ id }) => id);
const choice = () => modelChoice(roles(), MODEL_IDS, { resEncL: $("resEncL").checked });

function refreshControls() {
  const busy = job !== null;
  exampleControl.setDisabled(busy);
  $("imageInput").disabled = busy;
  for (const select of Object.values(selects)) select.disabled = busy;
  $("preprocess").disabled = busy;
  $("skullStrip").disabled = busy || $("preprocess").value === "never";
  $("mirror").disabled = busy;
  $("backend").disabled = busy;
  $("resEncL").disabled = busy || !MODEL_IDS.includes(`${roles().join("-")}_ResEncL`);
  results.inert = job?.kind === "running";
  $("runButton").disabled = busy || !choice().id;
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

function renderInputs() {
  for (const { role } of SEQUENCES) {
    const select = selects[role];
    select.replaceChildren(
      createElement("option", { value: "", text: "None" }),
      ...files.map((file, index) => createElement("option", { value: String(index), text: file.name })),
    );
    select.value = assigned[role] === null ? "" : String(assigned[role]);
  }
  $("sequenceFields").hidden = !files.length;
  $("dropZone").classList.toggle("has-files", files.length > 0);
  if (!MODEL_IDS.includes(`${roles().join("-")}_ResEncL`)) $("resEncL").checked = false;
  $("modelHint").textContent = choice().hint;
  $("emptyState").hidden = files.length > 0;
  refreshControls();
}

function inputRows() {
  const rows = {};
  for (const { role, label } of SEQUENCES) {
    if (assigned[role] !== null) rows[role] = { role, description: label, isInput: true, file: files[assigned[role]] };
  }
  return rows;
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
      key === view.base
      || (key === "segmentation" && view.overlay)
      || (key === "brain_mask" && view.brainMask);
    $("resultList").children[index]?.querySelector(".nd-view-btn")?.classList.toggle("active", active);
  }
}

function clearResults() {
  result = null;
  outputs = inputRows();
  if (!outputs[view.base]) view.base = Object.keys(outputs)[0] ?? null;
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

// The chosen input underneath and the brain mask / segmentation over it, loaded in order.
function show() {
  const revision = ++viewRevision;
  renderOutputs();
  viewQueue = viewQueue.then(async () => {
    if (revision !== viewRevision) return;
    const base = outputs[view.base]?.file;
    if (!base) return;
    const nv = await ensureViewer();
    const layers = [{ url: base, name: base.name }];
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
    shownBase = base;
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

const roleLabelOf = (role) => SEQUENCES.find((s) => s.role === role)?.label ?? "Selected image";

function assertAtlasGridIfStrict(roleLabel, description) {
  if ($("preprocess").value !== "never") return;
  const onGrid = description.dims.length === 3 && description.dims.every((n, a) => n === ATLAS_DIMS[a]);
  if (!onGrid || description.spacingMm.some((mm) => Math.abs(mm - 1) > 1e-3)) {
    throw new UserFacingError(`${roleLabel} is ${description.dims.join(" × ")} at ${description.spacingMm.map((mm) => mm.toFixed(2)).join(" × ")} mm. GlioMODA needs the 240 × 240 × 155, 1 mm BraTS/SRI24 grid.`);
  }
}

async function checkImage(file, roleLabel = "Selected image") {
  if (!/\.nii(\.gz)?$/i.test(file.name)) {
    throw new UserFacingError(`${roleLabel} is not a NIfTI or DICOM image. GlioMODA reads .nii, .nii.gz or DICOM.`);
  }
  let description;
  try {
    description = await describeNiftiFile(file);
  } catch (error) {
    throw new UserFacingError(formatBorderError(roleLabel, "could not read image", error));
  }
  if (description.dims.length !== 3) {
    throw new UserFacingError(`${roleLabel} must be a 3D volume (got ${description.dims.join(" × ")}).`);
  }
  assertAtlasGridIfStrict(roleLabel, description);
  return description;
}

// A case's files replace the loaded ones; each takes the sequence its name states, or the next
// free one, and the selects can change that. Supports NIfTI and DICOM series.
async function load(chosen, signal, roleOf = null) {
  if (job) throw new UserFacingError("Wait for the segmentation to finish or cancel it, then retry.");
  const current = begin("loading", "Reading images…");
  const abort = () => current.controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    if (!chosen.length) throw new UserFacingError("Choose up to four NIfTI images or DICOM series of one case.");
    const allNifti = chosen.every((file) => /\.nii(\.gz)?$/i.test(file.name));
    let images;
    if (allNifti) {
      images = chosen;
    } else {
      const niftiFiles = chosen.filter((file) => /\.nii(\.gz)?$/i.test(file.name));
      const nonNifti = chosen.filter((file) => !/\.nii(\.gz)?$/i.test(file.name));
      let converted;
      try {
        converted = await readImageFiles(nonNifti, { signal: current.controller.signal });
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        throw new UserFacingError(formatBorderError("Selected image", "DICOM conversion failed", error));
      }
      current.controller.signal.throwIfAborted();
      images = [...niftiFiles, ...converted];
    }
    if (!images.length) throw new UserFacingError("Choose up to four NIfTI images or DICOM series of one case.");
    let byName = null;
    if (!roleOf) {
      try {
        byName = assignSequences(images.map((file) => file.name));
      } catch (error) {
        throw new UserFacingError(error.message);
      }
    }
    const parsedDescriptions = [];
    for (const file of images) {
      const assignedRole = roleOf
        ? roleOf(file)
        : Object.entries(byName).find(([, name]) => name === file.name)?.[0] ?? null;
      parsedDescriptions.push(await checkImage(file, roleLabelOf(assignedRole)));
      current.controller.signal.throwIfAborted();
    }
    files = images;
    descriptions = parsedDescriptions;
    for (const { role } of SEQUENCES) {
      const index = roleOf
        ? images.findIndex((file) => roleOf(file) === role)
        : images.findIndex((file) => file.name === byName[role]);
      assigned[role] = index < 0 ? null : index;
    }
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
    renderInputs();
    view.base = null;
    clearResults();
    end(current, `${files.length} ${files.length === 1 ? "image" : "images"} loaded · ${choice().hint}`);
    await show();
  } catch (error) {
    const cancelled = error?.name === "AbortError";
    const kept = files.length ? ` (kept ${files.length} loaded ${files.length === 1 ? "image" : "images"})` : "";
    const safeMsg = formatBorderError("Selected image", "could not read image", error);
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
    .catch((error) => status(formatBorderError("Selected image", "could not read image", error), true));
}

$("imageInput").addEventListener("change", (event) => {
  const chosen = Array.from(event.target.files);
  event.target.value = "";
  if (chosen.length) void importFiles(chosen);
});
function invalidateResultsOnSettingChange() {
  renderInputs();
  if (!result) return;
  clearResults();
  if (files.length) {
    status(`Settings changed · ${choice().hint}`);
    void show();
  }
}

bindFileDrop($("dropZone"), importFiles);
$("preprocess").addEventListener("change", invalidateResultsOnSettingChange);
$("skullStrip").addEventListener("change", invalidateResultsOnSettingChange);
$("mirror").addEventListener("change", invalidateResultsOnSettingChange);
$("resEncL").addEventListener("change", invalidateResultsOnSettingChange);
$("backend").addEventListener("change", invalidateResultsOnSettingChange);

const exampleControl = createExampleSelector({
  examples,
  scope: $("inputSection"),
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const fetched = await fetchFiles();
    assertCurrent();
    const roleByName = new Map(example.files.map(({ name, role }) => [name, role]));
    await load(fetched, signal, (file) => roleByName.get(file.name));
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

const gzip = (bytes) => new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();

/** Runs GlioMODA on the assigned images in a new worker; resolves to the automation result. */
async function segment(onProgress = () => {}) {
  const { id: modelId } = choice();
  if (!modelId || job) throw new UserFacingError("Load the images and wait for the current step to finish.");
  for (const role of roles()) {
    const idx = assigned[role];
    if (idx !== null && descriptions[idx]) assertAtlasGridIfStrict(roleLabelOf(role), descriptions[idx]);
  }
  const preprocessMode = $("preprocess").value;
  const skullStrip = $("skullStrip").value;
  clearResults();
  const current = begin("running", "Starting the segmentation…");
  current.completion = Promise.withResolvers();
  void current.completion.promise.catch(() => {});
  const inputs = inputRows();
  const name = caseName(Object.values(inputs).map(({ file }) => file.name));
  const seqSummary = roles()
    .map((role) => {
      const desc = descriptions[assigned[role]];
      return `${role} (${desc ? desc.dims.join("×") : "unknown"})`;
    })
    .join(", ");
  log.log(`GlioMODA ${modelId} (preprocess=${preprocessMode}, skullStrip=${skullStrip}) on ${seqSummary}`);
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
    end(current, "The GlioMODA worker failed. Reload the page and try again.", { success: false, error: true });
  };
  current.worker.onmessageerror = () => {
    end(current, "The GlioMODA worker returned an unreadable message.", { success: false, error: true });
  };
  current.worker.postMessage({
    files: Object.fromEntries(Object.entries(inputs).map(([role, { file }]) => [role, file])),
    modelId,
    preprocess: preprocessMode,
    skullStrip,
    mirror: $("mirror").checked,
    backend: $("backend").value,
    assetBase: new URL(import.meta.env.BASE_URL, window.location.href).href,
  });
  return current.completion.promise;
}

async function finish(current, data, name) {
  const { segmentation, brainMask, table, rows } = segmentationResults(
    {
      ...data,
      grid: data.preprocessed ? "native" : null,
    },
    name,
  );
  const segmentationFile = new File([await gzip(segmentation.bytes)], `${segmentation.name}.gz`, { type: "application/gzip" });
  const brainFile = brainMask
    ? new File([await gzip(brainMask.bytes)], `${brainMask.name}.gz`, { type: "application/gzip" })
    : null;
  const tableFile = new File([table.text], table.name, { type: "text/tab-separated-values" });
  if (job !== current) return;
  const warnings = data.qc?.warnings ?? [];
  const notices = data.qc?.notices ?? [];
  result = { rows, warnings, notices };
  outputs = {
    ...inputRows(),
    segmentation: { description: "Tumour labels", file: segmentationFile },
    ...(brainFile ? { brain_mask: { description: "Brain mask", file: brainFile } } : {}),
    table: { description: "Volumes", file: tableFile, viewable: false },
  };
  if (data.centreRole && outputs[data.centreRole]) view.base = data.centreRole;
  view.overlay = true;
  view.brainMask = Boolean(brainFile);
  for (const row of rows) log.log(`${row.name}: ${row.ml.toFixed(2)} ml`);
  if (data.qc) log.log(`QC: ${JSON.stringify(data.qc)}`);
  for (const warning of warnings) log.log(`Warning: ${warning}`, "warn");
  for (const notice of notices) log.log(`Notice: ${notice}`);
  log.log(`Run: ${JSON.stringify(data.provenance)}`);
  const wholeTumour = rows.find(({ id }) => id === "WT");
  const artifacts = [
    { role: "segmentation", file: segmentationFile },
    ...(brainFile ? [{ role: "brain_mask", file: brainFile }] : []),
    { role: "volumes", file: tableFile },
  ];
  end(current, `Segmentation complete · whole tumour ${wholeTumour.ml.toFixed(1)} ml`, {
    value: {
      artifacts,
      measurements: {
        volumes: rows,
        ...(data.qc ? { qc: data.qc } : {}),
      },
      provenance: data.provenance,
    },
  });
  await show();
}

$("runButton").addEventListener("click", () => {
  void segment().catch((error) => {
    if (error?.name !== "AbortError") status(formatBorderError("Selected image", "segmentation failed", error), true);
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
      if (job) throw new UserFacingError("Wait for the segmentation to finish or cancel it, then retry.");
      const prev = {
        preprocess: $("preprocess").value,
        skullStrip: $("skullStrip").value,
        mirror: $("mirror").checked,
        backend: $("backend").value,
        resEncL: $("resEncL").checked,
      };
      exampleControl.cancel();
      if (parameters.preprocess) $("preprocess").value = parameters.preprocess;
      if (parameters.skullStrip) $("skullStrip").value = parameters.skullStrip;
      refreshControls();
      const chosen = [];
      const roleOf = new Map();
      for (const { role } of SEQUENCES) {
        for (const file of inputs[role] ?? []) {
          chosen.push(file);
          roleOf.set(file, role);
        }
      }
      try {
        await load(chosen, signal, (file) => roleOf.get(file));
      } catch (error) {
        $("preprocess").value = prev.preprocess;
        $("skullStrip").value = prev.skullStrip;
        $("mirror").checked = prev.mirror;
        $("backend").value = prev.backend;
        $("resEncL").checked = prev.resEncL;
        renderInputs();
        throw error;
      }
      signal.throwIfAborted();
      $("mirror").checked = parameters.mirror;
      $("backend").value = parameters.backend;
      $("resEncL").checked = parameters.resEncL;
      renderInputs();
      return runAbortable(signal, () => segment(reportProgress), cancel);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  cancel();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
