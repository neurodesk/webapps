// PETPVC browser webapp: Iterative Yang, RBV, GTM, and Richardson-Lucy PVC in a dedicated Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createNiivueVolumePreview,
  createFileField,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { imageFiles, registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  gridMismatchRefusal,
  methodRequiresMask,
  readMaskNifti,
  readPetNifti,
} from "@neurodesk/petpvc";
import petpvcWorkerUrl from "@neurodesk/petpvc/worker?worker&url";
import {
  APP,
  METHOD_LABELS,
  formatNumericValue,
  maxIterationsForMethod,
  methodUsesIterations,
  outputFileName,
  petpvcSettings,
  provenance,
} from "./config.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "PET partial volume correction",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};

const viewer = new NiiVue({ isDragDropEnabled: false });
let layout = SLICE_TYPE.MULTIPLANAR;
let attached = null;
let showingReport = false;

function viewerReady() {
  attached ??= viewer.attachTo("gl1").then(() => {
    viewer.sliceType = layout;
    viewer.isLegendVisible = false;
    toolbar.contrast?.attach(viewer);
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string;
    });
  });
  return attached;
}

const toolbar = createViewerToolbar({
  views: [
    { id: "multiplanar", label: "Multi", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "render", label: "3D" },
    { id: "regions", label: "Regions", hidden: true },
  ],
  contrast: true,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});

function setReportVisible(visible) {
  showingReport = visible;
  $("regionsReport").hidden = !visible;
  $("gl1").hidden = visible;
  if (visible) {
    $("emptyState").hidden = true;
  } else {
    $("emptyState").hidden = Boolean(pet);
    if (attached) void attached.then(() => { viewer.sliceType = layout; viewer.drawScene?.(); });
  }
}

function setRegionsTabEnabled(enabled) {
  const tab = toolbar.querySelector('.nd-view-tab[data-view="regions"]');
  if (tab) tab.hidden = !enabled;
}
setRegionsTabEnabled(false);

function ensureVisibleViewTab() {
  const activeTab = toolbar.querySelector('.nd-view-tab[aria-pressed="true"]');
  if (activeTab?.dataset.view === "regions") {
    toolbar.querySelector('.nd-view-tab[data-view="multiplanar"]')?.click();
  }
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "regions") {
    setReportVisible(true);
    return;
  }
  layout = SLICE_TYPES[detail.value] ?? SLICE_TYPE.MULTIPLANAR;
  setReportVisible(false);
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Classified as `mask` so page-wide PET drops never route into the parcellation slot.
const maskField = createFileField({
  id: "maskInput",
  label: "Parcellation mask",
  kind: "mask",
  text: "Drop 3D integer labels or 4D probability mask",
});
$("maskField").append(maskField);

// Store only lightweight header metadata (never retain full 3D/4D Float32 arrays on the main thread).
let pet = null;
let mask = null;
let exampleLabelNames = null;
let loading = null;
let running = null;
let outputs = {};
let lastReport = null;
let loadQueue = Promise.resolve();

function extractPetMeta(parsed) {
  return {
    dims: parsed.dims,
    spacingMm: parsed.spacingMm,
    affine: parsed.affine,
  };
}

function extractMaskMeta(parsed) {
  return {
    dims: parsed.dims,
    spacingMm: parsed.spacingMm,
    affine: parsed.affine,
    kind: parsed.kind,
    regionCount: parsed.regionCount,
    labelIds: parsed.labelIds,
    warnings: parsed.warnings ?? [],
  };
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function enqueueLoad(task) {
  const next = loadQueue.catch(() => {}).then(task);
  loadQueue = next.catch(() => {});
  return next;
}

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

const preview = createNiivueVolumePreview({ viewer, ready: Promise.resolve(), emptyState: $("emptyState") });

async function showVolume(volume, options) {
  setReportVisible(false);
  ensureVisibleViewTab();
  await viewerReady();
  return preview(volume, options);
}

async function showOverlayOnBase(baseFile, overlayFile, options = {}, abortSignal = undefined) {
  return showVolume({ file: baseFile, overlay: { file: overlayFile } }, { ...options, signal: abortSignal });
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage, result) => {
    if (stage === "regional_means" || stage === "gtm_tsv") {
      toolbar.querySelector('.nd-view-tab[data-view="regions"]')?.click();
      return;
    }
    if (stage === "gtm_matrix") {
      downloadFile(result.file);
      return;
    }
    log.log(`Showing ${result.file.name}`, "info");
    if (result.overlayOn) {
      void showOverlayOnBase(result.overlayOn, result.file, result.overlayOptions).catch((error) => status(error.message, true));
    } else {
      void showVolume({ file: result.file }).catch((error) => status(error.message, true));
    }
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function clearRegionsView() {
  lastReport = null;
  ensureVisibleViewTab();
  setRegionsTabEnabled(false);
  $("regionsSummary").textContent = "";
  $("regionsHead").innerHTML = "";
  $("regionsBody").innerHTML = "";
  $("downloadTsvBtn").hidden = true;
  if (showingReport) setReportVisible(false);
}

function renderRegionsView({ method, rows, conditionNumber, warnings, csvFile, tsvFile }) {
  lastReport = { csvFile, tsvFile };
  const hasGtm = method === "GTM" || method === "RBV";
  const countLabel = rows[0]?.maskKind === "discrete" ? "Voxels" : "Weight sum";

  const summaryParts = [
    `${METHOD_LABELS[method]} · ${rows.length} regions`,
  ];
  if (Number.isFinite(conditionNumber)) {
    summaryParts.push(`cond = ${conditionNumber.toFixed(2)}`);
  }
  if (warnings?.length) {
    summaryParts.push(warnings.join(" "));
  }
  $("regionsSummary").textContent = summaryParts.join(" · ");
  $("downloadTsvBtn").hidden = !tsvFile;

  const thead = $("regionsHead");
  thead.innerHTML = "";
  const headRow = document.createElement("tr");
  const columns = hasGtm
    ? ["Region", countLabel, "Raw mean", "GTM obs", "GTM corr", "Corrected", "Change"]
    : ["Region", countLabel, "Raw mean", "Corrected", "Change"];
  for (const col of columns) {
    const th = document.createElement("th");
    th.textContent = col;
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = $("regionsBody");
  tbody.innerHTML = "";
  for (const row of rows) {
    const tr = document.createElement("tr");
    const countText = row.maskKind === "discrete"
      ? Math.round(row.membershipSum).toLocaleString("en-US")
      : formatNumericValue(row.membershipSum);
    const changeText = row.changePct === null ? "—" : `${row.changePct >= 0 ? "+" : ""}${row.changePct.toFixed(1)}%`;
    const cells = hasGtm
      ? [
          row.name,
          countText,
          formatNumericValue(row.rawMean),
          formatNumericValue(row.gtmObservation),
          formatNumericValue(row.gtmCorrectedMean),
          formatNumericValue(row.correctedMean),
          changeText,
        ]
      : [
          row.name,
          countText,
          formatNumericValue(row.rawMean),
          formatNumericValue(row.correctedMean),
          changeText,
        ];
    for (const text of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
  setRegionsTabEnabled(true);
}

function clearOutputs({ restoreViewer = false } = {}) {
  const hadOutputs = Object.keys(outputs).length > 0 || showingReport;
  outputs = {};
  results.render();
  clearRegionsView();
  $("outputSection").open = false;
  if (restoreViewer && hadOutputs && pet) {
    void showVolume({ file: pet.file }).catch(() => {});
  }
}

function canRun() {
  if (!pet) return false;
  const method = $("method").value;
  return !methodRequiresMask(method) || Boolean(mask);
}

function syncMethodControls() {
  const method = $("method").value;
  const needsMask = methodRequiresMask(method);
  $("maskRequirement").textContent = needsMask ? "required" : "optional";

  const usesIter = methodUsesIterations(method);
  const maxIter = maxIterationsForMethod(method);
  $("iterationsField").hidden = !usesIter;
  $("iterations").max = String(maxIter);
  $("iterationsRange").textContent = `1–${maxIter}`;
  if (usesIter && Number($("iterations").value) > maxIter) {
    $("iterations").value = String(maxIter);
  }
  $("runButton").disabled = Boolean(loading || running) || !canRun();
}

function setBusy(busy) {
  results.inert = busy;
  for (const id of [
    "imageInput",
    "method",
    "fwhmX",
    "fwhmY",
    "fwhmZ",
    "iterations",
    "clearMask",
  ]) {
    $(id).disabled = busy;
  }
  maskField.disabled = busy;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !canRun();
}

function syncInputFiles(id, files, extra = {}) {
  $(id).dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

function clearMask({ restoreWithUndo = false } = {}) {
  mask = null;
  exampleLabelNames = null;
  maskField.setText("Drop 3D integer labels or 4D probability mask");
  maskField.setHasFiles(false);
  $("clearMask").hidden = true;
  syncInputFiles("maskInput", [], restoreWithUndo ? { restoreWithUndo: true } : {});
  syncMethodControls();
}

function commitPetUi(nextPet, rawFiles) {
  pet = nextPet;
  syncInputFiles("imageInput", rawFiles);
  $("fileInfo").hidden = false;
  $("fileInfo").textContent = `${nextPet.file.name} · ${nextPet.meta.dims.join(" × ")} · ${nextPet.meta.spacingMm.map((mm) => mm.toFixed(2)).join(" × ")} mm`;
  $("dropZone").classList.add("has-files");
}

function commitMaskUi(nextMask, labelNames = null) {
  mask = nextMask;
  exampleLabelNames = labelNames;
  const kindDesc = nextMask.meta.kind === "discrete" ? "3D labels" : "4D fuzzy";
  maskField.setText(`${nextMask.file.name} · ${kindDesc} (${nextMask.meta.regionCount} regions)`);
  maskField.setHasFiles(true);
  $("clearMask").hidden = false;
  syncInputFiles("maskInput", [nextMask.file]);
}

function begin(message, abortSignal) {
  if (loading || running) throw new Error("Wait for the current operation to finish, or cancel it.");
  abortSignal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(abortSignal.reason);
  abortSignal?.addEventListener("abort", abort, { once: true });
  setBusy(true);
  progress.begin(message);
  status(message);
  return { controller, release: () => abortSignal?.removeEventListener("abort", abort) };
}

function finish(operation) {
  operation.release();
  setBusy(false);
  progress.stopTimer();
  progress.setCancellable(false);
}

async function parsePetSelection(filesPromise, current) {
  const files = await filesPromise;
  const images = await readImageFiles(files, { signal: current });
  current.throwIfAborted();
  if (images.length !== 1) throw new Error(`Choose one static 3D PET volume; this selection has ${images.length}.`);
  const [file] = images;
  if (!file.size) throw new Error(`${file.name} is empty.`);
  const rawBytes = new Uint8Array(await file.arrayBuffer());
  current.throwIfAborted();
  const parsed = await readPetNifti(rawBytes);
  current.throwIfAborted();
  return { files, petState: { file, bytes: rawBytes, meta: extractPetMeta(parsed) } };
}

async function parseMaskSelection(filesPromise, current, petMeta = null) {
  const files = await filesPromise;
  const images = await readImageFiles(files, { signal: current });
  current.throwIfAborted();
  if (images.length !== 1) throw new Error(`Choose one 3D or 4D parcellation mask; this selection has ${images.length}.`);
  const [file] = images;
  if (!file.size) throw new Error(`${file.name} is empty.`);
  const rawBytes = new Uint8Array(await file.arrayBuffer());
  current.throwIfAborted();
  const parsed = await readMaskNifti(rawBytes);
  const meta = extractMaskMeta(parsed);
  if (petMeta) {
    const mismatch = gridMismatchRefusal(petMeta, meta);
    if (mismatch) throw new Error(mismatch);
  }
  current.throwIfAborted();
  return { maskState: { file, bytes: rawBytes, meta } };
}

function loadPetFiles(filesPromise, abortSignal) {
  return enqueueLoad(async () => {
    const operation = begin("Reading PET volume…", abortSignal);
    loading = operation.controller;
    const current = operation.controller.signal;
    const priorPet = pet;
    let showedNew = false;
    try {
      const { files, petState } = await parsePetSelection(filesPromise, current);
      await showVolume({ file: petState.file }, { signal: current });
      showedNew = true;
      current.throwIfAborted();

      // Always clear any previous subject's mask when replacing a PET volume to prevent cross-subject mispairing.
      if (mask) {
        log.log(`Cleared previous parcellation mask (${mask.file.name}) after loading a new PET volume.`, "info");
        clearMask({ restoreWithUndo: true });
      }
      commitPetUi(petState, files);
      clearOutputs();
      syncMethodControls();
      progress.setProgress(0);
      status(`${petState.file.name} loaded`);
    } catch (error) {
      if (showedNew && priorPet) {
        void showVolume({ file: priorPet.file }).catch(() => {});
      }
      progress.reset();
      throw error;
    } finally {
      loading = null;
      finish(operation);
    }
  });
}

function loadMaskFiles(filesPromise, abortSignal, { labelNames = null } = {}) {
  return enqueueLoad(async () => {
    const operation = begin("Reading parcellation mask…", abortSignal);
    loading = operation.controller;
    const current = operation.controller.signal;
    try {
      const { maskState } = await parseMaskSelection(filesPromise, current, pet?.meta ?? null);
      for (const warning of maskState.meta.warnings) log.log(`Warning: ${warning}`, "info");
      commitMaskUi(maskState, labelNames);
      clearOutputs({ restoreViewer: true });
      syncMethodControls();
      progress.setProgress(0);
      status(`Mask ${maskState.file.name} loaded`);
    } catch (error) {
      progress.reset();
      throw error;
    } finally {
      loading = null;
      finish(operation);
    }
  });
}

/**
 * Atomically stage and validate an example's PET + mask pair BEFORE mutating workspace state,
 * so cancelling during either file read leaves any previously loaded session intact.
 */
function loadExampleAtomic(example, petFiles, maskFiles, abortSignal) {
  return enqueueLoad(async () => {
    const operation = begin(`Loading ${example.label}…`, abortSignal);
    loading = operation.controller;
    const current = operation.controller.signal;
    const priorPet = pet;
    let showedNew = false;
    try {
      const { files: resolvedPetFiles, petState } = await parsePetSelection(Promise.resolve(petFiles), current);
      let maskState = null;
      if (maskFiles.length) {
        ({ maskState } = await parseMaskSelection(Promise.resolve(maskFiles), current, petState.meta));
      }
      await showVolume({ file: petState.file }, { signal: current });
      showedNew = true;
      current.throwIfAborted();

      // Commit everything atomically only after both files and viewer preview succeed.
      commitPetUi(petState, resolvedPetFiles);
      if (maskState) {
        for (const warning of maskState.meta.warnings) log.log(`Warning: ${warning}`, "info");
        commitMaskUi(maskState, example.labelNames ?? null);
      } else {
        clearMask();
      }
      if (example.parameters) {
        const { fwhmX, fwhmY, fwhmZ } = example.parameters;
        if (Number.isFinite(fwhmX)) $("fwhmX").value = String(fwhmX);
        if (Number.isFinite(fwhmY)) $("fwhmY").value = String(fwhmY);
        if (Number.isFinite(fwhmZ)) $("fwhmZ").value = String(fwhmZ);
      }
      clearOutputs();
      syncMethodControls();
      progress.setProgress(0);
      status(`${example.label} loaded`);
    } catch (error) {
      if (showedNew && priorPet) {
        void showVolume({ file: priorPet.file }).catch(() => {});
      }
      progress.reset();
      throw error;
    } finally {
      loading = null;
      finish(operation);
    }
  });
}

/** Run PETPVC inside a dedicated Web Worker; cancelling terminates it immediately. */
function runPetpvcInWorker(message, transfer, abortSignal) {
  abortSignal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(petpvcWorkerUrl, { type: "module" });
    const stop = () => {
      abortSignal.removeEventListener("abort", abort);
      worker.terminate();
    };
    const abort = () => {
      stop();
      reject(abortSignal.reason);
    };
    abortSignal.addEventListener("abort", abort, { once: true });
    worker.onerror = (event) => {
      stop();
      reject(new Error(event.message || "The PETPVC worker failed to start."));
    };
    worker.onmessageerror = () => {
      stop();
      reject(new Error("The PETPVC worker returned an unreadable message."));
    };
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") {
        if (Number.isFinite(data.value)) progress.setProgress(data.value);
        if (data.message) $("statusText").textContent = data.message;
        return;
      }
      stop();
      if (data.type === "error") reject(new Error(data.message || "PETPVC processing failed."));
      else resolve(data);
    };
    worker.postMessage({ id: 1, ...message }, transfer);
  });
}

function formSettings() {
  return petpvcSettings({
    method: $("method").value,
    fwhmX: $("fwhmX").valueAsNumber,
    fwhmY: $("fwhmY").valueAsNumber,
    fwhmZ: $("fwhmZ").valueAsNumber,
    iterations: $("iterations").valueAsNumber,
  });
}

function showSettings(settings) {
  $("method").value = settings.method;
  $("fwhmX").value = String(settings.fwhmX);
  $("fwhmY").value = String(settings.fwhmY);
  $("fwhmZ").value = String(settings.fwhmZ);
  if (methodUsesIterations(settings.method)) {
    $("iterations").value = String(settings.iterations);
  }
  syncMethodControls();
}

async function runCorrection(abortSignal, settings = formSettings()) {
  if (!pet) throw new Error("Load a static 3D PET volume before running PETPVC.");
  if (methodRequiresMask(settings.method) && !mask) {
    throw new Error(`Method ${settings.method} requires a co-registered parcellation mask.`);
  }
  if (mask) {
    const mismatch = gridMismatchRefusal(pet.meta, mask.meta);
    if (mismatch) throw new Error(mismatch);
  }

  const operation = begin(`Running ${METHOD_LABELS[settings.method]}…`, abortSignal);
  running = operation.controller;
  const current = operation.controller.signal;
  clearOutputs();
  try {
    const started = performance.now();
    const petCopy = pet.bytes.slice().buffer;
    const maskCopy = mask ? mask.bytes.slice().buffer : null;
    const transfer = maskCopy ? [petCopy, maskCopy] : [petCopy];

    const result = await runPetpvcInWorker(
      {
        petBytes: petCopy,
        maskBytes: maskCopy,
        method: settings.method,
        fwhmMm: settings.fwhmMm,
        iterations: settings.iterations,
        labelNames: exampleLabelNames,
      },
      transfer,
      current,
    );
    current.throwIfAborted();
    const seconds = (performance.now() - started) / 1000;

    for (const warning of result.warnings ?? []) log.log(`Warning: ${warning}`, "info");

    const artifacts = [];
    const resultRows = {
      input_pet: { description: "Input PET", isInput: true, file: pet.file },
    };
    if (mask && mask.meta.kind === "discrete") {
      resultRows.input_mask = {
        description: "Parcellation overlay",
        isInput: true,
        file: mask.file,
        overlayOn: pet.file,
        overlayOptions: { colormap: "plasma", opacity: 0.45, calMin: 0.5 },
      };
    }

    const methodTag = settings.method.toLowerCase();
    let correctedFile = null;
    if (result.correctedNiftiBuffer) {
      const rawNifti = new Uint8Array(result.correctedNiftiBuffer);
      correctedFile = await gzipFile(rawNifti, outputFileName(pet.file.name, `pvc_${methodTag}`, ".nii.gz"), current);
      artifacts.push({ role: "corrected_pet", file: correctedFile });
      resultRows.corrected_pet = {
        description: `Corrected PET (${settings.method})`,
        file: correctedFile,
      };
    }

    let csvFile = null;
    if (result.regionalCsv) {
      csvFile = new File(
        [result.regionalCsv],
        outputFileName(pet.file.name, `pvc_${methodTag}_regions`, ".csv"),
        { type: "text/csv" },
      );
      artifacts.push({ role: "regional_means", file: csvFile });
      resultRows.regional_means = {
        description: "Regional uptake (CSV)",
        file: csvFile,
      };
    }

    let tsvFile = null;
    if (result.nativeGtmTsv) {
      tsvFile = new File(
        [result.nativeGtmTsv],
        outputFileName(pet.file.name, "gtm", ".tsv"),
        { type: "text/tab-separated-values" },
      );
      artifacts.push({ role: "gtm_tsv", file: tsvFile });
      resultRows.gtm_tsv = {
        description: "GTM table (TSV)",
        file: tsvFile,
      };
    }

    if (result.gtmMatrixJson) {
      const matrixFile = new File(
        [result.gtmMatrixJson],
        outputFileName(pet.file.name, "gtm_matrix", ".json"),
        { type: "application/json" },
      );
      artifacts.push({ role: "gtm_matrix", file: matrixFile });
      resultRows.gtm_matrix = {
        description: "GTM matrix (JSON)",
        file: matrixFile,
      };
    }

    if (result.regionalRows?.length) {
      renderRegionsView({
        method: settings.method,
        rows: result.regionalRows,
        conditionNumber: result.conditionNumber,
        warnings: result.warnings,
        csvFile,
        tsvFile,
      });
    }

    if (correctedFile) {
      await showVolume({ file: correctedFile }, { signal: current });
    } else if (result.regionalRows?.length) {
      toolbar.querySelector('.nd-view-tab[data-view="regions"]')?.click();
    }
    current.throwIfAborted();

    outputs = resultRows;
    results.render(resultRows);
    $("outputSection").open = true;

    const runProvenance = provenance({
      petName: pet.file.name,
      maskName: mask?.file.name ?? null,
      maskKind: mask?.meta.kind ?? null,
      settings,
      conditionNumber: result.conditionNumber,
      zeroDenominatorVoxels: result.zeroDenominatorVoxels,
    });
    log.log(`Completed ${settings.method} in ${seconds.toFixed(2)} s. Native equivalent: ${runProvenance.nativeCommand}`, "info");
    const doneMessage = `${settings.method} partial volume correction ready`;
    progress.end(doneMessage);
    status(doneMessage);

    return {
      artifacts,
      provenance: {
        ...runProvenance,
        seconds: Number(seconds.toFixed(2)),
        regionalRows: result.regionalRows,
        warnings: result.warnings,
      },
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    running = null;
    finish(operation);
  }
}

function report(error) {
  status(error.name === "AbortError" ? "Cancelled" : error.message, error.name !== "AbortError");
}

function importPet(files) {
  exampleControl.cancel();
  return loadPetFiles(files).catch((error) => {
    if (error.name !== "AbortError" && pet) {
      status(`${error.message} (keeping ${pet.file.name})`, true);
      return;
    }
    report(error);
  });
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  running?.abort();
};

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importPet(Promise.resolve(files));
});
bindFileDrop($("dropZone"), importPet);

// Handle same-turn Undo replay from pageDrop (`nd-replace` + `change`) even when maskField
// was just disabled synchronously by the preceding `imageInput` Undo handler.
let replacingMask = false;
maskField.input.addEventListener("nd-replace", () => {
  replacingMask = true;
});
maskField.input.addEventListener("change", (event) => {
  if (!replacingMask) return;
  replacingMask = false;
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  event.stopImmediatePropagation();
  if (files.length) {
    void loadMaskFiles(Promise.resolve(files), undefined, { labelNames: null }).catch((error) => {
      syncInputFiles("maskInput", mask ? [mask.file] : []);
      report(error);
    });
  } else {
    void enqueueLoad(async () => {
      clearMask();
      clearOutputs({ restoreViewer: true });
    });
  }
}, true);

maskField.onFiles((files) => {
  void loadMaskFiles(files, undefined, { labelNames: null }).catch((error) => {
    syncInputFiles("maskInput", mask ? [mask.file] : []);
    report(error);
  });
});

$("clearMask").onclick = () => {
  clearMask();
  clearOutputs({ restoreViewer: true });
  status("Parcellation mask removed");
};

$("method").addEventListener("change", () => {
  clearOutputs({ restoreViewer: true });
  syncMethodControls();
});

for (const id of ["fwhmX", "fwhmY", "fwhmZ", "iterations"]) {
  $(id).addEventListener("change", () => {
    clearOutputs({ restoreViewer: true });
  });
}

$("downloadCsvBtn").onclick = () => {
  if (lastReport?.csvFile) downloadFile(lastReport.csvFile);
};

$("downloadTsvBtn").onclick = () => {
  if (lastReport?.tsvFile) downloadFile(lastReport.tsvFile);
};

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal: abortSignal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const petFiles = [];
    const maskFiles = [];
    for (let i = 0; i < example.files.length; i++) {
      if (example.files[i].role === "mask") maskFiles.push(files[i]);
      else petFiles.push(files[i]);
    }
    await loadExampleAtomic(example, petFiles, maskFiles, abortSignal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = formSettings();
  } catch (error) {
    $("advancedSettings").open = true;
    report(error);
    return;
  }
  void runCorrection(undefined, settings).catch(report);
});

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    correct: async ({ inputs, inputDetails, parameters, signal: abortSignal }) => {
      const settings = petpvcSettings(parameters);
      showSettings(settings);
      await loadPetFiles(Promise.resolve(imageFiles(inputs, inputDetails)), abortSignal);
      if (inputs.mask?.length) {
        let matchedLabelNames = null;
        if (inputs.mask.length === 1) {
          const digest = await sha256Hex(new Uint8Array(await inputs.mask[0].arrayBuffer()));
          const matchedExample = examples.find((ex) =>
            ex.files.some((f) => f.role === "mask" && f.sha256 === digest),
          );
          matchedLabelNames = matchedExample?.labelNames ?? null;
        }
        await loadMaskFiles(Promise.resolve(inputs.mask), abortSignal, {
          labelNames: matchedLabelNames,
        });
      } else {
        clearMask();
      }
      return runCorrection(abortSignal, settings);
    },
  },
});

syncMethodControls();

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  running?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs });
