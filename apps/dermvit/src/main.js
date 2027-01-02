// DermViT: local 7-class HAM10000 dermoscopic lesion classification + optional 5x5 occlusion
// sensitivity mapping with ONNX Runtime Web. Pure preprocessing & statistics live in @neurodesk/dermvit
// and execute in src/worker.js; this module owns the workspace UI, canvas overlay, report, and WebMCP.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./dermvit.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { renderReport } from "@neurodesk/dermatology-core/display";
import {
  createPersistentWorker,
  decodeBrowserRaster,
  mountDermWorkspace,
  paintLayer,
  releaseLayer,
} from "@neurodesk/dermatology-core/workspace";
import { normalizeInputRgba } from "@neurodesk/dermvit/core/vit";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  MAX_DECODED_BYTES,
  MODEL,
  SALIENCY_EXPORT_OPACITY,
  buildProvenance,
  readSettings,
} from "./config.js";
import { saliencyOverlayRgba } from "./display.js";
import {
  outputStem,
  predictionsCsv,
  probabilityChartSvg,
  provenanceJson,
} from "./outputs.js";
import examples from "../examples.json";

const layers = {
  base: document.createElement("canvas"),
  saliency: document.createElement("canvas"),
};

let input = null; // { file, width, height, format, rgba, hadTransparency }
let classification = null; // { result, settings, record, seconds }
let outputs = {};

function refreshSaliencyLayer() {
  if (!input || !classification?.result?.saliencyMap) return;
  const overlay = saliencyOverlayRgba(
    classification.result.saliencyMap,
    input.width,
    input.height,
    derm.getOverlayOpacity(),
  );
  paintLayer(layers.saliency, overlay, input.width, input.height);
}

const derm = mountDermWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "HAM10000 ViT dermoscopy classification",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "image", label: "Image", active: true },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Display",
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
  initialView: "image",
  initialOverlayOpacity: SALIENCY_EXPORT_OPACITY,
  logErrorsToTechnical: true,
  inputMode: "single",
  examples,
  onResultView: (stage) => {
    if (stage === "predictions") derm.setView("report");
    else if (stage === "saliency") derm.setView("image");
  },
  canView: (viewId) => (viewId === "report" && !classification ? "Classify an image first to view the report" : true),
  onViewChange: (viewId) => {
    if (viewId !== "report" && classification?.result?.saliencyMap) {
      refreshSaliencyLayer();
    }
  },
  onOverlayChange: () => {
    if (classification?.result?.saliencyMap) {
      refreshSaliencyLayer();
      derm.draw();
    }
  },
  getCanvasImageSize: () => (input ? { width: input.width, height: input.height } : null),
  onDraw: ({ ctx, viewport, overlayOpacity }) => {
    if (!input || !viewport.width) return;
    ctx.imageSmoothingEnabled = viewport.scale < 2;
    ctx.drawImage(layers.base, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
    if (classification?.result?.saliencyMap && overlayOpacity > 0) {
      ctx.drawImage(layers.saliency, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
    }
  },
  onHover: ({ ix, iy, inside }) => {
    if (!inside) return "";
    const idx = iy * input.width + ix;
    const base = idx * 4;
    const rgb = `RGB ${input.rgba[base]}, ${input.rgba[base + 1]}, ${input.rgba[base + 2]}`;
    if (classification?.result?.saliencyMap) {
      const relPct = Math.round(classification.result.saliencyMap[idx] * 100);
      return `x ${ix}, y ${iy} · ${rgb} · Occlusion sensitivity ${relPct}% (relative drop % of max positive drop)`;
    }
    return `x ${ix}, y ${iy} · ${rgb}`;
  },
  onBusyChange: (busy) => {
    $("imageInput").disabled = busy;
    $("colorConstancy").disabled = busy;
    $("computeSaliency").disabled = busy;
    $("backend").disabled = busy;
    $("runButton").disabled = busy || !input;
  },
  onExampleLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    await derm.cancelActiveLoad();
    assertCurrent();
    await loadFiles(
      fetchFiles().then((files) => {
        assertCurrent();
        return files;
      }),
      signal,
      { message: `Downloading ${example.label}…`, fromExample: true },
    );
    assertCurrent();
  },
  onSingleFileLoad: async (filesPromise) => {
    if (derm.isRunning()) {
      reportError(new Error("Wait for the current operation to finish, or cancel it."));
      return;
    }
    await derm.cancelActiveLoad();
    return loadFiles(filesPromise, undefined, { fromExample: false });
  },
  onPageHide: () => {
    workerClient.stop("Page closed");
  },
});

const { $, progress, status, technical, reportError } = derm;

const workerClient = createPersistentWorker(
  () => new Worker(workerUrl, { type: "module" }),
  {
    errorMessage: "The DermViT inference worker failed.",
    onProgress: (value, message) => {
      if (derm.isRunning()) progress.setProgress(value, message);
    },
    onLog: (message) => technical(message),
  },
);

function renderClassificationReport() {
  if (!classification) {
    renderReport($("report"), null);
    return;
  }
  const { result, settings } = classification;
  const { summary } = result;
  const top = summary.top;
  const backendLabel = result.backend === "webgpu"
    ? "WebGPU"
    : `WebAssembly (${result.threads} thread${result.threads === 1 ? "" : "s"})`;
  const colorNote = settings.colorConstancy && result.colorConstancyGains
    ? `Shades of Gray (p=6) gains R=${result.colorConstancyGains.r}, G=${result.colorConstancyGains.g}, B=${result.colorConstancyGains.b}`
    : "No color constancy preprocessing";
  const alphaNote = input?.hadTransparency ? ", alpha composited over white" : "";
  const saliencyNote = result.saliency
    ? `5×5 occlusion sensitivity computed for ${result.saliency.topClassCode} (max softmax drop ${(result.saliency.maxDrop * 100).toFixed(1)}%; PNG exported at ${result.saliency.exportWidth}×${result.saliency.exportHeight}, ${Math.round(result.saliency.exportOpacity * 100)}% opacity).`
    : "Occlusion sensitivity not computed.";

  renderReport($("report"), [
    {
      kind: "message",
      tone: "warning",
      text: "Research and educational use only — outputs are uncalibrated softmax scores, not clinical probabilities. DermViT is not a medical device and must not be used for clinical diagnosis, screening, or triage.",
    },
    {
      kind: "lead",
      text: `Top class: ${top.code} (${top.label}) · Softmax score ${(top.probability * 100).toFixed(1)}% (uncalibrated) · Margin ${(summary.margin * 100).toFixed(1)}% · Entropy ${summary.entropyBits.toFixed(2)} bits (${(summary.normalizedEntropy * 100).toFixed(0)}% of max)`,
    },
    {
      kind: "figure",
      caption: "HAM10000 7-class uncalibrated softmax scores",
      svg: probabilityChartSvg(summary),
    },
    {
      kind: "table",
      caption: "Ranked HAM10000 uncalibrated softmax scores",
      headers: ["Rank", "Code", "Lesion class", "Softmax score", "Logit"],
      rows: summary.ranked.map((item) => ({
        cells: [
          String(item.rank),
          item.code,
          item.label,
          `${(item.probability * 100).toFixed(2)}%`,
          item.logit.toFixed(3),
        ],
        flag: item.rank === 1 ? "top" : undefined,
      })),
      numericCols: [0, 3, 4],
    },
    {
      kind: "notes",
      text: `Model: ${MODEL.name} (${MODEL.architecture}). Backend: ${backendLabel}${result.ortVersion ? ` · ORT ${result.ortVersion}` : ""} · Inference ${result.inferenceSeconds.toFixed(2)} s. Preprocessing: sRGB${alphaNote}, ${MODEL.imageSize}×${MODEL.imageSize} Pillow antialiased bilinear, ${colorNote}. ${saliencyNote}`,
    },
  ]);
}

function rebuildOutputs(record) {
  if (!classification || !input) {
    outputs = {};
    derm.clearOutputs();
    return;
  }
  const stem = outputStem(input.file.name);
  const { result } = classification;
  const csvFile = new File([predictionsCsv(result.summary)], `${stem}_dermvit-predictions.csv`, {
    type: "text/csv",
  });
  const provFile = new File([provenanceJson(record)], `${stem}_dermvit-provenance.json`, {
    type: "application/json",
  });

  const next = {
    predictions: {
      description: `Predictions · ${result.summary.top.code} (${(result.summary.top.probability * 100).toFixed(1)}% softmax)`,
      file: csvFile,
    },
  };
  if (result.saliency && result.saliencyPng) {
    const pngFile = new File([result.saliencyPng], `${stem}_dermvit-saliency.png`, { type: "image/png" });
    next.saliency = {
      description: `Occlusion saliency (${result.saliency.topClassCode}) · PNG`,
      file: pngFile,
    };
  }
  next.provenance = {
    description: "Provenance · JSON",
    file: provFile,
    viewable: false,
  };

  outputs = next;
  derm.setOutputs(outputs);
}

function formSettings() {
  return readSettings({
    backend: $("backend").value,
    colorConstancy: $("colorConstancy").checked,
    computeSaliency: $("computeSaliency").checked,
  });
}

function applySettingsToForm(settings) {
  $("backend").value = settings.backend;
  $("colorConstancy").checked = settings.colorConstancy;
  $("computeSaliency").checked = settings.computeSaliency;
}

function clearOutputs() {
  classification = null;
  outputs = {};
  derm.clearOutputs();
  releaseLayer(layers.saliency);
  $("location").textContent = "";
  derm.setView("image", { force: true });
}

function onSettingChange() {
  if (!classification) return;
  clearOutputs();
  if (input && !derm.isBusy()) {
    progress.setProgress(0);
    status("Settings changed · click Classify lesion");
  }
}

$("colorConstancy").addEventListener("change", onSettingChange);
$("computeSaliency").addEventListener("change", onSettingChange);
$("backend").addEventListener("change", onSettingChange);

function loadFiles(filesPromise, signal, { message = "Reading image…", fromExample = false } = {}) {
  const operation = derm.beginOperation(message, signal, { kind: "load" });
  clearOutputs();
  return derm.trackLoadingPromise((async () => {
    try {
      const file = await derm.resolveSingleFile(filesPromise, operation.signal);
      progress.setIndeterminate(`Decoding ${file.name}…`);
      const decoded = await decodeBrowserRaster(file, {
        mode: "srgb",
        maxBytes: MAX_DECODED_BYTES,
        normalizeRgba: normalizeInputRgba,
        signal: operation.signal,
      });
      operation.signal.throwIfAborted();
      input = {
        file,
        width: decoded.width,
        height: decoded.height,
        format: decoded.format,
        rgba: decoded.data,
        hadTransparency: decoded.hadTransparency,
      };
      if (!fromExample) {
        derm.exampleControl.reset();
      }
      paintLayer(layers.base, input.rgba, input.width, input.height);
      derm.showFileInfo(`${file.name} · ${decoded.width} × ${decoded.height} · ${decoded.format.toUpperCase()}`);
      derm.draw();
      derm.syncCommittedFiles(file);
      progress.setProgress(0);
      status(`${file.name} loaded · click Classify lesion`);
      technical(
        `Decoded color-managed sRGB ${decoded.format.toUpperCase()} image: ${decoded.width} × ${decoded.height} (${file.size} bytes)${decoded.hadTransparency ? " · alpha composited over white" : ""}`,
      );
    } catch (error) {
      progress.stopTimer(true);
      progress.setCancellable(false);
      progress.setProgress(0);
      derm.syncCommittedFiles(input?.file ?? null);
      throw error;
    } finally {
      derm.finishOperation(operation);
    }
  })());
}

async function runClassification(signal, settings = formSettings(), onAutomationProgress = null) {
  if (!input) throw new Error("Load a dermoscopy image before classifying.");
  const operation = derm.beginOperation(`Classifying ${input.file.name}…`, signal, { kind: "run" });
  clearOutputs();
  try {
    const started = performance.now();
    const rgbaCopy = new Uint8ClampedArray(input.rgba);
    const result = await workerClient.call(
      {
        type: "classify",
        rgba: rgbaCopy,
        width: input.width,
        height: input.height,
        backend: settings.backend,
        colorConstancy: settings.colorConstancy,
        computeSaliency: settings.computeSaliency,
      },
      {
        transfer: [rgbaCopy.buffer],
        signal: operation.signal,
        onProgress: (value, message) => {
          onAutomationProgress?.({ value, message });
        },
      },
    );
    operation.signal.throwIfAborted();
    const seconds = (performance.now() - started) / 1000;
    const record = buildProvenance({
      file: input.file,
      width: input.width,
      height: input.height,
      format: input.format,
      alphaComposited: input.hadTransparency,
      settings,
      result,
      seconds,
    });
    classification = { result, settings, record, seconds };
    if (result.saliencyMap) refreshSaliencyLayer();
    renderClassificationReport();
    rebuildOutputs(record);
    derm.setView(result.saliencyMap ? "image" : "report");

    const top = result.summary.top;
    const summaryText = `Classified: ${top.code} (${(top.probability * 100).toFixed(1)}% softmax) · ${result.backend}`;
    progress.end(summaryText);
    status(summaryText);
    derm.log.log(
      `${input.file.name} → ${result.summary.ranked.map((r) => `${r.code} ${(r.probability * 100).toFixed(1)}%`).join(", ")} (uncalibrated softmax)`,
      "info",
      "analysis",
    );

    return {
      artifacts: [
        { role: "predictions", file: outputs.predictions.file },
        ...(outputs.saliency ? [{ role: "saliency", file: outputs.saliency.file }] : []),
        { role: "provenance", file: outputs.provenance.file },
      ],
      provenance: record,
      measurements: {
        scoreType: "uncalibrated-softmax",
        topClass: top.code,
        topLabel: top.label,
        topSoftmaxScore: top.probability,
        margin: result.summary.margin,
        entropyBits: result.summary.entropyBits,
        normalizedEntropy: result.summary.normalizedEntropy,
        softmaxScores: Object.fromEntries(result.summary.ranked.map((item) => [item.code, item.probability])),
      },
    };
  } catch (error) {
    progress.reset(input ? "Ready" : undefined);
    throw error;
  } finally {
    derm.finishOperation(operation);
  }
}

$("runButton").addEventListener("click", () => {
  if (input && !derm.isBusy()) {
    void runClassification(undefined, formSettings()).catch(reportError);
  }
});

derm.registerAutomation({
  classify: async ({ inputs, parameters, signal, progress: reportProgress }) => {
    try {
      if (derm.isRunning()) {
        throw new Error("Wait for the current operation to finish, or cancel it.");
      }
      derm.exampleControl?.cancel();
      await derm.cancelActiveLoad();
      signal?.throwIfAborted();
      await loadFiles(Promise.resolve(inputs.image), signal, { fromExample: false });
      const settings = readSettings({ ...formSettings(), ...parameters });
      applySettingsToForm(settings);
      return await runClassification(signal, settings, reportProgress);
    } catch (error) {
      reportError(error);
      throw error;
    }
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
