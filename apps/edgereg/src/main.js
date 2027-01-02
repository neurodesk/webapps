import examples from "../examples.json";
import templateCatalogue from "../../../registry/templates.json";
import NiiVueGPU, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import { Niimath } from "@niivue/niimath";
import {
  MIN_REGISTRATION_OVERLAP,
  OUTPUT_DATA_TYPE,
  registeredName,
  registrationChain,
} from "@neurodesk/edgereg";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog, createViewerToolbar, errorMessage } from "@neurodesk/webapp-components/ui";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { createRegistrationWorkspace } from "@neurodesk/registration/workspace";
import { handleRobustFovChange, registrationControlState } from "./controls.js";

const $ = (id) => document.getElementById(id);
let output = null;
let cancelled = false;
let niimath = new Niimath();
let niimathReady;
let niftiWorker = null;
let niftiJobId = 0;
const niftiPending = new Map();
const preparedCache = new WeakMap();

niimath.setOutputDataType(OUTPUT_DATA_TYPE);

function runNiftiWorker(payload, transfer = [], signal) {
  signal?.throwIfAborted();
  if (!niftiWorker) {
    niftiWorker = new Worker(new URL("./nifti-worker.js", import.meta.url), { type: "module" });
    niftiWorker.onmessage = ({ data }) => {
      const entry = niftiPending.get(data.id);
      if (!entry) return;
      niftiPending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data);
    };
    niftiWorker.onerror = (event) => {
      const err = new Error(event.message || "NIfTI helper worker failed.");
      for (const entry of niftiPending.values()) entry.reject(err);
      niftiPending.clear();
      niftiWorker?.terminate();
      niftiWorker = null;
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++niftiJobId;
    const onAbort = () => {
      niftiPending.delete(id);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    niftiPending.set(id, {
      resolve: (value) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      reject: (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    });
    niftiWorker.postMessage({ id, ...payload }, transfer);
  });
}

async function prepareImageOnce(file, signal) {
  const cached = preparedCache.get(file);
  if (cached) return cached;
  const buffer = await file.arrayBuffer();
  signal?.throwIfAborted();
  const res = await runNiftiWorker({ op: "prepare", buffer, label: file.name }, [buffer], signal);
  const runFile = res.sanitized
    ? new File([res.sanitizedBytes], file.name.replace(/\.gz$/i, ""))
    : file;
  const entry = { runFile, sanitized: res.sanitized, nonFiniteCount: res.nonFiniteCount, notice: res.notice };
  preparedCache.set(file, entry);
  return entry;
}

function resetNiimath() {
  niimath.dispose();
  niimath = new Niimath();
  niimath.setOutputDataType(OUTPUT_DATA_TYPE);
  niimathReady = undefined;
}

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "EdgeReg",
  subtitle: "Browser-native affine MRI registration",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const ws = createRegistrationWorkspace({
  appId: "edgereg",
  title: "EdgeReg",
  mountWorkspace: false,
  examples,
  templateCatalogue,
  createViewer: () => new NiiVueGPU({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] }),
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
  onBusyChange: ({ busy, viewersReady, pairReady, pair }) => {
    const controls = registrationControlState({ busy, viewersReady, pairReady });
    pair.disabled = controls.pairDisabled;
    $("robustFov").disabled = controls.robustFovDisabled;
    $("runButton").disabled = controls.runDisabled;
  },
  onClearOutput: () => {
    output = null;
  },
  read: async (files) => (await readImageFiles(files)).map((file) => ({ name: file.name, file })),
  open: async (slot, candidate, { signal, viewerGroup, log }) => {
    const desc = await describeNiftiFile(candidate.file);
    signal?.throwIfAborted();
    const prep = await prepareImageOnce(candidate.file, signal);
    signal?.throwIfAborted();
    if (prep.notice) log.log(prep.notice, "info");
    await viewerGroup.loadPane(slot, [{ url: prep.runFile, name: candidate.file.name }], { signal });
    return desc;
  },
  onCancel: () => {
    cancelled = true;
    resetNiimath();
    ws.progress.end("Registration cancelled. Your images are unchanged.", { success: false });
    ws.status("Registration cancelled. Your images are unchanged.");
  },
  onPageHide: () => {
    niftiWorker?.terminate();
    niftiWorker = null;
    niimath.dispose();
  },
  convertDicom: runDcm2niix,
  automationRegister: async ({ inputs, parameters, signal, progress }, { pair, setBusy }) => {
    cancelled = false;
    setBusy(true);
    try {
      await pair.useWithin("fixed", { name: inputs.fixed[0].name, file: inputs.fixed[0] }, signal);
      await pair.useWithin("moving", { name: inputs.moving[0].name, file: inputs.moving[0] }, signal);
      $("robustFov").checked = parameters.robustFov;
      const result = await register({ moving: inputs.moving[0], fixed: inputs.fixed[0], robustFov: parameters.robustFov, signal, progress });
      signal.throwIfAborted();
      if (!result) throw new DOMException("Registration cancelled", "AbortError");
      return result;
    } finally {
      setBusy(false);
    }
  },
});

async function register({
  moving = ws.pair.moving?.candidate.file,
  fixed = ws.pair.fixed?.candidate.file,
  robustFov = $("robustFov").checked,
  signal,
  progress = () => {},
} = {}) {
  if (!moving || !fixed) throw new Error("Choose both moving and fixed images.");
  signal?.throwIfAborted();
  cancelled = false;
  const abort = () => { cancelled = true; resetNiimath(); };
  signal?.addEventListener("abort", abort, { once: true });
  const started = performance.now();
  ws.progress.begin("Registering the moving image to the fixed image…", { cancellable: true });
  ws.log.log("Registering the moving image to the fixed image…");
  progress({ message: "Registering the moving image to the fixed image" });
  try {
    const [movingPrep, fixedPrep] = await Promise.all([
      prepareImageOnce(moving, signal),
      prepareImageOnce(fixed, signal),
    ]);
    signal?.throwIfAborted();
    if (cancelled) return;
    const notices = [fixedPrep.notice, movingPrep.notice].filter(Boolean);
    const [movingBuf, fixedBuf] = await Promise.all([
      movingPrep.runFile.arrayBuffer(),
      fixedPrep.runFile.arrayBuffer(),
    ]);
    signal?.throwIfAborted();
    if (cancelled) return;
    const centered = await runNiftiWorker(
      { op: "center", moving: movingBuf.slice(0), fixed: fixedBuf.slice(0) },
      [],
      signal,
    );
    signal?.throwIfAborted();
    if (cancelled) return;

    niimathReady ||= niimath.init();
    await niimathReady;
    signal?.throwIfAborted();
    if (cancelled) return;

    const originalBlob = await registrationChain(niimath.image(movingPrep.runFile), fixedPrep.runFile, { robustFov }).run("registered.nii");
    signal?.throwIfAborted();
    if (cancelled) return;
    let reslicedBuffer = await originalBlob.arrayBuffer();
    let centeredInit = false;
    let alignmentWarning = null;

    if (centered.shifted && centered.centeredBytes) {
      ws.log.log(`Initial box overlap was ${Math.round(centered.boxOverlap * 100)}%; testing centre-aligned start as well.`);
      ws.status("Testing centre-aligned initialization…");
      progress({ message: "Testing centre-aligned initialization" });
      const centeredFile = new File([centered.centeredBytes], moving.name.replace(/\.gz$/i, ""));
      const centeredBlob = await registrationChain(niimath.image(centeredFile), fixedPrep.runFile, { robustFov }).run("registered.nii");
      signal?.throwIfAborted();
      if (cancelled) return;
      const centeredResliced = await centeredBlob.arrayBuffer();
      const pick = await runNiftiWorker(
        {
          op: "select",
          fixed: fixedBuf.slice(0),
          moving: movingBuf.slice(0),
          original: reslicedBuffer.slice(0),
          centered: centeredResliced.slice(0),
        },
        [],
        signal,
      );
      signal?.throwIfAborted();
      if (cancelled) return;
      if (pick.winner === "centered") {
        reslicedBuffer = centeredResliced;
        centeredInit = true;
        ws.log.log(`Kept centre-aligned registration (NMI=${pick.centeredScore.nmi.toFixed(4)} vs original NMI=${Number.isFinite(pick.originalScore.nmi) ? pick.originalScore.nmi.toFixed(4) : "n/a"}).`);
      } else {
        ws.log.log(`Kept original-header registration (NMI=${Number.isFinite(pick.originalScore.nmi) ? pick.originalScore.nmi.toFixed(4) : "n/a"} vs centred NMI=${Number.isFinite(pick.centeredScore.nmi) ? pick.centeredScore.nmi.toFixed(4) : "n/a"}).`);
      }
      if (pick.warning) alignmentWarning = pick.warning;
    }

    const { overlap } = await runNiftiWorker(
      { op: "overlap", fixed: fixedBuf.slice(0), resliced: reslicedBuffer.slice(0), moving: movingBuf.slice(0) },
      [],
      signal,
    );
    signal?.throwIfAborted();
    if (cancelled) return;
    output = new File([reslicedBuffer], registeredName(moving.name));
    await ws.showOutput({ file: output, syncReadout: true });
    signal?.throwIfAborted();
    if (cancelled) {
      await ws.clearOutput();
      return;
    }
    const lowOverlap = overlap && (overlap.outputConstant || overlap.overlapFraction < MIN_REGISTRATION_OVERLAP);
    let overlapWarning = null;
    if (lowOverlap) {
      const pct = Math.round(overlap.overlapFraction * 100);
      overlapWarning = overlap.outputConstant
        ? "Warning: registration diverged — the resliced output has no foreground signal (0% overlap)."
        : `Warning: registration may have diverged — only ${pct}% foreground overlap.`;
    }
    const warning = [overlapWarning, alignmentWarning].filter(Boolean).join(" ") || null;
    const banner = [warning, ...notices].filter(Boolean).join(" ");
    ws.showWarning(banner);
    ws.complete(banner ? (warning ? banner : `Registration complete · ${notices.join(" ")}`) : "Registration complete");
    return {
      artifacts: [{ role: "registered", file: output }],
      provenance: {
        algorithm: "niimath allineate",
        robustFov,
        ...(centeredInit ? { centeredInit: true } : {}),
        ...(overlap ? { overlapFraction: Number(overlap.overlapFraction.toFixed(4)) } : {}),
        ...(notices.length ? { notices } : {}),
        ...(warning ? { warning } : {}),
        elapsedMs: performance.now() - started,
      },
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (cancelled) return;
    resetNiimath();
    ws.progress.end(errorMessage(error), { success: false });
    throw new Error(`Registration failed: ${errorMessage(error)}`);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

$("runButton").onclick = () => void ws.runTask("Starting registration…", async () => {
  await ws.clearOutput();
  await register();
});
$("robustFov").onchange = () => {
  handleRobustFovChange({
    hasOutput: Boolean(output),
    invalidate: () => void ws.runTask("Robust FOV changed. Click Register images to re-run.", ws.clearOutput),
  });
};

export default ws.exports;
