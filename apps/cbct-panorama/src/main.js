// CBCT Panorama: curved panoramic MPR and perpendicular buccal-lingual cross-sectional
// CBCT reslicer running off-main-thread in a cancellable Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { imageFiles } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { assertTotalInputSize, worldToVoxel } from "@neurodesk/dental-core/volume3d";
import { blockCanvasInteractionWhileBusy } from "@neurodesk/dental-core/landmarks";
import {
  loadCbctVolume,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  LIMITS,
  SettingsError,
  WL_PRESETS,
  readSettings,
} from "./config.js";
import {
  buildDefaultArchControlPoints,
  cloneArchPoints,
  fitArchControlPointsFromVolume,
  getReferenceMandibleArchMm,
  isReferenceMandiblePhantom,
} from "./core/panorama.js";
import { createCbctPanoramaViewer } from "./viewer.js";
import { renderPanoramaReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let input = null; // { file, sourceFiles, volume, sha256, isReferencePhantom, examplePreset }
let archControlPointsMm = [];
let archOrigin = "default-centered";
let addPointMode = false;
let activeCrossSectionIndex = 0;
let loadSeq = 0;

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded", "AbortError"), { superseded: true });
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Curved panoramic MPR & cross-sectional CBCT reslicer",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "all", label: "Multi-view", active: true },
      { id: "axial", label: "Axial" },
      { id: "panorama", label: "Panorama" },
      { id: "cross-section", label: "Cross-section" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "CBCT view",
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
  defaultView: "all",
  channels: true,
  SettingsError,
  advancedFields: ["crossSectionWidthMm", "crossSectionHeightMm"],
  reportEmptyMessage: "Reconstruct panorama to inspect the metrics report",
  resultViewForStage: (stage) => {
    if (stage === "panorama_png" || stage === "panorama_nifti") return "panorama";
    if (stage === "cross_sections_png") return "cross-section";
    return "report";
  },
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
      { message: `Loading ${example.label}…`, restoreOnError: true, supersede: true },
    );
    assertCurrent();
  },
  onViewChange: (viewId, { showReport }) => {
    if (showReport) {
      renderPanoramaReport($("report"), ws.getRun(), activeCrossSectionIndex);
    } else {
      viewer?.setViewMode(viewId);
    }
  },
  onClearRun: () => {
    activeCrossSectionIndex = 0;
    $("activeSection").min = "0";
    $("activeSection").max = "0";
    $("activeSection").value = "0";
    $("activeSectionValue").textContent = "—";
    viewer?.setReconstruction(null);
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;
const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy));

function currentWindowLevel() {
  const ww = Math.max(
    LIMITS.windowWidth.min,
    Math.min(LIMITS.windowWidth.max, Number($("windowWidth").value) || 2500),
  );
  const wl = Math.max(
    LIMITS.windowLevel.min,
    Math.min(LIMITS.windowLevel.max, Number($("windowLevel").value) || 500),
  );
  return { windowWidth: ww, windowLevel: wl };
}

function updateActiveSectionLocation() {
  const run = ws.getRun();
  if (!run) return;
  const sec = run.reconstruction.crossSections[activeCrossSectionIndex];
  if (!sec) return;
  const total = run.reconstruction.crossSections.length;
  $("activeSection").value = String(activeCrossSectionIndex);
  $("activeSectionValue").textContent = `#${activeCrossSectionIndex + 1}/${total} (${sec.arcMm.toFixed(1)} mm)`;
  $("location").textContent = `Section #${activeCrossSectionIndex + 1}/${total} · arc ${sec.arcMm.toFixed(1)} / ${run.reconstruction.metrics.totalArchLengthMm.toFixed(1)} mm · BL ${sec.widthMm} × SI ${sec.heightMm} mm · mean ${sec.stats.meanHu.toFixed(0)} HU`;
}

const viewer = createCbctPanoramaViewer(canvas, {
  onSelectPoint: (index, pt) => {
    if (ws.isBusy()) return;
    $("location").textContent = `Arch P${index + 1} (${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm)`;
  },
  onMovePoint: (index, pt) => {
    if (ws.isBusy() || !input) return;
    if (index < 0 || index >= archControlPointsMm.length) return;
    archControlPointsMm[index] = [...pt];
    archOrigin = "user-edited";
    ws.clearStaleRun();
    viewer.setControlPoints(archControlPointsMm, index);
    $("location").textContent = `Arch P${index + 1} moved to (${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm)`;
    updateControls();
  },
  onAddPoint: (pt) => {
    if (ws.isBusy() || !input) return;
    if (archControlPointsMm.length >= LIMITS.maxArchPoints) {
      ws.status(`Arch spline is limited to ${LIMITS.maxArchPoints} control points.`, true, "technical");
      return;
    }
    archControlPointsMm.push([...pt]);
    archOrigin = "user-edited";
    addPointMode = false;
    viewer.setAddPointMode(false);
    ws.clearStaleRun();
    viewer.setControlPoints(archControlPointsMm, archControlPointsMm.length - 1);
    $("location").textContent = `Added arch P${archControlPointsMm.length} (${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm)`;
    updateControls();
  },
  onSelectCrossSection: (index) => {
    const run = ws.getRun();
    if (!run) return;
    activeCrossSectionIndex = index;
    updateActiveSectionLocation();
    if (ws.getView() === "report") {
      renderPanoramaReport($("report"), run, activeCrossSectionIndex);
    }
  },
  onHover: (infoHit) => {
    if (!input) return;
    if (infoHit.panel === "axial" && infoHit.worldMm) {
      const [x, y, z] = infoHit.worldMm;
      $("location").textContent = `Axial (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)} mm) · ${archControlPointsMm.length} arch pts`;
    } else if (infoHit.panel === "panorama" && Number.isFinite(infoHit.arcMm) && ws.getRun()) {
      $("location").textContent = `Panorama arc ${infoHit.arcMm.toFixed(1)} / ${ws.getRun().reconstruction.metrics.totalArchLengthMm.toFixed(1)} mm · click to select cross-section`;
    }
  },
});
ws.onDestroy(() => viewer.destroy());

function formValues() {
  return {
    slabThicknessMm: $("slabThicknessMm").value,
    slabMode: $("slabMode").value,
    crossSectionSpacingMm: $("crossSectionSpacingMm").value,
    crossSectionWidthMm: $("crossSectionWidthMm").value,
    crossSectionHeightMm: $("crossSectionHeightMm").value,
  };
}

function applyFormSettings(settings) {
  $("slabThicknessMm").value = String(settings.slabThicknessMm);
  $("slabMode").value = settings.slabMode;
  $("crossSectionSpacingMm").value = String(settings.crossSectionSpacingMm);
  $("crossSectionWidthMm").value = String(settings.crossSectionWidthMm);
  $("crossSectionHeightMm").value = String(settings.crossSectionHeightMm);
  if (settings.archPointsMm) {
    archControlPointsMm = cloneArchPoints(settings.archPointsMm);
    archOrigin = "parameter-supplied";
    viewer.setControlPoints(archControlPointsMm, 0);
  }
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  const hasRun = Boolean(ws.getRun());
  viewer.setLocked(busy);
  $("imageInput").disabled = ws.isRunning();

  for (const id of [
    "slabThicknessMm",
    "slabMode",
    "crossSectionSpacingMm",
    "crossSectionWidthMm",
    "crossSectionHeightMm",
    "wlPreset",
    "windowWidth",
    "windowLevel",
  ]) {
    $(id).disabled = busy;
  }

  $("axialSlice").disabled = busy || !hasInput;
  $("activeSection").disabled = busy || !hasRun;
  $("addPointModeBtn").disabled = busy || !hasInput;
  $("addPointModeBtn").setAttribute("aria-pressed", String(addPointMode));
  $("addPointModeBtn").textContent = addPointMode ? "Adding pt…" : "Add point";
  $("removePointBtn").disabled = busy || !hasInput || archControlPointsMm.length <= 2;
  $("resetArchBtn").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  $("runButton").disabled = busy || !hasInput || archControlPointsMm.length < 2;
}

function matchExamplePreset(name, sha256) {
  return examples.find(
    (item) => Boolean(item.automation?.parameters)
      && item.files?.some((f) => f.name === name && f.sha256 === sha256),
  ) ?? null;
}

function initializeArchForInput(volume, isReferencePhantom, examplePreset = null, resetDefaults = false) {
  addPointMode = false;
  viewer.setAddPointMode(false);
  if (isReferencePhantom) {
    if (resetDefaults) applyFormSettings(readSettings({}));
    archControlPointsMm = getReferenceMandibleArchMm();
    archOrigin = "reference-phantom";
    const [, , fk] = worldToVoxel(volume.invAffine, 0, 0, archControlPointsMm[0][2]);
    return Math.max(0, Math.min(volume.dims[2] - 1, Math.round(fk)));
  }
  if (examplePreset?.automation?.parameters) {
    applyFormSettings(readSettings({ ...examplePreset.automation.parameters }));
    archOrigin = "example-preset";
    const [, , fk] = worldToVoxel(volume.invAffine, 0, 0, archControlPointsMm[0][2]);
    return Math.max(0, Math.min(volume.dims[2] - 1, Math.round(fk)));
  }
  if (resetDefaults) applyFormSettings(readSettings({}));
  const fitted = fitArchControlPointsFromVolume(volume);
  if (fitted) {
    archControlPointsMm = fitted.points;
    archOrigin = "auto-fitted";
    return Math.max(0, Math.min(volume.dims[2] - 1, fitted.sliceIndex));
  }
  archControlPointsMm = buildDefaultArchControlPoints(volume);
  archOrigin = "default-centered";
  return Math.floor((volume.dims[2] - 1) / 2);
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Loading CBCT volume…", restoreOnError = true, supersede = false } = {},
) {
  if (ws.isRunning()) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  if (supersede && ws.isLoading()) {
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
    if (seq !== loadSeq) throw makeSupersededError();
    const rawFiles = Array.from(rawList || []);

    let loaded;
    try {
      loaded = await loadCbctVolume(rawFiles, {
        readImageFiles,
        signal: current,
        decode: false,
        computeSha256: false,
        onProgress: (value, msg) => ws.progress.setProgress(value, msg),
        onLog: (msg) => ws.logLine(msg, "info", "technical"),
      });
    } catch (err) {
      if (/Selection produced \d+ volumes/i.test(err?.message || "")) {
        throw new Error(`${err.message} Select one series at a time.`);
      }
      throw err;
    }
    if (seq !== loadSeq) throw makeSupersededError();

    const workerCopy = loaded.bytes.slice();
    const decoded = await runInWorker(
      workerUrl,
      { action: "decode", bytes: workerCopy },
      {
        signal: current,
        transfer: [workerCopy.buffer],
        errorLabel: "The CBCT panorama worker failed.",
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          ws.progress.setProgress(value, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    if (seq !== loadSeq) throw makeSupersededError();

    const hadExamplePreset = Boolean(input?.examplePreset);
    const { volume, sha256 } = decoded;
    if (loaded.seriesWarning) {
      volume.warnings = [loaded.seriesWarning, ...(volume.warnings || [])];
    }
    const isRefPhantom = isReferenceMandiblePhantom(loaded.file.name, sha256);
    const examplePreset = !isRefPhantom ? matchExamplePreset(loaded.file.name, sha256) : null;

    input = {
      file: loaded.file,
      sourceFiles: rawFiles,
      volume,
      sha256,
      isReferencePhantom: isRefPhantom,
      examplePreset,
    };

    const initialAxialIdx = initializeArchForInput(volume, isRefPhantom, examplePreset, hadExamplePreset);
    $("axialSlice").min = "0";
    $("axialSlice").max = String(Math.max(0, volume.dims[2] - 1));
    $("axialSlice").value = String(initialAxialIdx);
    $("axialSliceValue").textContent = `${initialAxialIdx + 1} / ${volume.dims[2]}`;

    ws.clearRun();
    const wl = currentWindowLevel();
    viewer.setWindowLevel(wl.windowWidth, wl.windowLevel);
    viewer.setVolume(volume, initialAxialIdx);
    viewer.setControlPoints(archControlPointsMm, 0);
    ws.setEmptyStateHidden(true);
    ws.syncCommittedFiles("imageInput", rawFiles);

    const spStr = volume.spacing.map((s) => s.toFixed(2)).join("×");
    const archTag = isRefPhantom
      ? "reference arch"
      : archOrigin === "example-preset"
        ? "preset arch"
        : archOrigin === "auto-fitted"
          ? "auto-fitted arch"
          : "centered arch";
    ws.setFileInfo(
      "fileInfo",
      "dropZone",
      `${loaded.file.name} · ${volume.dims.join("×")} · ${spStr} mm (${volume.affineSource}) · ${archTag}`,
    );
    ws.progress.setProgress(0);

    for (const w of volume.warnings || []) {
      ws.logLine(w, "warn", "technical");
    }

    const readyMsg = isRefPhantom
      ? `${loaded.file.name} loaded with verified reference mandible arch · ready to reconstruct`
      : archOrigin === "example-preset"
        ? `${loaded.file.name} loaded with preset mandibular arch · adjust arch or reconstruct`
        : archOrigin === "auto-fitted"
          ? `${loaded.file.name} loaded with auto-fitted bone arch · adjust arch or reconstruct`
          : `${loaded.file.name} loaded · no dental arch auto-fitted; place the arch by hand on the axial view`;
    ws.status(readyMsg);
    ws.logLine(
      `Loaded ${loaded.file.name} (${volume.dims.join("×")}, spacing ${spStr} mm, ${volume.affineSource}, sha256 ${sha256.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) throw makeSupersededError();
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

async function reconstructPanorama(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a 3D CBCT NIfTI volume before reconstructing.");
  const settings = readSettings(rawSettings);
  if (settings.archPointsMm) {
    archControlPointsMm = cloneArchPoints(settings.archPointsMm);
    archOrigin = "parameter-supplied";
    viewer.setControlPoints(archControlPointsMm, 0);
  }
  if (archControlPointsMm.length < 2) {
    throw new Error("Place at least 2 arch control points before reconstructing.");
  }

  const operation = ws.beginOperation("run", `Reconstructing panorama for ${input.file.name}…`, signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    const frozenArch = cloneArchPoints(archControlPointsMm);
    const frozenOrigin = archOrigin;
    const wl = currentWindowLevel();

    const { reconstruction, panoramaNiftiGz } = await runInWorker(
      workerUrl,
      {
        action: "reconstruct",
        volume: input.volume,
        controlPointsMm: frozenArch,
        options: {
          slabThicknessMm: settings.slabThicknessMm,
          slabMode: settings.slabMode,
          crossSectionSpacingMm: settings.crossSectionSpacingMm,
          crossSectionWidthMm: settings.crossSectionWidthMm,
          crossSectionHeightMm: settings.crossSectionHeightMm,
          archOrigin: frozenOrigin,
        },
      },
      {
        signal: current,
        errorLabel: "The CBCT panorama worker failed.",
        onProgress: (value, msg) => {
          ws.progress.setProgress(value * 0.92, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const runWarnings = [...(input.volume.warnings || [])];
    if (frozenOrigin === "default-centered") {
      runWarnings.push(
        "No dental arch could be auto-fitted; reconstructed with the default centered arch. Place or adjust the arch control points by hand on the axial view.",
      );
    }

    const { record, files, csvText } = buildOutputFiles(reconstruction, panoramaNiftiGz, {
      inputName: input.file.name,
      inputSha256: input.sha256,
      isReferencePhantom: input.isReferencePhantom,
      windowWidth: wl.windowWidth,
      windowLevel: wl.windowLevel,
      warnings: runWarnings,
    });

    activeCrossSectionIndex = reconstruction.metrics.activeCrossSectionIndex;
    $("activeSection").min = "0";
    $("activeSection").max = String(Math.max(0, reconstruction.crossSections.length - 1));
    $("activeSection").value = String(activeCrossSectionIndex);

    const seconds = (performance.now() - started) / 1000;
    const { metrics } = reconstruction;
    const done = `Panorama ready · arch ${metrics.totalArchLengthMm.toFixed(1)} mm · ${metrics.crossSectionCount} cross-sections (${metrics.slabMode}, ${metrics.slabThicknessMm} mm)`;

    const pub = ws.publishRun(
      { reconstruction, inputName: input.file.name, record, files, csvText },
      {
        files,
        provenance: record,
        renderReport: (el, data) => renderPanoramaReport(el, data, activeCrossSectionIndex),
        statusMessage: done,
        analysisLog: `${done} · ${metrics.panoramaDims[0]}×${metrics.panoramaDims[1]} px · origin: ${metrics.archOrigin}`,
        technicalLog: `Reconstructed curved MPR and ${metrics.crossSectionCount} cross-sections in ${seconds.toFixed(2)} s`,
      },
    );

    updateActiveSectionLocation();
    viewer.setReconstruction(reconstruction, activeCrossSectionIndex);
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
  return loadFiles(files, undefined, { restoreOnError: true, supersede: true }).catch((error) => {
    if (!error?.superseded) ws.reportError(error);
  });
}, { cancelExample: false });

$("axialSlice").addEventListener("input", () => {
  if (!input) return;
  const idx = Number($("axialSlice").value);
  $("axialSliceValue").textContent = `${idx + 1} / ${input.volume.dims[2]}`;
  viewer.setAxialSlice(idx);
});

$("activeSection").addEventListener("input", () => {
  const run = ws.getRun();
  if (!run) return;
  activeCrossSectionIndex = Number($("activeSection").value);
  viewer.setActiveCrossSection(activeCrossSectionIndex);
  updateActiveSectionLocation();
  if (ws.getView() === "report") {
    renderPanoramaReport($("report"), run, activeCrossSectionIndex);
  }
});

for (const id of [
  "slabThicknessMm",
  "slabMode",
  "crossSectionSpacingMm",
  "crossSectionWidthMm",
  "crossSectionHeightMm",
]) {
  $(id).addEventListener("change", () => ws.clearStaleRun());
  $(id).addEventListener("input", () => ws.clearStaleRun());
}

$("wlPreset").addEventListener("change", () => {
  const key = $("wlPreset").value;
  if (key !== "custom" && WL_PRESETS[key]) {
    $("windowWidth").value = String(WL_PRESETS[key].windowWidth);
    $("windowLevel").value = String(WL_PRESETS[key].windowLevel);
  }
  const wl = currentWindowLevel();
  viewer.setWindowLevel(wl.windowWidth, wl.windowLevel);
});

function handleCustomWlChange() {
  $("wlPreset").value = "custom";
  const wl = currentWindowLevel();
  viewer.setWindowLevel(wl.windowWidth, wl.windowLevel);
}
$("windowWidth").addEventListener("input", handleCustomWlChange);
$("windowLevel").addEventListener("input", handleCustomWlChange);

$("addPointModeBtn").addEventListener("click", () => {
  if (!input) return;
  addPointMode = !addPointMode;
  viewer.setAddPointMode(addPointMode);
  updateControls();
  ws.status(
    addPointMode ? "Click on the Axial panel to append a new arch control point" : "Add-point mode disabled",
    false,
    "technical",
  );
});

$("removePointBtn").addEventListener("click", () => {
  if (!input || archControlPointsMm.length <= 2) return;
  const idx = viewer.getSelectedPointIndex();
  archControlPointsMm.splice(idx, 1);
  archOrigin = "user-edited";
  ws.clearStaleRun();
  viewer.setControlPoints(archControlPointsMm, Math.max(0, idx - 1));
  updateControls();
  ws.status(`Removed arch point (${archControlPointsMm.length} points remaining)`, false, "analysis");
});

$("resetArchBtn").addEventListener("click", () => {
  if (!input) return;
  const axialIdx = initializeArchForInput(input.volume, input.isReferencePhantom, input.examplePreset);
  $("axialSlice").value = String(axialIdx);
  $("axialSliceValue").textContent = `${axialIdx + 1} / ${input.volume.dims[2]}`;
  viewer.setAxialSlice(axialIdx);
  viewer.setControlPoints(archControlPointsMm, 0);
  ws.clearStaleRun();
  updateControls();
  ws.status("Arch control points reset to initial spline", false, "analysis");
});

$("zoomInBtn").addEventListener("click", () => viewer.zoomBy(1.25));
$("zoomOutBtn").addEventListener("click", () => viewer.zoomBy(0.8));
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

$("runButton").addEventListener("click", () => {
  void reconstructPanorama(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation(
  {
    run: async ({ inputs, inputDetails, parameters, signal }) => {
      await loadFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal, { supersede: true });
      const overrides = Object.fromEntries(
        Object.entries(parameters ?? {}).filter(([, value]) => value !== undefined),
      );
      const merged = readSettings({ ...formValues(), ...overrides });
      applyFormSettings(merged);
      viewer.render();
      return reconstructPanorama(signal, merged);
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
