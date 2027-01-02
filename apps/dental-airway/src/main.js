// Airway & Sinus Volumetry: 3D CBCT pharyngeal airway MCA & volume and
// maxillary sinus volumetry + virtual sinus-floor graft fill in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { imageFiles } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { assertTotalInputSize } from "@neurodesk/dental-core/volume3d";
import { blockCanvasInteractionWhileBusy } from "@neurodesk/dental-core/landmarks";
import {
  loadCbctVolume,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  DEFAULTS,
  PINNED_REFERENCE,
  SettingsError,
  isVerifiedPinnedExample,
  readSettings,
} from "./config.js";
import { createMprCanvasController, renderFrozenSnapshotPng } from "./mprCanvas.js";
import { renderVolumetryReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let input = null; // { file, sourceFiles, demo, vol, sha256, isPinnedExample }
let seedMm = null; // [x, y, z] | null
let loadSeq = 0;
let zBoundsAutoApplied = false;

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded by a newer load", "AbortError"), {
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
    subtitle: "CBCT pharyngeal airway axial MCA & maxillary sinus volumetry",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "mpr", label: "MPR + Profile", active: true },
      { id: "axial", label: "Axial" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Volumetry view",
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
  reportEmptyMessage: "Run Segment & Measure to view the volumetry report",
  resultViewForStage: (stage) => (stage === "annotated" || stage === "mask" || stage === "mesh" ? "mpr" : "report"),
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
  },
  onViewChange: (viewId, { showReport }) => {
    if (!showReport) {
      mpr?.setDisplayOptions({ viewLayout: viewId === "axial" ? "axial" : "mpr" });
    }
  },
  onClearRun: () => {
    mpr?.setSegmentation(null, null, null);
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;
const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy));

function updateSliceSlidersFromViewer(nextSlices) {
  if (!input) return;
  const [nx, ny, nz] = input.vol.dims;
  $("axialSlice").max = String(Math.max(0, nz - 1));
  $("sagittalSlice").max = String(Math.max(0, nx - 1));
  $("coronalSlice").max = String(Math.max(0, ny - 1));
  $("axialSlice").value = String(nextSlices.axial);
  $("sagittalSlice").value = String(nextSlices.sagittal);
  $("coronalSlice").value = String(nextSlices.coronal);
  $("axialSliceLabel").textContent = `${nextSlices.axial + 1}/${nz}`;
  $("sagittalSliceLabel").textContent = `${nextSlices.sagittal + 1}/${nx}`;
  $("coronalSliceLabel").textContent = `${nextSlices.coronal + 1}/${ny}`;
}

function updateSeedReadout() {
  if (!seedMm) {
    $("seedReadout").textContent = "No seed placed — click any slice inside the cavity.";
    return;
  }
  const [x, y, z] = seedMm;
  $("seedReadout").textContent = `Seed: (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}) mm`;
}

const mpr = createMprCanvasController(canvas, {
  onPlaceSeed: (worldMm, _vox, nextSlices) => {
    if (ws.isBusy()) return;
    seedMm = worldMm;
    ws.clearStaleRun();
    updateSeedReadout();
    updateSliceSlidersFromViewer(nextSlices);
    updateControls();
    $("location").textContent = `Seed placed at (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm`;
    ws.logLine(
      `Placed seed at (${worldMm.map((v) => v.toFixed(1)).join(", ")}) mm`,
      "info",
      "technical",
    );
  },
  onChangeSlices: (nextSlices) => {
    updateSliceSlidersFromViewer(nextSlices);
  },
  onZoomChange: (zoomVal) => {
    $("zoomSlider").value = String(zoomVal);
    $("zoomLabel").textContent = `${zoomVal.toFixed(1)}×`;
  },
  onHover: ({ plane, voxel, worldMm, intensity }) => {
    if (!input) return;
    const greyStr = Number.isFinite(intensity) ? `${intensity.toFixed(0)} CBCT grey` : "—";
    $("location").textContent = `${plane} · (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm · vox [${voxel.join(", ")}] · ${greyStr}`;
  },
});
ws.onDestroy(() => mpr.destroy());

function readOptionalNumericInput(id) {
  const raw = $(id).value.trim();
  return raw === "" ? null : Number(raw);
}

function formValues() {
  return {
    mode: $("mode").value,
    maxIntensity: $("maxIntensity").value,
    zMinMm: $("zMinMm").value,
    zMaxMm: $("zMaxMm").value,
    graftLiftMm: $("graftLiftMm").value,
    seedMm,
  };
}

function syncModeFieldVisibility() {
  $("graftField").hidden = $("mode").value !== "sinus";
}

function syncViewerDisplayOptions() {
  const ww = Number($("windowWidth").value);
  const wc = Number($("windowCenter").value);
  mpr.setDisplayOptions({
    mode: $("mode").value,
    showMask: $("showMask").checked,
    windowWidth: Number.isFinite(ww) && ww >= 50 ? ww : DEFAULTS.windowWidth,
    windowCenter: Number.isFinite(wc) ? wc : DEFAULTS.windowCenter,
    zMinMm: readOptionalNumericInput("zMinMm"),
    zMaxMm: readOptionalNumericInput("zMaxMm"),
  });
}

function applyPinnedReferenceForMode(modeVal, { preserveZBounds = false } = {}) {
  if (!input?.isPinnedExample) return;
  if (modeVal === "sinus") {
    seedMm = [...PINNED_REFERENCE.rightSinusSeedMm];
    if (!preserveZBounds) {
      $("zMinMm").value = "";
      $("zMaxMm").value = "";
      zBoundsAutoApplied = true;
    }
  } else {
    seedMm = [...PINNED_REFERENCE.airwaySeedMm];
    if (!preserveZBounds) {
      $("zMinMm").value = String(PINNED_REFERENCE.airwayZRangeMm[0]);
      $("zMaxMm").value = String(PINNED_REFERENCE.airwayZRangeMm[1]);
      zBoundsAutoApplied = true;
    }
  }
  mpr.setSeedMm(seedMm, true);
  updateSliceSlidersFromViewer(mpr.getSlices());
  updateSeedReadout();
  syncViewerDisplayOptions();
}

function applyFormSettings(settings) {
  $("mode").value = settings.mode;
  $("maxIntensity").value = String(settings.maxIntensity);
  $("zMinMm").value = settings.zMinMm !== null ? String(settings.zMinMm) : "";
  $("zMaxMm").value = settings.zMaxMm !== null ? String(settings.zMaxMm) : "";
  $("graftLiftMm").value = String(settings.graftLiftMm);
  if (settings.seedMm) {
    seedMm = [...settings.seedMm];
    mpr.setSeedMm(seedMm, true);
    updateSliceSlidersFromViewer(mpr.getSlices());
  }
  syncModeFieldVisibility();
  updateSeedReadout();
  syncViewerDisplayOptions();
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  $("imageInput").disabled = ws.isRunning();
  for (const id of [
    "mode",
    "maxIntensity",
    "zMinMm",
    "zMaxMm",
    "graftLiftMm",
    "windowWidth",
    "windowCenter",
    "showMask",
  ]) {
    $(id).disabled = busy;
  }
  for (const id of ["axialSlice", "sagittalSlice", "coronalSlice", "zoomSlider", "resetViewBtn"]) {
    $(id).disabled = busy || !hasInput;
  }
  $("clearSeedBtn").disabled = busy || !hasInput || !seedMm;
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
    throw new Error("Wait for the current segmentation to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  // Supersede any in-flight load (e.g., page-drop Undo replay or rapid re-drop).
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
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    const filesList = Array.from(rawFiles || []);
    const loaded = await loadCbctVolume(filesList, {
      readImageFiles,
      signal: current,
      decode: false,
      computeSha256: false,
      emptyMessage: "Choose a 3D CBCT NIfTI volume or DICOM series.",
      onProgress: (value, msg) => ws.progress.setProgress(value, msg),
      onLog: (msg) => ws.logLine(msg, "info", "technical"),
    });
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    const workerCopy = loaded.bytes.slice();
    const { vol, sha256 } = await runInWorker(
      workerUrl,
      { task: "decode", buffer: workerCopy.buffer },
      {
        signal: current,
        transfer: [workerCopy.buffer],
        errorLabel: "The CBCT volumetry worker failed.",
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          ws.progress.setProgress(0.1 + value * 0.85, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    if (loaded.seriesWarning) {
      vol.warnings = [loaded.seriesWarning, ...(vol.warnings || [])];
    }

    const demo = examples.find(
      ({ files }) => files[0].name === loaded.file.name && files[0].sha256 === sha256,
    );
    if (input?.demo && !demo) $("maxIntensity").value = String(DEFAULTS.maxIntensity);
    const verifiedPinned = isVerifiedPinnedExample(loaded.file.name, sha256);
    input = {
      file: loaded.file,
      sourceFiles: filesList,
      demo: Boolean(demo),
      vol,
      sha256,
      isPinnedExample: verifiedPinned,
    };

    ws.clearRun();
    mpr.setVolume(vol);

    if (demo) {
      applyFormSettings(readSettings(demo.automation.parameters));
      zBoundsAutoApplied = true;
    } else if (verifiedPinned) {
      applyPinnedReferenceForMode($("mode").value);
    } else {
      seedMm = null;
      if (zBoundsAutoApplied) {
        $("zMinMm").value = "";
        $("zMaxMm").value = "";
        zBoundsAutoApplied = false;
      }
      mpr.setSeedMm(null, false);
      updateSliceSlidersFromViewer(mpr.getSlices());
      updateSeedReadout();
      syncViewerDisplayOptions();
    }

    ws.setEmptyStateHidden(true);
    $("zoomSlider").value = "1";
    $("zoomLabel").textContent = "1.0×";
    ws.syncCommittedFiles("imageInput", filesList);

    const [nx, ny, nz] = vol.dims;
    const sp = vol.spacing.map((v) => v.toFixed(2)).join("×");
    ws.setFileInfo(
      "fileInfo",
      "dropZone",
      `${loaded.file.name} · ${nx}×${ny}×${nz} · ${sp} mm${verifiedPinned ? " · reference seed applied" : ""}`,
    );
    ws.progress.setProgress(0);

    const readyMsg = demo
      ? "DentVoxel loaded · review the sinus seed and upper bound"
      : verifiedPinned
        ? `${loaded.file.name} loaded with reference seed · ready to segment`
        : `${loaded.file.name} loaded · click inside the target cavity to place a seed`;
    ws.status(readyMsg);
    ws.logLine(
      `Loaded ${loaded.file.name} (${nx}×${ny}×${nz}, ${sp} mm, ${vol.datatype}, ${vol.affineSource})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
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

async function runSegmentation(signal, rawSettings = formValues()) {
  if (!input) {
    throw new Error("Load a 3D CBCT NIfTI volume before running segmentation.");
  }
  const settings = readSettings(rawSettings);
  if (!settings.seedMm) {
    throw new Error(
      "Place a seed point inside the target cavity (or pass seedMmJson) before running segmentation.",
    );
  }

  const operation = ws.beginOperation("run", `Segmenting ${input.file.name}…`, signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    // Clone voxel buffer so worker termination on cancel never detaches main-thread volume data.
    const dataCopy = new Float32Array(input.vol.data);
    const volPayload = {
      dims: input.vol.dims,
      spacing: input.vol.spacing,
      voxelVolumeMm3: input.vol.voxelVolumeMm3,
      affine: input.vol.affine,
      invAffine: input.vol.invAffine,
      affineSource: input.vol.affineSource,
      datatype: input.vol.datatype,
      minVal: input.vol.minVal,
      maxVal: input.vol.maxVal,
      warnings: input.vol.warnings,
      data: dataCopy,
    };

    const workerOut = await runInWorker(
      workerUrl,
      { task: "segment", vol: volPayload, settings },
      {
        signal: current,
        transfer: [dataCopy.buffer],
        errorLabel: "The CBCT volumetry worker failed.",
        onProgress: (value, msg) => {
          ws.progress.setProgress(value * 0.9, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const { analysis, mask, graftMask, stlBytes, maskNiftiGz } = workerOut;
    const seedVox = analysis.parameters.seedVoxel;
    const keyAxialSlice =
      analysis.mode === "airway" && analysis.metrics.mca
        ? analysis.metrics.mca.sliceIndex
        : seedVox[2];

    const frozenSlices = {
      sagittal: seedVox[0],
      coronal: seedVox[1],
      axial: keyAxialSlice,
    };

    const ww = Number($("windowWidth").value);
    const wc = Number($("windowCenter").value);
    const snapshot = Object.freeze({
      vol: input.vol,
      mask,
      graftMask,
      analysis,
      seedVox,
      slices: frozenSlices,
      windowWidth: Number.isFinite(ww) && ww >= 50 ? ww : DEFAULTS.windowWidth,
      windowCenter: Number.isFinite(wc) ? wc : DEFAULTS.windowCenter,
      zMinMm: settings.zMinMm,
      zMaxMm: settings.zMaxMm,
    });

    const annotatedPngBytes = renderFrozenSnapshotPng(snapshot, canvas);

    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      maskNiftiGz,
      stlBytes,
      annotatedPngBytes,
    });

    mpr.setSlices(frozenSlices);
    updateSliceSlidersFromViewer(frozenSlices);
    mpr.setSegmentation(mask, graftMask, analysis);

    const seconds = (performance.now() - started) / 1000;
    const leakSuffix = analysis.leakGuard.passed ? "" : " · leak-guard warning";
    let done;
    if (analysis.mode === "sinus" && analysis.metrics.sinus) {
      const s = analysis.metrics.sinus;
      done = `Sinus complete · Vol ${s.volumeCm3.toFixed(2)} cm³ · Graft (+${s.graftLiftMm.toFixed(0)} mm) ${s.graftVolumeCm3.toFixed(2)} cm³${leakSuffix}`;
    } else {
      const mca = analysis.metrics.mca;
      done = `Airway complete · Vol ${analysis.metrics.volumeCm3.toFixed(2)} cm³ · Axial MCA ${mca.areaMm2.toFixed(1)} mm² @ Z=${mca.zMm.toFixed(1)} mm${leakSuffix}`;
    }

    return ws.publishRun(
      { analysis, mask, graftMask, record, files, csvText },
      {
        files,
        provenance: record,
        renderReport: (el, data) => renderVolumetryReport(el, data, input.file.name),
        statusMessage: done,
        warnings: analysis.warnings,
        technicalLog: `Segmented ${analysis.metrics.voxelCount.toLocaleString()} voxels, ${analysis.mesh.triangleCount.toLocaleString()} STL triangles in ${seconds.toFixed(2)} s`,
      },
    );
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

$("mode").addEventListener("change", () => {
  syncModeFieldVisibility();
  ws.clearStaleRun();
  if (input?.isPinnedExample) {
    applyPinnedReferenceForMode($("mode").value);
  } else {
    syncViewerDisplayOptions();
  }
  updateControls();
});

for (const id of ["maxIntensity", "zMinMm", "zMaxMm", "graftLiftMm"]) {
  const onEdit = () => {
    if (id === "zMinMm" || id === "zMaxMm") zBoundsAutoApplied = false;
    ws.clearStaleRun();
    syncViewerDisplayOptions();
  };
  $(id).addEventListener("input", onEdit);
  $(id).addEventListener("change", onEdit);
}

$("clearSeedBtn").addEventListener("click", () => {
  seedMm = null;
  ws.clearStaleRun();
  mpr.setSeedMm(null, false);
  updateSeedReadout();
  updateControls();
  ws.status("Seed cleared — click any slice inside the target cavity", false, "technical");
});

for (const [id, key] of [
  ["axialSlice", "axial"],
  ["sagittalSlice", "sagittal"],
  ["coronalSlice", "coronal"],
]) {
  $(id).addEventListener("input", () => {
    if (!input) return;
    const next = { ...mpr.getSlices(), [key]: Number($(id).value) };
    mpr.setSlices(next);
    updateSliceSlidersFromViewer(mpr.getSlices());
  });
}

for (const id of ["windowWidth", "windowCenter", "showMask"]) {
  $(id).addEventListener("input", syncViewerDisplayOptions);
  $(id).addEventListener("change", syncViewerDisplayOptions);
}

$("zoomSlider").addEventListener("input", () => {
  const z = Number($("zoomSlider").value);
  $("zoomLabel").textContent = `${z.toFixed(1)}×`;
  mpr.setDisplayOptions({ zoom: z });
});

$("resetViewBtn").addEventListener("click", () => mpr.resetView());

$("runButton").addEventListener("click", () => {
  void runSegmentation(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation(
  {
    segment: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      const definedParams = {};
      for (const [key, value] of Object.entries(parameters ?? {})) {
        if (value !== undefined && value !== null && value !== "") {
          definedParams[key] = value;
        }
      }

      const priorUi = formValues();
      const hadManualZBounds =
        !zBoundsAutoApplied &&
        ($("zMinMm").value.trim() !== "" || $("zMaxMm").value.trim() !== "");

      await loadFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal, {
        rethrowSuperseded: true,
      });

      const requestedMode = definedParams.mode ?? priorUi.mode;
      if (input?.isPinnedExample) {
        applyPinnedReferenceForMode(requestedMode, {
          preserveZBounds: hadManualZBounds,
        });
      }

      const base = formValues();
      const rawMerged = {
        ...base,
        ...definedParams,
        seedMm: definedParams.seedMmJson !== undefined ? undefined : base.seedMm,
      };
      const merged = readSettings(rawMerged);
      applyFormSettings(merged);
      return runSegmentation(signal, merged);
    },
  },
  {
    convertDicom: (files, opts) => {
      assertTotalInputSize(files);
      return runDcm2niix(files, opts);
    },
  },
);

syncModeFieldVisibility();
updateSeedReadout();
updateControls();

export default ws.exports({ mpr });
