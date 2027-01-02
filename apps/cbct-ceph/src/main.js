// CBCT-to-Ceph: calibrated lateral, half-skull, and PA cephalogram DRR synthesizer
// running off-main-thread in a cancellable Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { sendHandoff } from "@neurodesk/webapp-components/handoff";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { imageFiles } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { assertTotalInputSize } from "@neurodesk/dental-core";
import { blockCanvasInteractionWhileBusy } from "@neurodesk/dental-core/landmarks";
import {
  loadCbctVolume,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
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

const REORIENTATION_FIELDS = new Set(["yawDeg", "pitchDeg", "rollDeg"]);

let input = null; // { file, volume, sha256, isVerifiedPhantom, boneFraction }
let customFrankfortLandmarks = null;
let sendingProjection = null;
let loadSeq = 0;

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded", "AbortError"), { superseded: true });
}

function isSupersededError(error) {
  return Boolean(error?.superseded) || (error?.name === "AbortError" && error?.message === "Superseded");
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Siddon ray-sum CBCT-to-Cephalogram synthesizer",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  }),
  log: createConsole({
    id: "technicalLog",
    resizable: true,
    channels: [
      { id: "analysis", label: "Analysis" },
      { id: "technical", label: "Technical" },
    ],
  }),
  info: createInfoDialog(),
  canvasId: "canvas",
  defaultView: "ceph",
  channels: true,
  SettingsError,
  advancedFields: [
    "sourceToMidplaneMm",
    "midplaneToDetectorMm",
    "detectorMmPerPx",
    "slabOverlapMm",
    "gamma",
  ],
  reportEmptyMessage: "Synthesize a cephalogram to inspect the calibration report",
  resultViewForStage: (stage) => (stage === "annotated_png" ? "ceph" : stage === "raw_png" ? "raw" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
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
  onViewChange: (viewId, { showReport }) => {
    if (showReport) {
      const currentRun = ws.getRun();
      if (currentRun) renderCephReport(ws.$("report"), currentRun);
    } else {
      viewer?.setViewMode(viewId);
    }
  },
  onClearRun: () => {
    sendingProjection?.abort();
    ws.$("traceProjection").hidden = true;
    viewer?.setSynthesis(null);
    ws.$("location").textContent = input
      ? `${input.file.name} · ${input.volume.dims.join("×")} · ready to synthesize`
      : "";
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

function reportError(error) {
  if (error instanceof SettingsError && REORIENTATION_FIELDS.has(error.field)) {
    $("reorientationSettings").open = true;
  }
  ws.reportError(error);
}

$("traceProjection").onclick = async () => {
  const currentRun = ws.getRun();
  if (!currentRun || ws.isRunning() || sendingProjection) return;
  const controller = new AbortController();
  sendingProjection = controller;
  $("traceProjection").disabled = true;
  try {
    const { width, height, midplaneMmPerPx, view } = currentRun.synthesis;
    const scale = new File(
      [JSON.stringify({ width, height, midplaneMmPerPx, view })],
      "midplane.json",
      { type: "application/json" },
    );
    await sendHandoff({
      source: { app: "cbct-ceph", title: "CBCT to Ceph" },
      target: view === "pa" ? "pa-ceph" : "ceph-tracer",
      files: [currentRun.files.raw_png.file, scale],
      signal: controller.signal,
    });
  } catch (error) {
    if (!controller.signal.aborted) ws.status(error.message, true);
  } finally {
    sendingProjection = null;
    $("traceProjection").disabled = false;
  }
};

function activeFrankfortLandmarks() {
  if (customFrankfortLandmarks) return customFrankfortLandmarks;
  if (input?.isVerifiedPhantom) return getDemoFrankfortLandmarks();
  return null;
}

// ---------------------------------------------------------------------------------------------
// Interactive Canvas 2D viewer

const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy));

const viewer = createCbctCephViewer(canvas, {
  onHover: ({ col, row, xMm, yMm, value }) => {
    const currentRun = ws.getRun();
    if (!currentRun) return;
    const { synthesis } = currentRun;
    $("location").textContent = `${synthesis.viewLabel} · px (${col}, ${row}) · midsagittal (${xMm.toFixed(1)}, ${yMm.toFixed(1)} mm) · val ${value.toFixed(2)}`;
  },
});
ws.onDestroy(() => viewer.destroy());

// ---------------------------------------------------------------------------------------------
// Controls and settings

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
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  const hasFrankfort = Boolean(activeFrankfortLandmarks());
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
  $("runButton").disabled = busy || !hasInput;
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
  if (ws.isRunning()) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  const mySeq = ++loadSeq;
  if (supersedeLoading && ws.isLoading()) {
    ws.abortLoading(makeSupersededError());
  }
  let operation;
  try {
    operation = ws.beginOperation("load", message, signal);
  } catch (error) {
    if (restoreOnError && mySeq === loadSeq) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw error;
  }
  const current = operation.signal;
  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const loaded = await loadCbctVolume(rawFiles, {
      readImageFiles,
      signal: current,
      decode: false,
      computeSha256: false,
      onProgress: (v, msg) => ws.progress.setProgress(v, msg),
      onLog: (msg) => ws.logLine(msg, "info", "technical"),
    });
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const decoded = await runInWorker(
      workerUrl,
      { action: "decode", bytes: loaded.bytes },
      {
        signal: current,
        transfer: [loaded.bytes.buffer],
        errorLabel: "The CBCT-to-Ceph worker failed.",
        onProgress: (value, msg) => {
          if (mySeq !== loadSeq) return;
          ws.progress.setProgress(value, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const { volume, sha256 } = decoded;
    if (loaded.seriesWarning) {
      volume.warnings = [loaded.seriesWarning, ...(volume.warnings || [])];
    }
    const verifiedPhantom = isVerifiedSkullPhantom(loaded.file.name, sha256);
    const matchedExample = examples.find(
      ({ files }) => files[0].name === loaded.file.name && files[0].sha256 === sha256,
    );
    if (matchedExample?.automation?.parameters) {
      applyFormSettings(readSettings(matchedExample.automation.parameters));
    }
    const isBoneFraction = matchedExample?.id === "halle-skull-bone";

    input = {
      file: loaded.file,
      volume,
      sha256,
      isVerifiedPhantom: verifiedPhantom,
      boneFraction: isBoneFraction,
    };
    customFrankfortLandmarks = null;

    $("yawDeg").value = "0";
    $("pitchDeg").value = "0";
    $("rollDeg").value = "0";

    ws.clearRun();
    viewer.setVolume(volume);
    ws.setEmptyStateHidden(true);
    ws.syncCommittedFiles("imageInput", [loaded.file]);

    const spStr = volume.spacing.map((s) => s.toFixed(2)).join("×");
    const fhTag = isBoneFraction
      ? "bone fraction · no mandible"
      : verifiedPhantom
        ? "demo FH landmarks available"
        : "manual Euler reorientation";
    ws.setFileInfo(
      "fileInfo",
      "dropZone",
      `${loaded.file.name} · ${volume.dims.join("×")} · ${spStr} mm (${volume.affineSource}) · ${fhTag}`,
    );
    ws.progress.setProgress(0);

    for (const w of volume.warnings || []) {
      ws.logLine(w, "warn", "technical");
    }

    const readyMsg = verifiedPhantom
      ? `${loaded.file.name} loaded (verified synthetic skull phantom) · ready to synthesize`
      : `${loaded.file.name} loaded · ready to synthesize cephalogram`;
    ws.status(readyMsg);
    ws.logLine(
      `Loaded ${loaded.file.name} (${volume.dims.join("×")}, spacing ${spStr} mm, ${volume.affineSource}, sha256 ${sha256.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (mySeq !== loadSeq || isSupersededError(error)) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) {
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw error;
  } finally {
    if (mySeq === loadSeq) ws.finishOperation(operation);
    else operation.release();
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

  const operation = ws.beginOperation(
    "run",
    `Synthesizing ${effectiveSettings.view} cephalogram for ${input.file.name}…`,
    signal,
  );
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();

    const { synthesis } = await runInWorker(
      workerUrl,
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
        errorLabel: "The CBCT-to-Ceph worker failed.",
        onProgress: (value, msg) => {
          ws.progress.setProgress(value * 0.92, msg);
          ws.logLine(msg, "info", "technical");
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

    const seconds = (performance.now() - started) / 1000;
    const done = `Cephalogram ready · ${synthesis.viewLabel} · ${synthesis.geometry} (${synthesis.magnificationFactor.toFixed(4)}×) · ${synthesis.midplaneMmPerPx.toFixed(3)} mm/px midsagittal`;

    const pub = ws.publishRun(
      { synthesis, inputName: input.file.name, record, files, csvText },
      {
        files,
        provenance: record,
        renderReport: (el, data) => renderCephReport(el, data),
        statusMessage: done,
        analysisLog: `${done} · ${synthesis.width}×${synthesis.height} px · 50 mm bar = ${synthesis.scaleBar.bar50MmPx} px`,
        technicalLog: `Synthesized Siddon DRR (${synthesis.mode}) in ${seconds.toFixed(2)} s`,
      },
    );

    $("traceProjection").textContent = synthesis.view === "pa" ? "Open in PA Ceph" : "Open in Ceph Tracer";
    $("traceProjection").hidden = false;
    viewer.setSynthesis(synthesis);
    $("location").textContent = `${synthesis.viewLabel} · ${synthesis.width}×${synthesis.height} px · ${synthesis.magnificationFactor.toFixed(4)}× · ${synthesis.midplaneMmPerPx.toFixed(3)} mm/px (midsagittal)`;

    return pub;
  } catch (error) {
    ws.clearRun({ resetView: false });
    ws.progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// User events and WebMCP automation

ws.bindFileInput(
  "imageInput",
  (files) => {
    if (!ws.isRunning()) ws.exampleControl?.cancel();
    return loadFiles(files, undefined, {
      restoreOnError: true,
      supersedeLoading: true,
      rethrowSuperseded: false,
    }).catch((error) => {
      if (isSupersededError(error)) return;
      reportError(error);
    });
  },
  { cancelExample: false },
);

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
  $(id).addEventListener("change", ws.clearStaleRun);
  if ($(id).tagName === "INPUT" && $(id).type !== "checkbox") {
    $(id).addEventListener("input", ws.clearStaleRun);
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
    ws.clearStaleRun();
    ws.status(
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
  ws.clearStaleRun();
  ws.status("Head reorientation angles reset to 0°", false, "analysis");
});

$("zoomInBtn").addEventListener("click", () => viewer.zoomBy(1.25));
$("zoomOutBtn").addEventListener("click", () => viewer.zoomBy(0.8));
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

$("runButton").addEventListener("click", () => {
  void synthesizeCephalogram(undefined, formValues()).catch(reportError);
});

ws.registerAutomation(
  {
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
  {
    convertDicom: (files, opts) => {
      assertTotalInputSize(files);
      return runDcm2niix(files, opts);
    },
  },
);

updateControls();

export default ws.exports({ viewer });
