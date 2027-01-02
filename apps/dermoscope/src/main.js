// Dermoscope ABCD: deterministic dermoscopic preprocessing, lesion segmentation,
// and experimental automated ABCD morphometry in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./dermoscope.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultArchive,
  showFieldError,
  clearFieldError,
  createInfoDialog,
  createConsole,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import {
  cssToken,
  decodeBrowserRaster,
  mountDermWorkspace,
  paintLayer,
  runWorkerTask,
} from "@neurodesk/dermatology-core/workspace";
import { DERMOSCOPIC_COLORS } from "@neurodesk/dermoscope/core/color";
import workerUrl from "./worker.js?worker&url";
import { APP, SettingsError, readSettings } from "./config.js";
import {
  buildColorMapPixels,
  buildOverlayPixels,
  drawMorphometryGuides,
  renderAbcdReport,
} from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const layers = {
  original: document.createElement("canvas"),
  preprocessed: document.createElement("canvas"),
  overlay: document.createElement("canvas"),
  colors: document.createElement("canvas"),
};

let input = null;
let run = null;
let workerMessageId = 0;

function refreshDynamicLayers() {
  if (!run) return;
  const opacity = derm.getOverlayOpacity();
  paintLayer(
    layers.overlay,
    buildOverlayPixels(run.mask, run.boundaryMask, run.width, run.height, opacity),
    run.width,
    run.height,
  );
  paintLayer(
    layers.colors,
    buildColorMapPixels(run.abcd.color.colorMap, run.width, run.height, opacity),
    run.width,
    run.height,
  );
}

const derm = mountDermWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Experimental dermoscopy ABCD morphometry",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    deferUntilImage: true,
    views: [
      { id: "overlay", label: "Overlay", active: true },
      { id: "preprocessed", label: "Preprocessed" },
      { id: "colors", label: "Colors" },
      { id: "original", label: "Original" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Dermoscopy view",
    window: false,
    overlay: true,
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
  initialView: "overlay",
  initialOverlayOpacity: 0.5,
  resultArchive: createResultArchive("dermoscope-results.zip", (err) => derm.reportError(err)),
  examples,
  destroyExampleOnPagehide: true,
  onSettingsError: (error) => {
    if (error instanceof SettingsError) {
      showFieldError(derm.$(error.field), error.message);
    }
  },
  onResultView: (stage) => {
    if (!run) return;
    if (stage === "preprocessed") derm.setView("preprocessed");
    else if (stage === "mask") derm.setView("overlay");
    else if (stage === "metrics") derm.setView("report");
  },
  canView: (viewId) => (viewId === "report" && !run ? "Analyze a lesion to view the ABCD report" : true),
  onViewChange: (viewId) => {
    derm.results.setActive(run ? { overlay: "mask", preprocessed: "preprocessed", report: "metrics" }[viewId] : null);
  },
  onOverlayChange: () => {
    if (run) {
      refreshDynamicLayers();
      derm.draw();
    }
  },
  getCanvasImageSize: () => {
    if (!input) return null;
    const base = run && derm.getView() !== "original" ? layers.preprocessed : layers.original;
    return base.width && base.height ? { width: base.width, height: base.height } : null;
  },
  onDraw: ({ ctx, viewport, ratio, view, overlayOpacity }) => {
    if (!input || !viewport.width) return;
    const baseLayer = run && view !== "original" ? layers.preprocessed : layers.original;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(baseLayer, viewport.x, viewport.y, viewport.drawW, viewport.drawH);

    if (run && run.segmented && view === "overlay" && overlayOpacity > 0) {
      ctx.drawImage(layers.overlay, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
      drawMorphometryGuides(ctx, run, viewport, ratio, {
        primary: cssToken("--nd-color-primary") || "currentColor",
        warning: cssToken("--nd-color-warning") || "currentColor",
        muted: cssToken("--nd-color-text-muted") || "currentColor",
      });
    } else if (run && run.segmented && view === "colors" && overlayOpacity > 0) {
      ctx.drawImage(layers.colors, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
    }
  },
  onHover: ({ ix, iy, inside, view }) => {
    if (!inside) return "";
    if (!run || view === "original") {
      const o = (iy * input.width + ix) * 4;
      return `x ${ix} · y ${iy} · RGB(${input.data[o]}, ${input.data[o + 1]}, ${input.data[o + 2]})`;
    }
    const idx = iy * run.width + ix;
    const region = run.transparentMask?.[idx]
      ? "transparent"
      : run.vignetteMask[idx]
        ? "vignette"
        : run.mask[idx]
          ? `lesion · ${DERMOSCOPIC_COLORS[run.abcd.color.colorMap[idx] - 1]?.label ?? "classified"}`
          : "skin";
    const o = idx * 4;
    return `x ${ix} · y ${iy} · RGB(${run.preprocessedRgba[o]}, ${run.preprocessedRgba[o + 1]}, ${run.preprocessedRgba[o + 2]}) · ${region}`;
  },
  onBusyChange: (busy) => {
    for (const id of [
      "imageInput",
      "removeHair",
      "colorConstancy",
      "differentialStructures",
      "thresholdBias",
      "pixelsPerMm",
    ]) {
      derm.$(id).disabled = busy;
    }
    derm.$("runButton").disabled = busy || !input;
  },
  onSingleFileLoad: (filesSource, signal, { message = "Reading image…" } = {}) =>
    loadFiles(filesSource, signal, { message, restoreOnError: true }),
});

const { $, progress, status, technical, reportError } = derm;

function formValues() {
  return {
    removeHair: $("removeHair").checked,
    colorConstancy: $("colorConstancy").checked,
    differentialStructures: Number($("differentialStructures").value),
    thresholdBias: $("thresholdBias").value,
    pixelsPerMm: $("pixelsPerMm").value,
  };
}

function applyFormSettings(settings) {
  for (const field of $("controls").querySelectorAll('[aria-invalid="true"]')) clearFieldError(field);
  $("removeHair").checked = settings.removeHair;
  $("colorConstancy").checked = settings.colorConstancy;
  $("differentialStructures").value = String(settings.differentialStructures ?? 0);
  $("thresholdBias").value = String(settings.thresholdBias);
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
}

function clearRun() {
  run = null;
  derm.clearOutputs();
  derm.setView("overlay", { force: true });
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading image…", restoreOnError = false } = {},
) {
  const operation = derm.beginOperation(message, signal, { kind: "load", cancellable: true });
  try {
    const file = await derm.resolveSingleFile(filesSource, operation.signal);
    const decoded = await decodeBrowserRaster(file, { mode: "raw", signal: operation.signal });
    operation.signal.throwIfAborted();

    input = { file, ...decoded };
    $("differentialStructures").value = "0";
    clearRun();
    paintLayer(layers.original, input.data, input.width, input.height);
    derm.showFileInfo(`${file.name} · ${input.width} × ${input.height} · ${input.format.toUpperCase()}`);
    derm.draw();
    derm.syncCommittedFiles(file, false);
    progress.setProgress(0);
    status(`${file.name} loaded · ready for ABCD analysis`);
    technical(`Loaded ${file.name} (${input.width} × ${input.height}, ${input.format})`);
  } catch (error) {
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) derm.syncCommittedFiles(input?.file ?? null, true);
    throw error;
  } finally {
    derm.finishOperation(operation);
  }
}

async function analyzeLesion(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a dermoscopy image before running analysis.");
  const settings = readSettings(rawSettings);
  const operation = derm.beginOperation(`Analyzing ${input.file.name}…`, signal, {
    kind: "run",
    cancellable: true,
  });
  clearRun();
  try {
    const started = performance.now();
    const copy = new Uint8ClampedArray(input.data);
    const id = ++workerMessageId;
    const reply = await runWorkerTask(
      () => new Worker(workerUrl, { type: "module" }),
      { id, rgba: copy, width: input.width, height: input.height, settings },
      {
        transfer: [copy.buffer],
        matchId: id,
        signal: operation.signal,
        workerErrorMessage: "The dermoscopy worker failed.",
        onProgress: (value, message) => {
          progress.setProgress(value * 0.9, message);
          technical(message);
        },
      },
    );
    operation.signal.throwIfAborted();
    const result = reply.result;
    if (!result.segmented) {
      throw new Error(result.failureReason || "No lesion detected.");
    }

    const { record, files } = buildOutputFiles(result, {
      name: input.file.name,
      size: input.file.size,
      format: input.format,
    });
    run = { ...result, record, files };

    paintLayer(layers.preprocessed, run.preprocessedRgba, run.width, run.height);
    refreshDynamicLayers();
    renderAbcdReport($("report"), run, input.file.name);
    derm.setOutputs({ ...files, provenance: { ...files.provenance, viewable: false } });
    derm.setView("overlay");

    const seconds = (performance.now() - started) / 1000;
    const { scores, border } = run.abcd;
    const bLabel = scores.B !== null ? String(scores.B) : "—";
    const unavailableSectors = border.unavailableSectors;
    let summaryLog;
    let done;
    if (scores.tds !== null) {
      summaryLog = `ABCD (experimental): A=${scores.A}, B=${bLabel}, C=${scores.C}, D=${scores.D} · TDS ${scores.tds.toFixed(2)}`;
      done = `Analysis complete · TDS ${scores.tds.toFixed(2)} (A${scores.A} B${bLabel} C${scores.C} D${scores.D})`;
    } else if (scores.D !== null && unavailableSectors > 0) {
      summaryLog = `ABCD (experimental): A=${scores.A}, B=${bLabel}, C=${scores.C}, D=${scores.D} (TDS unavailable: ${unavailableSectors}/8 border sectors unavailable)`;
      done = `Analysis complete · A${scores.A} B${bLabel} C${scores.C} D${scores.D} (TDS unavailable: incomplete border)`;
    } else if (unavailableSectors > 0) {
      summaryLog = `ABCD (experimental): A=${scores.A}, B=${bLabel}, C=${scores.C} (D not scored; ${unavailableSectors}/8 border sectors unavailable; TDS not computed)`;
      done = `Analysis complete · A${scores.A} B${bLabel} C${scores.C} (D unscored; incomplete border)`;
    } else {
      summaryLog = `ABCD (experimental): A=${scores.A}, B=${bLabel}, C=${scores.C} (D not scored; TDS not computed)`;
      done = `Analysis complete · A${scores.A} B${bLabel} C${scores.C} (D unscored)`;
    }
    derm.log.log(summaryLog, "info", "analysis");
    technical(
      `Preprocessed ${run.width} × ${run.height} (vignette ${run.vignetteCoveragePct.toFixed(1)}%, hair ${run.hairCoveragePct.toFixed(1)}%, ${run.repairedPixels} px repaired) in ${seconds.toFixed(2)} s`,
    );
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(run.files).map(([role, { file }]) => ({ role, file })),
      provenance: run.record,
    };
  } catch (error) {
    run = null;
    derm.clearOutputs();
    progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    derm.finishOperation(operation);
  }
}

$("runButton").addEventListener("click", () => {
  void analyzeLesion(undefined, formValues()).catch(reportError);
});

derm.registerAutomation({
  analyze: async ({ inputs, parameters, signal }) => {
    await loadFiles(Promise.resolve(inputs.image), signal);
    const merged = readSettings({ ...formValues(), ...parameters });
    applyFormSettings(merged);
    return analyzeLesion(signal, merged);
  },
});

derm.notifyBusy();

export default Object.freeze({
  workspace: derm.workspace,
  toolbar: derm.toolbar,
  log: derm.log,
  info: derm.info,
  results: derm.results,
});
