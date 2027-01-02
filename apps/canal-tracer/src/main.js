// Mandibular Canal Tracer: 3D inferior alveolar nerve canal centerline tracing,
// orthogonal radial diameter profiling, optional root-apex clearance, and STL/NIfTI export.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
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
  SettingsError,
  isVerifiedMandiblePhantom,
  readSettings,
  referenceSeedsForSide,
  resolveSeedsForSide,
} from "./config.js";
import { createMprCanvasViewer, renderMprSnapshotPng } from "./mprCanvas.js";
import { renderCanalReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let input = null;
let seeds = { startMm: null, endMm: null, rootApexMm: null };
let loadSeq = 0;

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded", "AbortError"), { superseded: true });
}

function fmtCoords(pt) {
  return pt ? `${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm` : "not placed";
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "3D inferior alveolar canal tracing & STL/NIfTI export",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "mpr", label: "MPR", active: true },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Canal workspace view",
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
  canvasId: "mprCanvas",
  defaultView: "mpr",
  channels: true,
  SettingsError,
  advancedFields: ["targetIntensity", "windowWidth", "windowCenter"],
  reportEmptyMessage: "Trace a mandibular canal to view the morphometry report",
  resultViewForStage: (stage) => (stage === "annotated" || stage === "mask" || stage === "stl" ? "mpr" : "report"),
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
  onViewChange: (_viewId, { showReport }) => {
    ws.$("sliceSliders").hidden = !input || showReport;
    if (!showReport) viewer?.render();
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;
let activeSide = $("side").value;
const canvas = $("mprCanvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy));

function updateSeedSummary() {
  const el = $("seedSummary");
  if (!input) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  const parts = [`MF: ${fmtCoords(seeds.startMm)}`, `MnF: ${fmtCoords(seeds.endMm)}`];
  if (seeds.rootApexMm) parts.push(`Apex: ${fmtCoords(seeds.rootApexMm)}`);
  el.hidden = false;
  el.textContent = parts.join(" · ");
}

function updateSliceSliders(slices) {
  if (!input) return;
  const [nx, ny, nz] = input.volume.dims;
  $("axialSlider").max = String(Math.max(0, nz - 1));
  $("sagittalSlider").max = String(Math.max(0, nx - 1));
  $("coronalSlider").max = String(Math.max(0, ny - 1));
  $("axialSlider").value = String(slices.axial);
  $("sagittalSlider").value = String(slices.sagittal);
  $("coronalSlider").value = String(slices.coronal);
  $("axialOut").textContent = String(slices.axial + 1);
  $("sagittalOut").textContent = String(slices.sagittal + 1);
  $("coronalOut").textContent = String(slices.coronal + 1);
}

const viewer = createMprCanvasViewer(canvas, {
  getState: () => {
    const run = ws.getRun();
    return {
      seeds,
      profile: run?.analysis?.profile ?? null,
      mask: run?.analysis?.mask ?? null,
      rootApexClearance: run?.analysis?.summary?.rootApex ?? null,
    };
  },
  onSliceChange: updateSliceSliders,
  onPickWorldMm: ({ worldMm }) => {
    if (ws.isBusy() || !input) return;
    const mode = $("seedMode").value;
    if (mode === "start") {
      seeds.startMm = [...worldMm];
      ws.clearStaleRun();
      updateSeedSummary();
      updateControls();
      $("seedMode").value = seeds.endMm ? "rootApex" : "end";
      ws.status(`Mandibular foramen seed placed (${fmtCoords(seeds.startMm)})`, false, "technical");
    } else if (mode === "end") {
      seeds.endMm = [...worldMm];
      ws.clearStaleRun();
      updateSeedSummary();
      updateControls();
      ws.status(`Mental foramen seed placed (${fmtCoords(seeds.endMm)})`, false, "technical");
    } else if (mode === "rootApex") {
      seeds.rootApexMm = [...worldMm];
      ws.clearStaleRun();
      updateSeedSummary();
      updateControls();
      ws.status(`Root apex landmark placed (${fmtCoords(seeds.rootApexMm)})`, false, "technical");
    }
    $("location").textContent = `World (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm`;
  },
  onHover: ({ worldMm, greyValue }) => {
    if (!input) return;
    $("location").textContent = `(${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm · ${Math.round(greyValue)} CBCT GV`;
  },
});
ws.onDestroy(() => viewer.destroy());

function formValues() {
  return {
    side: $("side").value,
    targetIntensity: $("targetIntensity").value,
    startMm: seeds.startMm,
    endMm: seeds.endMm,
    rootApexMm: seeds.rootApexMm,
  };
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  const hasRequiredSeeds = Boolean(seeds.startMm && seeds.endMm);
  for (const id of [
    "imageInput", "side", "seedMode", "targetIntensity",
    "windowWidth", "windowCenter", "invertVolume",
    "axialSlider", "sagittalSlider", "coronalSlider",
  ]) {
    $(id).disabled = busy || (!hasInput && id.endsWith("Slider"));
  }
  $("clearRootApexBtn").disabled = busy || !hasInput || !seeds.rootApexMm;
  $("clearSeedsBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  $("runButton").disabled = busy || !hasInput || !hasRequiredSeeds;
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading CBCT volume…", restoreOnError = true, supersede = false } = {},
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
    if (restoreOnError) {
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
    const loaded = await loadCbctVolume(rawFiles, {
      readImageFiles,
      signal: current,
      decode: false,
      onProgress: (v, msg) => ws.progress.setProgress(v, msg),
      onLog: (msg) => ws.logLine(msg, "info", "technical"),
    });
    if (seq !== loadSeq) throw makeSupersededError();

    const workerCopy = loaded.bytes.slice();
    const volume = await runInWorker(
      workerUrl,
      { action: "decode", bytes: workerCopy.buffer },
      {
        signal: current,
        transfer: [workerCopy.buffer],
        errorLabel: "The mandibular canal worker failed.",
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          ws.progress.setProgress(value, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    if (seq !== loadSeq) throw makeSupersededError();

    const demo = examples.find(({ files }) => files[0].name === loaded.file.name && files[0].sha256 === loaded.sha256);
    if (input?.demo && !demo) $("targetIntensity").value = String(DEFAULTS.targetIntensity);
    const verifiedPhantom = isVerifiedMandiblePhantom(loaded.file.name, loaded.sha256);
    input = {
      file: loaded.file,
      sourceFiles: rawFiles,
      demo: Boolean(demo),
      volume,
      isVerifiedPhantom: verifiedPhantom,
      sha256: loaded.sha256,
    };
    activeSide = $("side").value;

    if (demo) {
      const settings = readSettings(demo.automation.parameters);
      activeSide = settings.side;
      $("side").value = settings.side;
      $("targetIntensity").value = String(settings.targetIntensity);
      seeds = { startMm: settings.startMm, endMm: settings.endMm, rootApexMm: settings.rootApexMm ?? null };
      $("seedMode").value = "rootApex";
    } else if (verifiedPhantom) {
      const ref = referenceSeedsForSide(activeSide);
      seeds = { startMm: ref.startMm, endMm: ref.endMm, rootApexMm: null };
      $("seedMode").value = "rootApex";
    } else {
      seeds = { startMm: null, endMm: null, rootApexMm: null };
      $("seedMode").value = "start";
    }

    $("invertVolume").checked = false;
    $("windowWidth").value = String(DEFAULTS.windowWidth);
    $("windowCenter").value = String(DEFAULTS.windowCenter);
    viewer.setWindowLevel({ width: DEFAULTS.windowWidth, center: DEFAULTS.windowCenter, inverted: false });

    ws.clearRun();
    const focusPt = seeds.startMm
      ? [
          0.5 * (seeds.startMm[0] + seeds.endMm[0]),
          0.5 * (seeds.startMm[1] + seeds.endMm[1]),
          0.5 * (seeds.startMm[2] + seeds.endMm[2]),
        ]
      : null;
    viewer.setVolume(volume, focusPt);
    ws.setEmptyStateHidden(true);
    $("sliceSliders").hidden = false;
    updateSeedSummary();
    ws.syncCommittedFiles("imageInput", rawFiles);

    const [nx, ny, nz] = volume.dims;
    const sp = volume.spacing.map((s) => s.toFixed(2)).join("×");
    ws.setFileInfo("fileInfo", "dropZone", `${loaded.file.name} · ${nx}×${ny}×${nz} · ${sp} mm`);
    ws.progress.setProgress(0);

    const readyMsg = demo
      ? "DentVoxel loaded · review the two mask-derived canal endpoints"
      : verifiedPhantom
        ? `${loaded.file.name} loaded with verified ${activeSide} reference foramen seeds · ready to trace`
        : `${loaded.file.name} loaded · place Mandibular Foramen and Mental Foramen seeds to trace`;
    ws.status(readyMsg);
    ws.logLine(`Loaded ${loaded.file.name} (${nx}×${ny}×${nz}, ${sp} mm, ${volume.affineSource}, verifiedPhantom=${verifiedPhantom})`, "info", "technical");
  } catch (error) {
    if (seq !== loadSeq) throw makeSupersededError();
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    throw error;
  } finally {
    if (seq === loadSeq) ws.finishOperation(operation);
    else operation.release();
  }
}

async function traceCanal(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a 3D CBCT NIfTI volume before tracing.");
  const settings = readSettings(rawSettings);
  const startMm = settings.startMm ?? seeds.startMm;
  const endMm = settings.endMm ?? seeds.endMm;
  const rootApexMm = settings.rootApexMm ?? seeds.rootApexMm;
  if (!startMm || !endMm) {
    throw new Error("Place both Mandibular Foramen (start) and Mental Foramen (end) seeds before tracing.");
  }

  const operation = ws.beginOperation("run", `Tracing ${settings.side} mandibular canal…`, signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    const frozenSeeds = {
      startMm: [...startMm],
      endMm: [...endMm],
      rootApexMm: rootApexMm ? [...rootApexMm] : null,
    };
    const frozenSettings = { side: settings.side, targetIntensity: settings.targetIntensity };
    const frozenWl = viewer.getWindowLevel();
    const volumeMeta = {
      dims: [...input.volume.dims],
      spacing: [...input.volume.spacing],
      affineSource: input.volume.affineSource,
      datatype: input.volume.datatype,
      isVerifiedPhantom: input.isVerifiedPhantom,
    };

    const dataCopy = new Float32Array(input.volume.data);
    const analysis = await runInWorker(
      workerUrl,
      {
        action: "trace",
        volume: { ...input.volume, dims: [...input.volume.dims], spacing: [...input.volume.spacing], affine: [...input.volume.affine], invAffine: [...input.volume.invAffine], warnings: [...(input.volume.warnings || [])], data: dataCopy },
        side: frozenSettings.side,
        startMm: frozenSeeds.startMm,
        endMm: frozenSeeds.endMm,
        rootApexMm: frozenSeeds.rootApexMm,
        targetIntensity: frozenSettings.targetIntensity,
        stepMm: DEFAULTS.stepMm,
      },
      {
        signal: current,
        transfer: [dataCopy.buffer],
        errorLabel: "The mandibular canal worker failed.",
        onProgress: (value, msg) => {
          ws.progress.setProgress(value * 0.94, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const annotatedPngBytes = renderMprSnapshotPng({
      volume: input.volume,
      seeds: frozenSeeds,
      profile: analysis.profile,
      mask: analysis.mask,
      rootApexClearance: analysis.summary.rootApex,
      windowWidth: frozenWl.width,
      windowCenter: frozenWl.center,
      invert: frozenWl.inverted,
    });

    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      volumeMeta,
      settings: frozenSettings,
      annotatedPngBytes,
    });

    const seconds = (performance.now() - started) / 1000;
    const { summary } = analysis;
    const apexNote = summary.rootApex
      ? summary.rootApex.wallClearanceMm !== null
        ? ` · Apex clearance ${summary.rootApex.wallClearanceMm.toFixed(1)} mm`
        : ` · Apex centerline ${summary.rootApex.centerlineDistanceMm.toFixed(1)} mm (wall unmeasured)`
      : "";
    const diamNote = summary.meanDiameterMm !== null
      ? `Mean Ø ${summary.meanDiameterMm.toFixed(2)} mm`
      : "Diameter unmeasured";
    const done = `Canal traced (${summary.side}) · Length ${summary.lengthMm.toFixed(1)} mm · ${diamNote}${apexNote}`;

    const pub = ws.publishRun(
      { analysis, record, files, csvText },
      {
        files,
        provenance: record,
        renderReport: (el, data) => renderCanalReport(el, data, input.file.name),
        statusMessage: done,
        analysisLog: `${done} · Lowest Z ${summary.lowestZMm.toFixed(2)} mm · ${summary.stlTriangleCount} STL tris`,
        technicalLog: `Traced ${summary.sampleCount} stations in ${seconds.toFixed(2)} s (${summary.expandedVoxels} expanded voxels, ${summary.maskVoxelCount} mask voxels)`,
      },
    );

    const midStation = analysis.profile[Math.floor(analysis.profile.length / 2)];
    if (midStation) viewer.focusWorldMm(midStation.pointMm);
    else viewer.render();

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

$("side").addEventListener("change", () => {
  const nextSide = $("side").value;
  ws.clearStaleRun();
  if (input) {
    seeds = resolveSeedsForSide({
      currentSeeds: seeds,
      previousSide: activeSide,
      nextSide,
      isVerifiedPhantom: Boolean(input.isVerifiedPhantom),
    });
    updateSeedSummary();
    if (input.isVerifiedPhantom && seeds.startMm && seeds.endMm) {
      viewer.focusWorldMm([
        0.5 * (seeds.startMm[0] + seeds.endMm[0]),
        0.5 * (seeds.startMm[1] + seeds.endMm[1]),
        0.5 * (seeds.startMm[2] + seeds.endMm[2]),
      ]);
      ws.status(`Applied verified ${nextSide} reference foramen seeds`, false, "technical");
    } else if (activeSide !== nextSide) {
      $("seedMode").value = "start";
      viewer.render();
      ws.status(`Switched to ${nextSide} mandible — previous seeds cleared; place both foramen seeds`, false, "analysis");
    }
  }
  activeSide = nextSide;
  updateControls();
});

$("targetIntensity").addEventListener("input", ws.clearStaleRun);
$("targetIntensity").addEventListener("change", ws.clearStaleRun);

$("clearRootApexBtn").addEventListener("click", () => {
  if (!input || !seeds.rootApexMm) return;
  seeds.rootApexMm = null;
  ws.clearStaleRun();
  updateSeedSummary();
  updateControls();
  viewer.render();
  ws.status("Root apex landmark cleared", false, "technical");
});

$("clearSeedsBtn").addEventListener("click", () => {
  if (!input) return;
  if (input.isVerifiedPhantom) {
    const ref = referenceSeedsForSide($("side").value);
    seeds = { startMm: ref.startMm, endMm: ref.endMm, rootApexMm: null };
    ws.status("Seeds reset to verified phantom reference coordinates", false, "analysis");
  } else {
    seeds = { startMm: null, endMm: null, rootApexMm: null };
    $("seedMode").value = "start";
    ws.status("Seeds cleared — place Mandibular Foramen and Mental Foramen seeds", false, "analysis");
  }
  ws.clearStaleRun();
  updateSeedSummary();
  updateControls();
  viewer.render();
});

function applyWindowLevelFromInputs() {
  const width = Number($("windowWidth").value);
  const center = Number($("windowCenter").value);
  viewer.setWindowLevel({
    width: Number.isFinite(width) && width >= 100 ? width : DEFAULTS.windowWidth,
    center: Number.isFinite(center) ? center : DEFAULTS.windowCenter,
    inverted: $("invertVolume").checked,
  });
}

$("windowWidth").addEventListener("input", applyWindowLevelFromInputs);
$("windowCenter").addEventListener("input", applyWindowLevelFromInputs);
$("invertVolume").addEventListener("change", applyWindowLevelFromInputs);
$("zoomInBtn").addEventListener("click", () => viewer.zoomBy(1.25));
$("zoomOutBtn").addEventListener("click", () => viewer.zoomBy(1 / 1.25));
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

for (const [plane, sliderId, outId] of [
  ["axial", "axialSlider", "axialOut"],
  ["sagittal", "sagittalSlider", "sagittalOut"],
  ["coronal", "coronalSlider", "coronalOut"],
]) {
  $(sliderId).addEventListener("input", () => {
    const idx = Number($(sliderId).value);
    $(outId).textContent = String(idx + 1);
    viewer.setSlice(plane, idx);
  });
}

$("runButton").addEventListener("click", () => {
  void traceCanal(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation(
  {
    trace: async ({ inputs, parameters = {}, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal, { supersede: true });
      const previousSide = activeSide;
      const parsed = readSettings({
        side: parameters.side ?? $("side").value,
        targetIntensity: parameters.targetIntensity ?? $("targetIntensity").value,
        startMmJson: parameters.startMmJson,
        endMmJson: parameters.endMmJson,
        rootApexMmJson: parameters.rootApexMmJson,
      });
      $("side").value = parsed.side;
      activeSide = parsed.side;
      $("targetIntensity").value = String(parsed.targetIntensity);
      seeds = resolveSeedsForSide({
        currentSeeds: seeds,
        previousSide,
        nextSide: parsed.side,
        isVerifiedPhantom: Boolean(input?.isVerifiedPhantom),
        startMm: parsed.startMm,
        endMm: parsed.endMm,
        rootApexMm: parsed.rootApexMm,
      });
      updateSeedSummary();
      updateControls();
      viewer.render();
      return traceCanal(signal, { side: parsed.side, targetIntensity: parsed.targetIntensity, ...seeds });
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
