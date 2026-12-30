import { sendHandoff } from "@neurodesk/webapp-components/handoff";
// CBCT-to-Ceph: calibrated lateral, half-skull, and PA cephalogram DRR synthesizer
// running off-main-thread in a cancellable Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./cbct-ceph.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { imageFiles, registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  assertNiftiFileSize,
  assertTotalInputSize,
} from "@neurodesk/dental-core";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  SettingsError,
  isVerifiedSkullPhantom,
  readSettings,
} from "./config.js";
import {
  computeFrankfortAngles,
  getDemoFrankfortLandmarks,
} from "./core/cbctCeph.js";
import { createCbctCephViewer } from "./viewer.js";
import { renderCephReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const REORIENTATION_FIELDS = new Set(["yawDeg", "pitchDeg", "rollDeg"]);
const ADVANCED_FIELDS = new Set([
  "sourceToMidplaneMm",
  "midplaneToDetectorMm",
  "detectorMmPerPx",
  "slabOverlapMm",
  "gamma",
]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Siddon ray-sum CBCT-to-Cephalogram synthesizer",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "ceph", label: "Cephalogram", active: true },
    { id: "raw", label: "Raw DRR" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Cephalogram view",
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
$("viewer").prepend(toolbar);

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Application state
let input = null; // { file, volume, sha256, isVerifiedPhantom }
let customFrankfortLandmarks = null;
let run = null; // { synthesis, inputName, record, files, csvText }
let loading = null;
let running = null;
let sendingProjection;
$("traceProjection").onclick = async () => {
  if (!run || running || sendingProjection) return;
  const controller = new AbortController();
  sendingProjection = controller;
  $("traceProjection").disabled = true;
  try {
    const { width, height, midplaneMmPerPx, view } = run.synthesis;
    const scale = new File([JSON.stringify({ width, height, midplaneMmPerPx, view })], "midplane.json", { type: "application/json" });
    await sendHandoff({
      source: { app: "cbct-ceph", title: "CBCT to Ceph" },
      target: view === "pa" ? "pa-ceph" : "ceph-tracer",
      files: [run.files.raw_png.file, scale],
      signal: controller.signal,
    });
  } catch (error) {
    if (!controller.signal.aborted) status(error.message, true);
  } finally {
    sendingProjection = null;
    $("traceProjection").disabled = false;
  }
};
let loadSeq = 0;
let activeView = "ceph";
let workerMessageId = 0;

function makeSupersededError() {
  return new DOMException("Superseded", "AbortError");
}

function isSupersededError(error) {
  return error?.name === "AbortError" && error?.message === "Superseded";
}

function readArrayBufferAbortable(file, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    signal?.addEventListener("abort", onAbort, { once: true });
    file.arrayBuffer().then(
      (buffer) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(buffer);
      },
      (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function resolveSingleNiftiFile(files, signal) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Choose a 3D CBCT NIfTI volume or a single DICOM series.");
  }

  // Enforce total input size limit BEFORE reading bytes or invoking dcm2niix.
  assertTotalInputSize(files);

  const isSingleNifti = files.length === 1 && /\.nii(\.gz)?$/i.test(files[0].name);
  if (isSingleNifti) {
    const [file] = files;
    assertNiftiFileSize(file.size);
    return file;
  }

  const hasNonNifti = files.some((f) => !/\.nii(\.gz)?$/i.test(f.name));
  if (hasNonNifti) {
    progress.setProgress(0.1, "Converting DICOM series to NIfTI-1…");
    log.log(`Converting ${files.length} input file(s) via dcm2niix…`, "info", "technical");
  }
  const converted = await readImageFiles(files, { signal });
  signal?.throwIfAborted();
  if (converted.length === 0) {
    throw new Error(
      "No 3D NIfTI volume could be produced. Choose one NIfTI file or a single DICOM series.",
    );
  }
  if (converted.length > 1) {
    throw new Error(
      `Expected one 3D CBCT volume or a single DICOM series, but found ${converted.length} volumes. Select one series at a time.`,
    );
  }
  const [niftiFile] = converted;
  assertNiftiFileSize(niftiFile.size);
  return niftiFile;
}

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function reportError(error) {
  if (error instanceof SettingsError) {
    if (REORIENTATION_FIELDS.has(error.field)) $("reorientationSettings").open = true;
    if (ADVANCED_FIELDS.has(error.field)) $("advancedSettings").open = true;
    $(error.field)?.focus();
  }
  status(
    error.name === "AbortError" ? "Cancelled" : error.message,
    error.name !== "AbortError",
  );
}

function syncCommittedFiles(cancelPending = false) {
  $("imageInput").dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: {
        files: input ? [input.file] : [],
        ...(cancelPending ? { cancelPending: true } : {}),
      },
    }),
  );
}

function activeFrankfortLandmarks() {
  if (customFrankfortLandmarks) return customFrankfortLandmarks;
  if (input?.isVerifiedPhantom) return getDemoFrankfortLandmarks();
  return null;
}

// ---------------------------------------------------------------------------------------------
// Interactive Canvas 2D viewer

const canvas = $("canvas");

function blockCanvasInteractionWhileBusy(event) {
  if (loading || running) {
    event.stopImmediatePropagation();
  }
}
canvas.addEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);

const viewer = createCbctCephViewer(canvas, {
  onHover: ({ col, row, xMm, yMm, value }) => {
    if (!run) return;
    const { synthesis } = run;
    $("location").textContent = `${synthesis.viewLabel} · px (${col}, ${row}) · midsagittal (${xMm.toFixed(1)}, ${yMm.toFixed(1)} mm) · val ${value.toFixed(2)}`;
  },
});

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (showReport) {
    renderCephReport($("report"), run);
  } else {
    viewer.setViewMode(viewId);
  }
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Synthesize a cephalogram to inspect the calibration report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

// ---------------------------------------------------------------------------------------------
// Controls and results

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "annotated_png") setView("ceph");
    else if (stage === "raw_png") setView("raw");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function formValues() {
  return {
    view: $("viewSelect").value,
    geometry: $("geometrySelect").value,
    mode: $("modeSelect").value,
    sourceToMidplaneMm: $("sourceToMidplaneMm").value,
    midplaneToDetectorMm: $("midplaneToDetectorMm").value,
    yawDeg: $("yawDeg").value,
    pitchDeg: $("pitchDeg").value,
    rollDeg: $("rollDeg").value,
    detectorMmPerPx: $("detectorMmPerPx").value,
    gamma: $("gamma").value,
    invertPolarity: $("invertPolarity").checked,
    slabOverlapMm: $("slabOverlapMm").value,
  };
}

function applyFormSettings(settings) {
  $("viewSelect").value = settings.view;
  $("geometrySelect").value = settings.geometry;
  $("modeSelect").value = settings.mode;
  $("sourceToMidplaneMm").value = String(settings.sourceToMidplaneMm);
  $("midplaneToDetectorMm").value = String(settings.midplaneToDetectorMm);
  $("yawDeg").value = String(settings.yawDeg);
  $("pitchDeg").value = String(settings.pitchDeg);
  $("rollDeg").value = String(settings.rollDeg);
  $("detectorMmPerPx").value = String(settings.detectorMmPerPx);
  $("gamma").value = String(settings.gamma);
  $("invertPolarity").checked = Boolean(settings.invertPolarity);
  $("slabOverlapMm").value = String(settings.slabOverlapMm);
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  const hasFrankfort = Boolean(activeFrankfortLandmarks());
  results.inert = busy;
  viewer.setLocked(busy);

  for (const id of [
    "imageInput",
    "viewSelect",
    "geometrySelect",
    "modeSelect",
    "sourceToMidplaneMm",
    "midplaneToDetectorMm",
    "yawDeg",
    "pitchDeg",
    "rollDeg",
    "detectorMmPerPx",
    "slabOverlapMm",
    "gamma",
    "invertPolarity",
  ]) {
    $(id).disabled = busy;
  }

  $("levelFrankfortBtn").disabled = busy || !hasInput || !hasFrankfort;
  $("levelFrankfortBtn").textContent = input?.isVerifiedPhantom
    ? "Level to Frankfort (demo)"
    : "Level to Frankfort";
  $("resetAnglesBtn").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
}

function clearRun({ resetView = true } = {}) {
  sendingProjection?.abort();
  $("traceProjection").hidden = true;
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  viewer.setSynthesis(null);
  if (input) {
    $("location").textContent = `${input.file.name} · ${input.volume.dims.join("×")} · ready to synthesize`;
  } else {
    $("location").textContent = "";
  }
  setView(resetView || activeView === "report" ? "ceph" : activeView);
}

function clearStaleRun() {
  if (!run) return;
  clearRun({ resetView: false });
}

function beginOperation(message, signal) {
  if (loading || running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  progress.begin(message);
  status(message, false, "technical");
  return { controller, release: () => signal?.removeEventListener("abort", abort) };
}

function finishOperation(operation) {
  operation.release();
  progress.stopTimer();
  progress.setCancellable(false);
  updateControls();
}

// ---------------------------------------------------------------------------------------------
// Cancellable Web Worker execution

function runInWorker(message, { signal, onProgress, transfer = [] } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: "module" });
    const id = ++workerMessageId;
    const stop = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      stop();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (event) => {
      stop();
      reject(new Error(event.message || "The CBCT-to-Ceph worker failed."));
    };
    worker.onmessage = ({ data }) => {
      if (data.id !== id) return;
      if (data.type === "progress") {
        onProgress?.(data.value, data.message);
        return;
      }
      stop();
      if (data.type === "error") reject(new Error(data.message));
      else resolve(data.result);
    };
    worker.postMessage({ id, ...message }, transfer);
  });
}

// ---------------------------------------------------------------------------------------------
// Volume loading (size guard BEFORE arrayBuffer/DICOM conversion, monotonic loadSeq superseding)

async function loadFiles(
  filesSource,
  signal,
  {
    message = "Loading CBCT volume…",
    restoreOnError = true,
    supersedeLoading = false,
    rethrowSuperseded = true,
  } = {},
) {
  const mySeq = ++loadSeq;
  if (supersedeLoading && loading && !running) {
    const prevLoading = loading;
    loading = null;
    prevLoading.abort(makeSupersededError());
  }
  let operation;
  try {
    operation = beginOperation(message, signal);
  } catch (error) {
    if (restoreOnError && mySeq === loadSeq) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw error;
  }
  loading = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  try {
    const files =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const file = await resolveSingleNiftiFile(files, current);
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const arrayBuffer = await readArrayBufferAbortable(file, current);
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();
    const bytes = new Uint8Array(arrayBuffer);

    const decoded = await runInWorker(
      { action: "decode", bytes },
      {
        signal: current,
        transfer: [bytes.buffer],
        onProgress: (value, msg) => {
          if (mySeq !== loadSeq) return;
          progress.setProgress(value, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const { volume, sha256 } = decoded;
    const verifiedPhantom = isVerifiedSkullPhantom(file.name, sha256);
    const matchedExample = examples.find(({ files }) => files[0].name === file.name && files[0].sha256 === sha256);
    if (matchedExample?.automation?.parameters) applyFormSettings(readSettings(matchedExample.automation.parameters));
    const isBoneFraction = matchedExample?.id === "halle-skull-bone";

    input = {
      file,
      volume,
      sha256,
      isVerifiedPhantom: verifiedPhantom,
      boneFraction: isBoneFraction,
    };
    customFrankfortLandmarks = null;

    $("yawDeg").value = "0";
    $("pitchDeg").value = "0";
    $("rollDeg").value = "0";

    clearRun();
    viewer.setVolume(volume);
    $("emptyState").hidden = true;
    syncCommittedFiles(false);

    const spStr = volume.spacing.map((s) => s.toFixed(2)).join("×");
    const fhTag = isBoneFraction
      ? "bone fraction · no mandible"
      : verifiedPhantom
        ? "demo FH landmarks available"
        : "manual Euler reorientation";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${volume.dims.join("×")} · ${spStr} mm (${volume.affineSource}) · ${fhTag}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    for (const w of volume.warnings || []) {
      log.log(w, "warn", "technical");
    }

    const readyMsg = verifiedPhantom
      ? `${file.name} loaded (verified synthetic skull phantom) · ready to synthesize`
      : `${file.name} loaded · ready to synthesize cephalogram`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${volume.dims.join("×")}, spacing ${spStr} mm, ${volume.affineSource}, sha256 ${sha256.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (mySeq !== loadSeq || isSupersededError(error)) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    operation.release();
    if (loading === operation.controller) {
      loading = null;
    }
    if (mySeq === loadSeq) {
      progress.stopTimer();
      progress.setCancellable(false);
      updateControls();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Cephalogram DRR synthesis in Web Worker

async function synthesizeCephalogram(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a 3D CBCT NIfTI volume or DICOM series first.");
  const settings = readSettings(rawSettings);

  if (settings.frankfortLandmarks) {
    customFrankfortLandmarks = settings.frankfortLandmarks;
  }

  let effectiveSettings = { ...settings };
  if (settings.levelToFrankfort) {
    const landmarks = settings.frankfortLandmarks ?? activeFrankfortLandmarks();
    if (!landmarks) {
      throw new Error(
        "Frankfort auto-leveling requires the verified synthetic skull phantom or supplied RAS Frankfort landmarks.",
      );
    }
    const fh = computeFrankfortAngles(landmarks);
    effectiveSettings = {
      ...effectiveSettings,
      yawDeg: fh.yawDeg,
      pitchDeg: fh.pitchDeg,
      rollDeg: fh.rollDeg,
      frankfortLandmarks: landmarks,
    };
    applyFormSettings(effectiveSettings);
  }

  const operation = beginOperation(
    `Synthesizing ${effectiveSettings.view} cephalogram for ${input.file.name}…`,
    signal,
  );
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });

  try {
    const started = performance.now();

    const { synthesis } = await runInWorker(
      {
        action: "synthesize",
        volume: input.volume,
        options: {
          boneFraction: input.boneFraction,
          view: effectiveSettings.view,
          geometry: effectiveSettings.geometry,
          mode: effectiveSettings.mode,
          sourceToMidplaneMm: effectiveSettings.sourceToMidplaneMm,
          midplaneToDetectorMm: effectiveSettings.midplaneToDetectorMm,
          yawDeg: effectiveSettings.yawDeg,
          pitchDeg: effectiveSettings.pitchDeg,
          rollDeg: effectiveSettings.rollDeg,
          detectorMmPerPx: effectiveSettings.detectorMmPerPx,
          gamma: effectiveSettings.gamma,
          invertPolarity: effectiveSettings.invertPolarity,
          slabOverlapMm: effectiveSettings.slabOverlapMm,
          levelToFrankfort: effectiveSettings.levelToFrankfort,
          frankfortLandmarks: effectiveSettings.frankfortLandmarks,
        },
      },
      {
        signal: current,
        onProgress: (value, msg) => {
          progress.setProgress(value * 0.92, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const { record, files, csvText } = buildOutputFiles(synthesis, {
      inputName: input.file.name,
      inputSha256: input.sha256,
      isVerifiedPhantom: input.isVerifiedPhantom,
      warnings: input.volume.warnings || [],
    });

    run = {
      synthesis,
      inputName: input.file.name,
      record,
      files,
      csvText,
    };

    renderCephReport($("report"), run);
    results.render(run.files);
    $("traceProjection").textContent = synthesis.view === "pa" ? "Open in PA Ceph" : "Open in Ceph Tracer";
    $("traceProjection").hidden = false;
    $("outputSection").open = true;
    viewer.setSynthesis(synthesis);

    const seconds = (performance.now() - started) / 1000;
    const done = `Cephalogram ready · ${synthesis.viewLabel} · ${synthesis.geometry} (${synthesis.magnificationFactor.toFixed(4)}×) · ${synthesis.midplaneMmPerPx.toFixed(3)} mm/px midsagittal`;
    $("location").textContent = `${synthesis.viewLabel} · ${synthesis.width}×${synthesis.height} px · ${synthesis.magnificationFactor.toFixed(4)}× · ${synthesis.midplaneMmPerPx.toFixed(3)} mm/px (midsagittal)`;
    log.log(
      `${done} · ${synthesis.width}×${synthesis.height} px · 50 mm bar = ${synthesis.scaleBar.bar50MmPx} px`,
      "info",
      "analysis",
    );
    log.log(
      `Synthesized Siddon DRR (${synthesis.mode}) in ${seconds.toFixed(2)} s`,
      "info",
      "technical",
    );
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(run.files).map(([role, { file }]) => ({ role, file })),
      provenance: run.record,
    };
  } catch (error) {
    run = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    if (running === operation.controller) {
      running = null;
    }
    finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and WebMCP automation

function importFiles(files) {
  if (loading && !running) {
    loadSeq += 1;
    const prevLoading = loading;
    loading = null;
    prevLoading.abort(makeSupersededError());
  }
  if (!running) {
    exampleControl.cancel();
  }
  return loadFiles(files, undefined, {
    restoreOnError: true,
    supersedeLoading: true,
    rethrowSuperseded: false,
  }).catch((error) => {
    if (isSupersededError(error)) return;
    reportError(error);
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
  if (files.length) void importFiles(Promise.resolve(files));
});

for (const id of [
  "viewSelect",
  "geometrySelect",
  "modeSelect",
  "sourceToMidplaneMm",
  "midplaneToDetectorMm",
  "yawDeg",
  "pitchDeg",
  "rollDeg",
  "detectorMmPerPx",
  "slabOverlapMm",
  "gamma",
  "invertPolarity",
]) {
  $(id).addEventListener("change", () => clearStaleRun());
  if ($(id).tagName === "INPUT" && $(id).type !== "checkbox") {
    $(id).addEventListener("input", () => clearStaleRun());
  }
}

$("levelFrankfortBtn").addEventListener("click", () => {
  const landmarks = activeFrankfortLandmarks();
  if (!landmarks) return;
  try {
    const angles = computeFrankfortAngles(landmarks);
    $("yawDeg").value = String(angles.yawDeg);
    $("pitchDeg").value = String(angles.pitchDeg);
    $("rollDeg").value = String(angles.rollDeg);
    clearStaleRun();
    status(
      `Frankfort Horizontal leveled: yaw ${angles.yawDeg}°, pitch ${angles.pitchDeg}°, roll ${angles.rollDeg}°`,
      false,
      "analysis",
    );
  } catch (error) {
    reportError(error);
  }
});

$("resetAnglesBtn").addEventListener("click", () => {
  $("yawDeg").value = "0";
  $("pitchDeg").value = "0";
  $("rollDeg").value = "0";
  clearStaleRun();
  status("Head reorientation angles reset to 0°", false, "analysis");
});

$("zoomInBtn").addEventListener("click", () => viewer.zoomBy(1.25));
$("zoomOutBtn").addEventListener("click", () => viewer.zoomBy(0.8));
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    await loadFiles(
      async (loadSignal) => {
        const files = await fetchFiles();
        assertCurrent();
        loadSignal.throwIfAborted();
        return files;
      },
      signal,
      {
        message: `Loading ${example.label}…`,
        restoreOnError: true,
        supersedeLoading: true,
        rethrowSuperseded: true,
      },
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void synthesizeCephalogram(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    run: async ({ inputs, inputDetails, parameters, signal }) => {
      await loadFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal, {
        rethrowSuperseded: true,
      });
      const overrides = Object.fromEntries(
        Object.entries(parameters ?? {}).filter(([, value]) => value !== undefined),
      );
      const merged = readSettings({ ...formValues(), ...overrides });
      applyFormSettings(merged);
      viewer.render();
      return synthesizeCephalogram(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);
  exampleControl.destroy();
  viewer.destroy();
  loading?.abort();
  running?.abort();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
