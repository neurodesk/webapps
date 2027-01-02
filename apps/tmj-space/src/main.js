// TMJ Joint Space: corrected oblique condylar CBCT reslicing, Ikeda-Kawamura
// sagittal & coronal joint spaces, and Pullinger-Hollender concentricity.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { imageFiles } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  assertTotalInputSize,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import { blockCanvasInteractionWhileBusy } from "@neurodesk/dental-core/landmarks";
import {
  loadCbctVolume,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  DEFAULT_LEFT_ANGLE_DEG,
  DEFAULT_RIGHT_ANGLE_DEG,
  PINNED_EXAMPLE,
  SettingsError,
  formatCenterMmJson,
  matchesPinnedExample,
  parseCenterMm,
  readSettings,
} from "./config.js";
import { createTmjViewer, renderSnapshotPngBytes } from "./viewer.js";
import { renderTmjReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let input = null; // { file, sourceFiles, volume, isPinnedExample, sha256 }
let axialIndex = 0;
let sideMode = "bilateral";
let activeSide = "right";
let rightCenterMm = null;
let rightAngleDeg = DEFAULT_RIGHT_ANGLE_DEG;
let leftCenterMm = null;
let leftAngleDeg = DEFAULT_LEFT_ANGLE_DEG;
let landmarkOverrides = { right: {}, left: {} };
let loadSeq = 0;
let editRevision = 0;

function markEdited() {
  editRevision += 1;
}

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded by newer load", "AbortError"), {
    superseded: true,
  });
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Corrected oblique condylar CBCT reslicing & joint-space morphometry",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "mpr", label: "MPR Panels", active: true },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "TMJ view",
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
  defaultView: "mpr",
  channels: true,
  SettingsError,
  advancedFields: ["rightCenterMmJson", "leftCenterMmJson"],
  reportEmptyMessage: "Measure joint spaces first to view the report",
  resultViewForStage: (stage) => (stage === "annotated" ? "mpr" : "report"),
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
      { message: `Loading ${example.label}…`, restoreOnError: true },
    );
    assertCurrent();
    if (example.automation?.parameters) {
      applySettingsToUi(readSettings(example.automation.parameters));
      updateControls();
    }
  },
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) syncViewer();
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;
const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy));

function cloneOverrides() {
  const copySide = (obj) => {
    const out = {};
    for (const [key, pair] of Object.entries(obj || {})) {
      if (pair?.condylePointMm && pair?.fossaPointMm) {
        out[key] = {
          condylePointMm: [...pair.condylePointMm],
          fossaPointMm: [...pair.fossaPointMm],
        };
      }
    }
    return out;
  };
  return {
    right: copySide(landmarkOverrides.right),
    left: copySide(landmarkOverrides.left),
  };
}

function hasAnyOverrides() {
  return (
    Object.keys(landmarkOverrides.right).length > 0 ||
    Object.keys(landmarkOverrides.left).length > 0
  );
}

function syncViewer() {
  viewer?.update({
    volume: input?.volume ?? null,
    axialIndex,
    sideMode,
    activeSide,
    rightCenterMm,
    rightAngleDeg,
    leftCenterMm,
    leftAngleDeg,
    analysis: ws.getRun()?.analysis ?? null,
    invert: $("invertDisplay").checked,
  });
}

function syncAngleAndCenterInputs() {
  const angle = activeSide === "right" ? rightAngleDeg : leftAngleDeg;
  $("horizontalAngleDeg").value = String(angle);
  $("horizontalAngleValue").textContent = `${angle}°`;
  $("rightCenterMmJson").value = formatCenterMmJson(rightCenterMm);
  $("leftCenterMmJson").value = formatCenterMmJson(leftCenterMm);
  if (input?.volume) {
    const zMm = voxelToWorld(input.volume.affine, 0, 0, axialIndex)[2];
    $("axialSlice").max = String(Math.max(0, input.volume.dims[2] - 1));
    $("axialSlice").value = String(axialIndex);
    $("axialSliceValue").textContent = `${axialIndex + 1}/${input.volume.dims[2]} (${zMm.toFixed(1)} mm)`;
  } else {
    $("axialSliceValue").textContent = "—";
  }
}

function setAxialIndexForCenter(centerMm) {
  if (!input?.volume || !centerMm) return;
  const [, , fk] = worldToVoxel(
    input.volume.invAffine,
    centerMm[0],
    centerMm[1],
    centerMm[2],
  );
  axialIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(fk)));
}

const viewer = createTmjViewer(canvas, {
  isBusy: () => ws.isBusy(),
  onPlaceCenter: (side, worldMm) => {
    markEdited();
    const snapped = worldMm.map((v) => Number(v.toFixed(2)));
    if (side === "right") {
      rightCenterMm = snapped;
      landmarkOverrides.right = {};
    } else {
      leftCenterMm = snapped;
      landmarkOverrides.left = {};
    }
    ws.clearStaleRun();
    syncAngleAndCenterInputs();
    syncViewer();
    updateControls();
    $("location").textContent =
      `${side === "right" ? "Right" : "Left"} condyle center: [${snapped.map((v) => v.toFixed(1)).join(", ")}] mm`;
  },
  onMoveLandmark: (side, key, endpoint, worldMm) => {
    markEdited();
    const baseSpace = ws.getRun()?.analysis?.[side]?.spaces?.[key];
    const existing = landmarkOverrides[side][key] || (
      baseSpace?.condylePointMm && baseSpace?.fossaPointMm
        ? {
            condylePointMm: [...baseSpace.condylePointMm],
            fossaPointMm: [...baseSpace.fossaPointMm],
          }
        : null
    );
    if (!existing) return;
    existing[endpoint] = worldMm.map((v) => Number(v.toFixed(3)));
    landmarkOverrides[side][key] = existing;

    ws.clearStaleRun();
    syncViewer();
    updateControls();
    $("location").textContent =
      `Adjusted ${side} ${key.toUpperCase()} (${endpoint === "condylePointMm" ? "condyle" : "fossa"}) → [${worldMm.map((v) => v.toFixed(1)).join(", ")}] mm · click Measure Joint Spaces to update report`;
  },
  onHover: ({ panel, worldMm, hu }) => {
    if (!input) return;
    const panelName =
      panel === "axial"
        ? "Axial"
        : panel === "sagittal"
          ? "Oblique Sagittal"
          : "Oblique Coronal";
    $("location").textContent =
      `${panelName} · (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm · ${hu.toFixed(0)} HU`;
  },
});
ws.onDestroy(() => viewer.destroy());

function formValues() {
  return {
    side: $("side").value,
    boneThreshold: Number($("boneThreshold").value),
    rightCenterMm,
    rightAngleDeg,
    leftCenterMm,
    leftAngleDeg,
    landmarkOverrides: cloneOverrides(),
  };
}

function applySettingsToUi(settings) {
  sideMode = settings.side;
  $("side").value = sideMode;
  if (sideMode === "right") activeSide = "right";
  else if (sideMode === "left") activeSide = "left";
  $("activeSide").value = activeSide;

  $("boneThreshold").value = String(settings.boneThreshold);
  $("boneThresholdValue").textContent = `${settings.boneThreshold} HU`;

  rightCenterMm = settings.rightCenterMm ? [...settings.rightCenterMm] : null;
  rightAngleDeg = settings.rightAngleDeg;
  leftCenterMm = settings.leftCenterMm ? [...settings.leftCenterMm] : null;
  leftAngleDeg = settings.leftAngleDeg;

  const focusCenter = activeSide === "right" ? rightCenterMm : leftCenterMm;
  if (focusCenter) setAxialIndexForCenter(focusCenter);
  syncAngleAndCenterInputs();
  syncViewer();
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  viewer.setBusy(busy);
  $("imageInput").disabled = ws.isRunning();

  for (const id of [
    "side",
    "activeSide",
    "boneThreshold",
    "rightCenterMmJson",
    "leftCenterMmJson",
    "invertDisplay",
  ]) {
    $(id).disabled = busy;
  }

  $("axialSlice").disabled = busy || !hasInput;
  $("horizontalAngleDeg").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  $("clearOverridesBtn").disabled = busy || !hasInput || !hasAnyOverrides();
  $("runButton").disabled = busy || !hasInput;
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading CBCT volume…", restoreOnError = true, rethrowSuperseded = false } = {},
) {
  if (ws.isRunning()) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  if (ws.isLoading()) {
    ws.abortLoading(makeSupersededError());
  }
  const seq = ++loadSeq;
  let operation;
  try {
    operation = ws.beginOperation("load", message, signal);
  } catch (error) {
    if (restoreOnError && seq === loadSeq) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw error;
  }
  const current = operation.signal;

  try {
    const rawList = typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    const rawFiles = Array.from(rawList || []);
    const loaded = await loadCbctVolume(rawFiles, {
      readImageFiles,
      signal: current,
      decode: false,
      computeSha256: true,
      emptyMessage: "Choose a 3D CBCT NIfTI file or DICOM series.",
      onProgress: (value, msg) => ws.progress.setProgress(value, msg),
      onStatus: (msg) => ws.status(msg, false, "technical"),
      onLog: (msg) => ws.logLine(msg, "info", "technical"),
    });
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }

    const workerCopy = loaded.bytes.slice();
    const volume = await runInWorker(
      workerUrl,
      { action: "decode", bytes: workerCopy },
      {
        transfer: [workerCopy.buffer],
        signal: current,
        errorLabel: "The TMJ worker failed.",
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          ws.progress.setProgress(value * 0.9, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }

    if (loaded.seriesWarning) {
      volume.warnings = [loaded.seriesWarning, ...(volume.warnings || [])];
    }

    const isPinnedExample =
      rawFiles.length === 1 && matchesPinnedExample(loaded.file.name, loaded.sha256);
    input = {
      file: loaded.file,
      sourceFiles: [...rawFiles],
      volume,
      isPinnedExample,
      sha256: loaded.sha256,
    };
    markEdited();

    landmarkOverrides = { right: {}, left: {} };
    if (isPinnedExample) {
      rightCenterMm = [...PINNED_EXAMPLE.rightCenterMm];
      rightAngleDeg = PINNED_EXAMPLE.rightAngleDeg;
      leftCenterMm = [...PINNED_EXAMPLE.leftCenterMm];
      leftAngleDeg = PINNED_EXAMPLE.leftAngleDeg;
      setAxialIndexForCenter(rightCenterMm);
    } else {
      rightCenterMm = null;
      leftCenterMm = null;
      rightAngleDeg = DEFAULT_RIGHT_ANGLE_DEG;
      leftAngleDeg = DEFAULT_LEFT_ANGLE_DEG;
      axialIndex = Math.floor(volume.dims[2] * 0.5);
    }

    $("invertDisplay").checked = false;
    ws.clearRun();
    syncAngleAndCenterInputs();
    syncViewer();
    ws.setEmptyStateHidden(true);
    ws.syncCommittedFiles("imageInput", rawFiles);

    const dimsStr = `${volume.dims[0]}×${volume.dims[1]}×${volume.dims[2]}`;
    const spStr = `${volume.spacing.map((s) => s.toFixed(2)).join("×")} mm`;
    ws.setFileInfo("fileInfo", "dropZone", `${loaded.file.name} · ${dimsStr} · ${spStr}`);
    ws.progress.setProgress(0);

    const readyMsg = isPinnedExample
      ? `${loaded.file.name} loaded with verified phantom condyle centers · ready to measure`
      : `${loaded.file.name} loaded · place condyle center on Axial slice to measure`;
    ws.status(readyMsg);
    ws.logLine(
      `Loaded ${loaded.file.name} (${dimsStr}, ${spStr}, ${volume.datatype}, ${volume.affineSource}${isPinnedExample ? ", synthetic phantom angles -20°/+20°" : ""})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      if (signal?.aborted) throw error;
      return;
    }
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) {
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw error;
  } finally {
    if (seq === loadSeq) ws.finishOperation(operation);
    else operation.release();
  }
}

async function measureJointSpaces(signal, rawSettings = formValues()) {
  if (!input) {
    throw new Error("Load a 3D CBCT NIfTI or DICOM volume before measuring joint spaces.");
  }
  const settings = readSettings(rawSettings);
  const runEditRevision = editRevision;

  const operation = ws.beginOperation("run", `Measuring TMJ joint spaces (${settings.side})…`, signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    const volumePayload = {
      dims: input.volume.dims,
      spacing: input.volume.spacing,
      affine: input.volume.affine,
      invAffine: input.volume.invAffine,
      affineSource: input.volume.affineSource,
      datatype: input.volume.datatype,
      warnings: input.volume.warnings,
      data: input.volume.data,
    };

    const analysis = await runInWorker(
      workerUrl,
      { action: "measure", volume: volumePayload, settings },
      {
        signal: current,
        errorLabel: "The TMJ worker failed.",
        onProgress: (value, msg) => {
          ws.progress.setProgress(value * 0.9, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (editRevision !== runEditRevision) {
      ws.logLine("Discarded stale measurement after landmark or center edit.", "info", "technical");
      throw new DOMException("Stale measurement discarded after edit", "AbortError");
    }

    if (examples.some((example) => example.files.some((file) => file.sha256 === input.sha256))) {
      analysis.normCaveat =
        "DentVoxel case 3 has no documented bite position. Distances describe only the captured position. Initial centers and angles are estimates.";
      analysis.warnings.unshift(analysis.normCaveat);
      for (const side of [analysis.right, analysis.left]) {
        if (!side) continue;
        for (const space of Object.values(side.spaces)) {
          space.zScore = null;
          space.status = "unavailable";
        }
        side.pullinger.category = "unavailable";
        side.pullinger.bandLabel = "Bite position unknown";
      }
    }

    const annotatedPngBytes = renderSnapshotPngBytes(input.volume, analysis, {
      inputName: input.file.name,
      invert: $("invertDisplay").checked,
    });

    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      sha256: input.sha256,
      volumeMeta: input.volume,
      settings,
      annotatedPngBytes,
    });

    if (editRevision !== runEditRevision) {
      ws.logLine("Discarded stale measurement after landmark or center edit.", "info", "technical");
      throw new DOMException("Stale measurement discarded after edit", "AbortError");
    }

    const seconds = (performance.now() - started) / 1000;
    const summaryParts = [];
    if (analysis.right) {
      const r = analysis.right;
      const p = Number.isFinite(r.pullinger.linearRatioPct)
        ? `${r.pullinger.linearRatioPct >= 0 ? "+" : ""}${r.pullinger.linearRatioPct.toFixed(1)}%`
        : "—";
      summaryParts.push(
        `R AJS ${r.spaces.ajs.distanceMm?.toFixed(2) ?? "—"} / SJS ${r.spaces.sjs.distanceMm?.toFixed(2) ?? "—"} / PJS ${r.spaces.pjs.distanceMm?.toFixed(2) ?? "—"} mm (${p})`,
      );
    }
    if (analysis.left) {
      const l = analysis.left;
      const p = Number.isFinite(l.pullinger.linearRatioPct)
        ? `${l.pullinger.linearRatioPct >= 0 ? "+" : ""}${l.pullinger.linearRatioPct.toFixed(1)}%`
        : "—";
      summaryParts.push(
        `L AJS ${l.spaces.ajs.distanceMm?.toFixed(2) ?? "—"} / SJS ${l.spaces.sjs.distanceMm?.toFixed(2) ?? "—"} / PJS ${l.spaces.pjs.distanceMm?.toFixed(2) ?? "—"} mm (${p})`,
      );
    }
    const done = `Measured · ${summaryParts.join(" · ")}`;

    const pub = ws.publishRun(
      { analysis, settings, record, files, csvText },
      {
        files,
        provenance: record,
        renderReport: (el, data) => renderTmjReport(el, data.analysis, input.file.name),
        statusMessage: done,
        technicalLog: `Measured ${settings.side} TMJ (threshold ${settings.boneThreshold} HU) in ${seconds.toFixed(2)} s`,
      },
    );

    syncViewer();
    return pub;
  } catch (error) {
    ws.clearRun({ resetView: false });
    ws.progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

ws.bindFileInput("imageInput", (files) => {
  if (!ws.isRunning()) ws.exampleControl?.cancel();
  return loadFiles(files, undefined, { restoreOnError: true }).catch((error) => {
    if (!error?.superseded) ws.reportError(error);
  });
}, { cancelExample: false });

$("side").addEventListener("change", () => {
  markEdited();
  sideMode = $("side").value;
  if (sideMode === "right") activeSide = "right";
  else if (sideMode === "left") activeSide = "left";
  $("activeSide").value = activeSide;
  ws.clearStaleRun();
  syncAngleAndCenterInputs();
  syncViewer();
});

$("activeSide").addEventListener("change", () => {
  activeSide = $("activeSide").value;
  const center = activeSide === "right" ? rightCenterMm : leftCenterMm;
  if (center) setAxialIndexForCenter(center);
  syncAngleAndCenterInputs();
  syncViewer();
});

$("axialSlice").addEventListener("input", () => {
  axialIndex = Number($("axialSlice").value);
  syncAngleAndCenterInputs();
  syncViewer();
});

$("horizontalAngleDeg").addEventListener("input", () => {
  markEdited();
  const angle = Number($("horizontalAngleDeg").value);
  if (activeSide === "right") {
    rightAngleDeg = angle;
    landmarkOverrides.right = {};
  } else {
    leftAngleDeg = angle;
    landmarkOverrides.left = {};
  }
  ws.clearStaleRun();
  syncAngleAndCenterInputs();
  syncViewer();
  updateControls();
});

$("boneThreshold").addEventListener("input", () => {
  markEdited();
  $("boneThresholdValue").textContent = `${$("boneThreshold").value} HU`;
  ws.clearStaleRun();
});

function handleCenterTextInput(side, elementId) {
  markEdited();
  const raw = $(elementId).value.trim();
  ws.clearStaleRun();
  if (!raw) {
    if (side === "right") {
      rightCenterMm = null;
      landmarkOverrides.right = {};
    } else {
      leftCenterMm = null;
      landmarkOverrides.left = {};
    }
    syncViewer();
    updateControls();
    return;
  }
  try {
    const parsed = parseCenterMm(raw, elementId);
    if (side === "right") {
      rightCenterMm = parsed;
      landmarkOverrides.right = {};
    } else {
      leftCenterMm = parsed;
      landmarkOverrides.left = {};
    }
    if (activeSide === side) setAxialIndexForCenter(parsed);
    syncAngleAndCenterInputs();
    syncViewer();
    updateControls();
  } catch {
    // Allow partial typing; full validation occurs on Measure Joint Spaces.
  }
}

$("rightCenterMmJson").addEventListener("change", () =>
  handleCenterTextInput("right", "rightCenterMmJson"),
);
$("leftCenterMmJson").addEventListener("change", () =>
  handleCenterTextInput("left", "leftCenterMmJson"),
);

$("zoomInBtn").addEventListener("click", () => viewer.zoomIn());
$("zoomOutBtn").addEventListener("click", () => viewer.zoomOut());
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

$("clearOverridesBtn").addEventListener("click", () => {
  markEdited();
  landmarkOverrides = { right: {}, left: {} };
  ws.clearStaleRun();
  syncViewer();
  updateControls();
  ws.status("Manual landmark overrides cleared", false, "technical");
});

$("invertDisplay").addEventListener("change", () => syncViewer());

$("runButton").addEventListener("click", () => {
  try {
    const raw = {
      ...formValues(),
      rightCenterMmJson: $("rightCenterMmJson").value,
      leftCenterMmJson: $("leftCenterMmJson").value,
      rightCenterMm: undefined,
      leftCenterMm: undefined,
    };
    const parsed = readSettings(raw);
    applySettingsToUi(parsed);
    void measureJointSpaces(undefined, {
      ...parsed,
      landmarkOverrides: cloneOverrides(),
    }).catch(ws.reportError);
  } catch (error) {
    ws.reportError(error);
  }
});

ws.registerAutomation(
  {
    analyze: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      const incomingFiles = imageFiles(inputs, inputDetails);
      const sameLoadedInput =
        Boolean(input) &&
        incomingFiles.length > 0 &&
        incomingFiles.length === input.sourceFiles.length &&
        incomingFiles.every((f, idx) => f === input.sourceFiles[idx]);
      if (!sameLoadedInput) {
        await loadFiles(Promise.resolve(incomingFiles), signal, { rethrowSuperseded: true });
      }

      const currentUi = formValues();
      const hasRightCenterParam =
        parameters?.rightCenterMmJson !== undefined && parameters.rightCenterMmJson !== "";
      const hasLeftCenterParam =
        parameters?.leftCenterMmJson !== undefined && parameters.leftCenterMmJson !== "";

      const merged = readSettings({
        side: parameters?.side !== undefined ? parameters.side : currentUi.side,
        boneThreshold:
          parameters?.boneThreshold !== undefined
            ? parameters.boneThreshold
            : currentUi.boneThreshold,
        rightCenterMm: hasRightCenterParam ? undefined : currentUi.rightCenterMm,
        rightCenterMmJson: hasRightCenterParam ? parameters.rightCenterMmJson : undefined,
        rightAngleDeg:
          parameters?.rightAngleDeg !== undefined
            ? parameters.rightAngleDeg
            : currentUi.rightAngleDeg,
        leftCenterMm: hasLeftCenterParam ? undefined : currentUi.leftCenterMm,
        leftCenterMmJson: hasLeftCenterParam ? parameters.leftCenterMmJson : undefined,
        leftAngleDeg:
          parameters?.leftAngleDeg !== undefined
            ? parameters.leftAngleDeg
            : currentUi.leftAngleDeg,
        landmarkOverrides: currentUi.landmarkOverrides,
      });
      applySettingsToUi(merged);
      return measureJointSpaces(signal, merged);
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
