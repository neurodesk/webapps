import examples from "../examples.json";
import templateCatalogue from "../../../registry/templates.json";
import * as mindgrab from "@brainchop/core";
import NiiVue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import { register as registerFireants } from "@fireants/fireants";
import {
  assessAffine,
  choosePlausibleRegistration,
  describeFireantsFailure,
  finalNcc,
  prepareFireantsInput,
  validateFireantsOutput,
} from "@neurodesk/fireants/nifti";
import { registeredFileName } from "@neurodesk/fireants/outputs";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog, createViewerToolbar, errorMessage } from "@neurodesk/webapp-components/ui";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { withBackendChoice } from "@neurodesk/runtime-support/mindgrab/backend";
import { createRegistrationWorkspace } from "@neurodesk/registration/workspace";
import { formatBytes, startMemorySampler } from "./memory.js";
import { assertBackendAvailable, detectWebGpuAdapter, WEBGPU_UNAVAILABLE_REASON } from "./webgpu.js";

const $ = (id) => document.getElementById(id);
const { segment } = withBackendChoice(mindgrab);
const CPU_TIMEOUT_MS = 45 * 60 * 1000;

let webGpuAvailable = false;
let registrationController = null;
let progressStage = "";

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "FireANTs",
  subtitle: "CPU and WebGPU diffeomorphic MRI registration",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const ws = createRegistrationWorkspace({
  appId: "fireants",
  title: "FireANTs",
  mountWorkspace: false,
  examples,
  templateCatalogue,
  createViewer: () => new NiiVue({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] }),
  enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER },
  createToolbar: ({ contrast, views }) => createViewerToolbar({
    contrast,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
    views,
  }),
  log: createConsole({ id: "technicalLog" }),
  info: createInfoDialog({ id: "infoDialog" }),
  readyMessage: "Drag and drop files",
  onInit: async () => {
    const adapter = await detectWebGpuAdapter();
    webGpuAvailable = Boolean(adapter);
    if (!webGpuAvailable) {
      $("useGpu").checked = false;
      $("useGpu").title = WEBGPU_UNAVAILABLE_REASON;
      $("useGpu").closest("label")?.setAttribute("title", WEBGPU_UNAVAILABLE_REASON);
      $("gpuUnavailableNote").hidden = false;
    }
  },
  onBusyChange: ({ disabled }) => {
    $("useGpu").disabled = disabled || !webGpuAvailable;
    $("useSyn").disabled = disabled;
  },
  read: async (files) => (await readImageFiles(files)).map((file) => ({ name: file.name, file })),
  open: async (slot, candidate, { signal, viewerGroup, log }) => {
    const desc = await describeNiftiFile(candidate.file);
    signal?.throwIfAborted();
    if (desc.frames > 1) {
      throw new Error(`${candidate.file.name} has ${desc.frames} volumes (4D). Extract a single 3D volume first.`);
    }
    if (desc.dimensionality !== 3) {
      throw new Error(`${candidate.file.name} is ${desc.dimensionality}D. FireANTs requires a 3D volume.`);
    }
    const prepared = await prepareFireantsInput(await candidate.file.arrayBuffer(), candidate.file.name);
    signal?.throwIfAborted();
    if (prepared.notice) log.log(prepared.notice);
    const displayFile = prepared.sanitized
      ? new File([prepared.bytes], candidate.file.name.replace(/\.gz$/i, ""))
      : candidate.file;
    await viewerGroup.loadPane(slot, [{ url: displayFile, name: candidate.file.name }], { signal });
    const brainExtracted = candidate.brainExtracted ?? false;
    return { ...desc, brainExtracted, note: brainExtracted ? "brain extracted" : "not brain extracted" };
  },
  brainExtract: {
    segmenter: segment,
    assetPath: `${import.meta.env.BASE_URL}brainchop/`,
  },
  onCancel: () => {
    ws.status("Cancelling registration…");
    registrationController?.abort();
  },
  onPageHide: () => registrationController?.abort(),
  convertDicom: runDcm2niix,
  automationRegister: async ({ inputs, parameters, signal, progress }, { pair, setBusy }) => {
    assertBackendAvailable(parameters.backend, webGpuAvailable);
    setBusy(true);
    try {
      await pair.useWithin("fixed", { name: inputs.fixed[0].name, file: inputs.fixed[0] }, signal);
      await pair.useWithin("moving", { name: inputs.moving[0].name, file: inputs.moving[0] }, signal);
      $("useGpu").checked = parameters.backend === "webgpu";
      $("useSyn").checked = parameters.transform === "syn";
      const result = await register({
        moving: inputs.moving[0],
        fixed: inputs.fixed[0],
        backend: parameters.backend,
        transform: parameters.transform,
        signal,
        progress,
      });
      signal.throwIfAborted();
      if (!result) throw new DOMException("Registration cancelled", "AbortError");
      return result;
    } finally {
      setBusy(false);
    }
  },
});

// Engine log lines look like "--- Stage 1: Rigid (...) ---", "  Scale 4: fixed[...] x 200 iters"
// and "    iter 50/200 loss=...". Turn them into one short status line per update.
function describeProgress(line) {
  const stage = /^--- Stage \d+: (\w+)/.exec(line.trim());
  if (stage) {
    progressStage = stage[1];
    return `${progressStage} stage…`;
  }
  const scale = /^\s*Scale (\d+):.*?(\d+) iters/.exec(line);
  if (scale) return `${progressStage || "Registration"} · scale ${scale[1]} · ${scale[2]} iterations`;
  const iter = /^\s*iter (\d+)\/(\d+)/.exec(line);
  if (iter) return `${progressStage || "Registration"} · iteration ${iter[1]} of ${iter[2]}`;
  return null;
}

async function runFireantsOnce(fixedBytes, movingBytes, backend, transform, initArgs, onProgress, signal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  registrationController = controller;
  ws.progress.setCancellable(true);
  const capturedLogs = [];
  try {
    return await registerFireants(fixedBytes, movingBytes, {
      assetPath: `${import.meta.env.BASE_URL}cfireants/`,
      backend,
      transform,
      worker: true,
      signal: controller.signal,
      gzip: true,
      verbose: 2,
      args: initArgs,
      // CPU registration of 1 mm whole-brain images can take well over the engine's default 15 minutes.
      timeoutMs: backend === "cpu" ? CPU_TIMEOUT_MS : undefined,
      onLog: (line) => {
        capturedLogs.push(line);
        ws.log.log(line);
        const message = describeProgress(line);
        if (message) onProgress(message);
      },
    });
  } catch (error) {
    if (error?.code === "aborted") throw error;
    throw new Error(describeFireantsFailure(error, capturedLogs), { cause: error });
  } finally {
    signal?.removeEventListener("abort", abort);
    if (registrationController === controller) registrationController = null;
    ws.progress.setCancellable(false);
  }
}

async function runRegistration(fixed, moving, backend, transform, onProgress, signal) {
  signal?.throwIfAborted();
  const [fixedRaw, movingRaw] = await Promise.all([fixed.arrayBuffer(), moving.arrayBuffer()]);
  signal?.throwIfAborted();
  const fixedPrep = await prepareFireantsInput(fixedRaw, fixed.name);
  const movingPrep = await prepareFireantsInput(movingRaw, moving.name);
  const notices = [fixedPrep.notice, movingPrep.notice].filter(Boolean);
  for (const notice of notices) ws.log.log(notice);

  const primaryData = await runFireantsOnce(
    fixedPrep.bytes,
    movingPrep.bytes,
    backend,
    transform,
    ["--try-identity"],
    onProgress,
    signal,
  );
  let chosen = {
    data: primaryData,
    ...assessAffine(primaryData.log),
    ncc: finalNcc(primaryData.log),
    initMode: "try-identity",
  };
  let totalEngineMs = primaryData.elapsedMs;

  if (chosen.warning) {
    ws.log.log(`${chosen.warning} Retrying from scanner identity alone (--no-moments).`);
    onProgress("Checking alignment from scanner identity…");
    const retryData = await runFireantsOnce(
      fixedPrep.bytes,
      movingPrep.bytes,
      backend,
      transform,
      ["--no-moments"],
      onProgress,
      signal,
    );
    totalEngineMs += retryData.elapsedMs;
    const retry = {
      data: retryData,
      ...assessAffine(retryData.log),
      ncc: finalNcc(retryData.log),
      initMode: "no-moments",
    };
    const { winner, selected } = choosePlausibleRegistration(chosen, retry);
    chosen = selected;
    if (winner === "retry") {
      ws.log.log(`Kept scanner-identity retry (--no-moments, rotation ${chosen.rotationDeg.toFixed(1)}°).`);
    }
  }

  return {
    data: chosen.data,
    rotationDeg: chosen.rotationDeg,
    warning: chosen.warning,
    initMode: chosen.initMode,
    totalEngineMs,
    notices,
  };
}

function logMemory(backend, memory) {
  if (!memory) {
    ws.log.log(`Peak sampled page RAM (${backend}): unavailable in this browser.`);
    return;
  }
  let message = `Peak sampled page RAM (${backend}): ${formatBytes(memory.bytes)}`;
  if (backend === "webgpu") {
    message += memory.gpuBytes
      ? ` · GPU-attributed memory: ${formatBytes(memory.gpuBytes)}`
      : " · GPU-attributed memory: unavailable";
  }
  ws.log.log(message);
}

async function register({
  moving = ws.pair.moving?.candidate.file,
  fixed = ws.pair.fixed?.candidate.file,
  backend = $("useGpu").checked ? "webgpu" : "cpu",
  transform = $("useSyn").checked ? "syn" : "greedy",
  signal,
  progress = () => {},
} = {}) {
  if (!moving || !fixed) throw new Error("Choose both moving and fixed images.");
  assertBackendAvailable(backend, webGpuAvailable);
  signal?.throwIfAborted();
  ws.warnUnextractedInputs();
  const started = performance.now();
  progressStage = "";
  ws.progress.begin(`Starting ${transform} registration on ${backend}`, { cancellable: true });
  const stopMemorySampler = startMemorySampler();
  try {
    const run = await runRegistration(fixed, moving, backend, transform, (next) => {
      ws.status(next);
      progress({ message: next });
    }, signal);
    const { data, rotationDeg, warning, initMode, totalEngineMs, notices } = run;
    signal?.throwIfAborted();
    await validateFireantsOutput(data.image);
    signal?.throwIfAborted();
    const output = new File([data.image], registeredFileName(moving.name));
    await ws.showOutput({ file: output, syncReadout: true });
    signal?.throwIfAborted();
    const endToEnd = ((performance.now() - started) / 1000).toFixed(1);
    const engine = (totalEngineMs / 1000).toFixed(1);
    const execution = data.variant === "mt" ? `${data.threads} CPU threads` : data.variant === "gpu" ? "WebGPU" : "1 CPU thread";
    const allNotices = [...notices, ...(warning ? [warning] : [])];
    ws.showWarning(allNotices.join(" "));
    ws.complete(allNotices.length
      ? `Registration complete in ${endToEnd} s end to end · ${engine} s engine · ${execution} · ${allNotices[0]}`
      : `Registration complete in ${endToEnd} s end to end · ${engine} s engine · ${execution}`);
    return {
      artifacts: [{ role: "registered", file: output }],
      provenance: {
        algorithm: "FireANTs",
        backend,
        transform,
        variant: data.variant,
        threads: data.threads,
        initMode,
        engineElapsedMs: totalEngineMs,
        elapsedMs: performance.now() - started,
        ...(rotationDeg !== null ? { rotationDeg: Number(rotationDeg.toFixed(2)) } : {}),
        ...(notices.length ? { notices } : {}),
        ...(warning ? { warning } : {}),
      },
    };
  } catch (error) {
    ws.progress.end(errorMessage(error), { success: false });
    signal?.throwIfAborted();
    if (error?.code === "aborted") {
      ws.status("Registration cancelled. Your images are unchanged.");
      return;
    }
    throw new Error(`Registration failed: ${errorMessage(error)}`);
  } finally {
    logMemory(backend, await stopMemorySampler());
  }
}

$("runButton").onclick = () => void ws.runTask("Starting registration…", async () => {
  await ws.clearOutput();
  await register();
});
$("useGpu").onchange = () => void ws.runTask("Changing registration backend…", ws.clearOutput);
$("useSyn").onchange = () => void ws.runTask("Changing registration algorithm…", ws.clearOutput);

export default ws.exports;
