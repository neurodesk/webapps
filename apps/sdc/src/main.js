// SDC: susceptibility distortion correction in this browser, from a reverse phase-encoding b = 0
// pair (PyHySCO port, or clean-room B-spline PE-polar) or from a DWI series and a T1w (sdcflows'
// SyN-SDC, or Synb0-DisCo with B-spline PE-polar; packages/sdc).
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVueGPU, { SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createFileField,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createNiivueVolumePreview,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createNiftiFromData, decodeNiftiBuffer, downloadFile, readNiftiFrames, sameNiftiGrid } from "@neurodesk/webapp-components/file-io";
import { imageFiles, registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readDiffusionSeries, readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { PRIOR_FILES, acquisition } from "@neurodesk/sdc/syn";
import registrationWorker from "@neurodesk/hmc-registration/worker?worker&url";
import denoiseWorker from "@neurodesk/ants-denoise/worker?worker&url";
import n4Worker from "@neurodesk/sdc/syn/n4-worker?worker&url";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { threadCount } from "@neurodesk/pepolar";
import pepolarWorker from "@neurodesk/pepolar/worker?worker&url";
import greedyWorker from "@neurodesk/greedy/worker?worker&url";
import fieldFitUrl from "@neurodesk/sdc/field-fit.wasm?url";
import priorManifest from "../../../models/sdc.manifest.json";
import synb0Manifest from "../../../models/sdc-synb0.manifest.json";
import { APP } from "./config.js";
import { fieldSummaryText, missingAcquisition, selectBidsSyn, selectSynSeries, stageProgress, synb0Progress } from "./syn.js";
import { b0Frames, chosenReadout, describeGridMismatch, fieldExecution, fieldProvenance, fieldSidecar, meanFrames, outputNames, pairReadout, selectBidsPair, selectPair, seriesReadout, voxelSizes } from "./pipeline.js";
import { estimateField } from "./estimate.js";
import { parsePepolarProgress, pepolarInput, pepolarOutputNames, pepolarProvenance, pepolarSidecar } from "./pepolar.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "SDC",
  subtitle: "Susceptibility distortion correction",
  controlsContract: { privacy: "#privacyBtn" },
});

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};
const viewer = new NiiVueGPU({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] });
const viewerReady = viewer.attachTo("gl1").then(() => {
  viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
  viewer.isLegendVisible = false;
});
const toolbar = createViewerToolbar({ contrast: viewer, overlay: false, colormap: false, download: false, screenshot: false });
toolbar.addEventListener("nd-view-change", ({ detail }) => {
  viewer.sliceType = SLICE_TYPES[detail.value] ?? SLICE_TYPE.MULTIPLANAR;
});
$("viewer").prepend(toolbar);
const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

/** The two loaded inputs, each { name, sidecar, header buffer, mean, frames used, total frames }. */
let pair = null;
/** pairReadout of the loaded pair: the readout box's starting value and the sidecars' values. */
let pairTiming = null;
/** The loaded SyN-SDC inputs: { files, dims, dwi, bval, bvec, sidecar, t1w, missing }. */
let syn = null;
/** Uploaded brain masks for SyN-SDC, each a File, or null for MindGrab's. */
const masks = { dwi: null, t1w: null };
let loading = null;
let running = null;
let outputs = {};

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

const results = createResultList({
  element: $("resultList"),
  onView: (_stage, result) => {
    if (loading || running) return;
    const preview = result.overlay && outputs.after ? { file: outputs.after.file, overlay: { file: result.file, range: result.overlay } } : { file: result.file };
    void showVolume(preview).catch((error) => status(error.message, true));
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

const showVolume = createNiivueVolumePreview({ viewer, ready: viewerReady, emptyState: $("emptyState") });

async function gzipFile(buffer, name) {
  const stream = new Blob([buffer]).stream().pipeThrough(new CompressionStream("gzip"));
  return new File([await new Response(stream).arrayBuffer()], name, { type: "application/gzip" });
}

function clearOutputs() {
  outputs = {};
  results.render();
  $("outputSection").open = false;
}

/** SyN-SDC and Synb0-DisCo take a DWI series and a T1w; the pair methods take two b = 0 images. */
const isSyn = () => ["syn", "synb0"].includes($("method").value);
const isSynb0 = () => $("method").value === "synb0";
const isPepolar = () => $("method").value === "pepolar";

function setBusy(busy) {
  $("imageInput").disabled = busy;
  $("resultList").inert = busy;
  exampleControl?.setDisabled(busy);
  for (const id of ["method", "direction", "readout", "pairReadout", "registration", "clearMasks"]) $(id).disabled = busy;
  $("prior").disabled = busy || $("registration").value === "greedy";
  maskFields.dwi.disabled = busy || !isSyn() || isSynb0();
  maskFields.t1w.disabled = busy || !isSyn();
  $("reference").disabled = busy || !pair;
  $("runButton").disabled = busy || !(isSyn() ? syn : pair);
}

/** One input: its b = 0 mean and what the summary shows. */
async function readInput(entry, signal) {
  const buffer = await decodeNiftiBuffer(await entry.image.arrayBuffer());
  signal.throwIfAborted();
  const { data, dims, frames, header } = readNiftiFrames(buffer);
  const bval = entry.bval ? await entry.bval.text() : null;
  const used = b0Frames(bval, frames);
  const voxels = dims[0] * dims[1] * dims[2];
  return {
    name: entry.image.name,
    sidecar: entry.sidecar,
    buffer,
    dims,
    affine: header.affine,
    frames,
    used: used.length,
    mean: meanFrames(data, voxels, used),
  };
}

function describe(input) {
  const volumes = input.frames > 1 ? ` · b = 0 mean of ${input.used}/${input.frames}` : "";
  return `${input.name} · ${input.sidecar.PhaseEncodingDirection}${volumes}`;
}

function renderPair() {
  const [first, second] = pair;
  $("fileInfo").hidden = false;
  $("fileInfo").textContent = `Image 1: ${describe(first)}`;
  $("pairInfo").hidden = false;
  $("pairInfo").textContent = `Image 2: ${describe(second)}`;
  $("reference").replaceChildren(...pair.map((input, k) => new Option(input.name, String(k), k === 0, k === 0)));
}

async function loadFiles(filesPromise, signal, { ordered = false } = {}) {
  if (loading || running) throw new Error("Wait for the current operation to finish, or cancel it.");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  setBusy(true);
  progress.begin("Reading images…");
  status("Reading images…");
  try {
    const files = await filesPromise;
    const bidsPair = ordered ? null : await selectBidsPair(files);
    const chosen = bidsPair ?? selectPair(await readDiffusionSeries(files, { signal: controller.signal, anonymizeSidecar: true }), { ordered });
    controller.signal.throwIfAborted();
    const inputs = [];
    for (const entry of chosen) inputs.push(await readInput(entry, controller.signal));
    const [first, second] = inputs;
    // 0.01 mm: two series of one session can differ by float32 rounding of their affines.
    if (first.dims.join() !== second.dims.join() || !sameNiftiGrid(first.buffer, second.buffer, 0.01)) {
      throw new Error(describeGridMismatch(first, second));
    }
    const timing = pairReadout(inputs.map((input) => input.sidecar), first.dims);
    if (timing.unequal && !isPepolar()) {
      throw new Error(`The images have different readout times (${timing.values.join(" and ")} s): PyHySCO assumes equal and opposite displacements. B-spline PE-polar allows them.`);
    }
    const preview = await gzipFile(createNiftiFromData(Float32Array.from(first.mean), first.buffer, { dims: first.dims }), "image1_b0_mean.nii.gz");
    await showVolume({ file: preview }, { signal: controller.signal });
    controller.signal.throwIfAborted();
    pair = inputs;
    pairTiming = timing;
    syn = null;
    $("pairReadout").value = String(timing.value);
    clearOutputs();
    renderPair();
    showMethod();
    $("dropZone").classList.add("has-files");
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
    progress.setProgress(0);
    if (timing.unequal) status(`${first.name} and ${second.name} loaded; their sidecars' readout times are ${timing.values.join(" and ")} s`);
    else if (timing.source === "default") status(`No sidecar gives the total readout time; ${timing.value} s is used unless you change it`);
    else status(`${first.name} and ${second.name} loaded`);
  } finally {
    signal?.removeEventListener("abort", abort);
    loading = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

async function estimate(signal, options) {
  if (isPepolar()) return estimatePepolar(signal, options);
  if (!pair || loading || running) throw new Error("Load an image pair before estimating the field.");
  signal?.throwIfAborted();
  const readout = chosenReadout($("pairReadout").value, pairTiming);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  running = controller;
  setBusy(true);
  clearOutputs();
  const [first, second] = pair;
  const phaseEncodingDirection = first.sidecar.PhaseEncodingDirection;
  const totalReadoutTime = readout.value;
  const totalReadoutTimeSource = readout.source;
  log.log(`PyHySCO: total readout time ${totalReadoutTime} s (${totalReadoutTimeSource})`);
  progress.begin("Estimating the field…");
  progress.setCancellable(true);
  status(`Estimating the field with PyHySCO, reference ${first.name}`);
  try {
    const started = performance.now();
    const out = await estimateField({
      image1: first.mean,
      image2: second.mean,
      dims: first.dims,
      voxel: voxelSizes(first.affine),
      options: { phaseEncodingDirection, totalReadoutTime },
      signal: controller.signal,
    });
    const seconds = (performance.now() - started) / 1000;
    log.log(`PyHySCO: ${out.iterations} Gauss-Newton iterations in ${seconds.toFixed(1)} s`);
    const execution = fieldExecution(out);
    log.log(`PyHySCO backend: ${execution.backend}${execution.adapter ? ` (${execution.adapter})` : ""}`);
    if (execution.gpuError) log.log(`WebGPU failed. CPU fallback: ${execution.gpuError}`, "warning");
    const names = outputNames(first.name, second.name);
    const volume = (data, name) => gzipFile(createNiftiFromData(Float32Array.from(data), first.buffer, { dims: first.dims, range: "auto", clampCalMax: false }), name);
    const field = await volume(out.field, names.field);
    controller.signal.throwIfAborted();
    const corrected1 = await volume(out.corrected1, names.corrected1);
    controller.signal.throwIfAborted();
    const corrected2 = await volume(out.corrected2, names.corrected2);
    controller.signal.throwIfAborted();
    const meta = fieldSidecar({ image1: first.name, image2: second.name, phaseEncodingDirection, totalReadoutTime, totalReadoutTimeSource, iterations: out.iterations, execution });
    const sidecar = new File([`${JSON.stringify(meta, null, 2)}\n`], names.sidecar, { type: "application/json" });
    const rows = {
      field: { description: "Field map (Hz)", file: field },
      sidecar: { description: "Field map sidecar", file: sidecar, viewable: false },
      corrected1: { description: "Corrected image 1 (QC)", file: corrected1 },
      corrected2: { description: "Corrected image 2 (QC)", file: corrected2 },
    };
    await showVolume({ file: field }, { signal: controller.signal });
    controller.signal.throwIfAborted();
    outputs = rows;
    results.render(rows);
    $("outputSection").open = true;
    progress.end("Field estimated");
    status(`Field estimated in ${out.iterations} iterations`);
    return {
      artifacts: Object.entries(rows).map(([role, row]) => ({ role, file: row.file })),
      provenance: fieldProvenance({ iterations: out.iterations, reference: first.name, phaseEncodingDirection, totalReadoutTime, totalReadoutTimeSource, execution }),
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    running = null;
    setBusy(false);
  }
}


// ---- B-spline PE-polar (clean-room, Apache-2.0) ----------------------------------------------

/** Runs @neurodesk/pepolar in a dedicated worker; cancelling terminates it and its thread pool. */
function runPepolarWorker(message, signal, onLog) {
  const base = new URL(import.meta.env.BASE_URL, location.href).href;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL(pepolarWorker, location.href).href, { type: "module" });
    const finish = () => {
      worker.terminate();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      finish();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.log !== undefined) return onLog(data.log);
      finish();
      if (data.error !== undefined) reject(new Error(data.error));
      else resolve(data);
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || "The B-spline PE-polar worker failed."));
    };
    worker.postMessage({
      threadsUrl: `${base}pepolar-wasm/threads/pepolar_wasm.js`,
      singleUrl: `${base}pepolar-wasm/single/pepolar_wasm.js`,
      threads: threadCount(),
      ...message,
    }, [message.image.buffer]);
  });
}

async function estimatePepolar(signal, { totalReadoutTime } = {}) {
  if (!pair || loading || running) throw new Error("Load an image pair before estimating the field.");
  signal?.throwIfAborted();
  // Unequal sidecar readout times are each image's own unless automation passed one; otherwise the
  // box's value is both images'.
  const readouts = pairTiming.unequal && totalReadoutTime === undefined
    ? pairTiming.values.map((readout) => ({ readout, source: "sidecar" }))
    : (({ value, source }) => [{ readout: value, source }, { readout: value, source }])(
      chosenReadout(totalReadoutTime ?? $("pairReadout").value, pairTiming.unequal ? { value: NaN, source: "entered" } : pairTiming),
    );
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  running = controller;
  setBusy(true);
  clearOutputs();
  const [first, second] = pair;
  const phaseEncodingDirection = first.sidecar.PhaseEncodingDirection;
  log.log(`B-spline PE-polar: total readout time ${readouts.map((r) => `${r.readout} s (${r.source})`).join(" and ")}`);
  const requestedThreads = threadCount();
  progress.begin("Estimating the field…");
  progress.setCancellable(true);
  status(`Estimating the field with B-spline PE-polar (${requestedThreads} ${requestedThreads === 1 ? "thread" : "threads"}), reference ${first.name}`);
  try {
    const input = pepolarInput(pair, readouts);
    log.log(`B-spline PE-polar: mean pair (averaged from ${input.averaged[0]} and ${input.averaged[1]} b = 0 volumes)`);
    const image = new Uint8Array(createNiftiFromData(input.data, first.buffer, { dims: input.dims }));
    const started = performance.now();
    let totalLevels = 0;
    const { result: out, threads } = await runPepolarWorker({ image, acqparams: input.acqparams }, controller.signal, (line) => {
      const step = parsePepolarProgress(line);
      if (step) {
        totalLevels = step.total;
        progress.setProgress(step.fraction);
        $("statusText").textContent = step.message;
        $("statusText").classList.remove("error");
      }
      log.log(`pepolar: ${line}`);
    });
    const seconds = (performance.now() - started) / 1000;
    log.log(`B-spline PE-polar: ${totalLevels} resolution levels in ${seconds.toFixed(1)} s on ${threads} ${threads === 1 ? "thread" : "threads"}`);
    const dims = first.dims.slice(0, 3);
    const voxels = dims[0] * dims[1] * dims[2];
    const fieldData = readNiftiFrames(await decodeNiftiBuffer(out.field.buffer)).data;
    const corrected = readNiftiFrames(await decodeNiftiBuffer(out.corrected.buffer)).data;
    controller.signal.throwIfAborted();
    const names = pepolarOutputNames(first.name, second.name);
    const volume = (data, name) => gzipFile(createNiftiFromData(data, first.buffer, { dims, range: "auto", clampCalMax: false }), name);
    const field = await volume(fieldData, names.field);
    const corrected1 = await volume(corrected.subarray(0, voxels), names.corrected1);
    const corrected2 = await volume(corrected.subarray(voxels, 2 * voxels), names.corrected2);
    const fieldcoef = await gzipFile(out.fieldcoef, names.fieldcoef);
    controller.signal.throwIfAborted();
    const averaged = input.averaged;
    const meta = pepolarSidecar({ image1: first.name, image2: second.name, phaseEncodingDirection, readouts, averaged });
    const text = (body, name, type) => new File([body], name, { type });
    const rows = {
      field: { description: "Field map (Hz)", file: field },
      sidecar: { description: "Field map sidecar", file: text(`${JSON.stringify(meta, null, 2)}\n`, names.sidecar, "application/json"), viewable: false },
      corrected1: { description: "Corrected image 1 (QC)", file: corrected1 },
      corrected2: { description: "Corrected image 2 (QC)", file: corrected2 },
      fieldcoef: { description: "B-spline field coefficients", file: fieldcoef, viewable: false },
      movpar: { description: "Head movement parameters", file: text(out.movpar, names.movpar, "text/plain"), viewable: false },
      acqparams: { description: "Acquisition parameters", file: text(input.acqparams, names.acqparams, "text/plain"), viewable: false },
    };
    await showVolume({ file: field }, { signal: controller.signal });
    controller.signal.throwIfAborted();
    outputs = rows;
    results.render(rows);
    $("outputSection").open = true;
    progress.end("Field estimated");
    status(`Field estimated with B-spline PE-polar in ${seconds.toFixed(1)} s`);
    return {
      artifacts: Object.entries(rows).map(([role, row]) => ({ role, file: row.file })),
      provenance: pepolarProvenance({ reference: first.name, averaged, threads, phaseEncodingDirection, readouts }),
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    running = null;
    setBusy(false);
  }
}


// ---- SyN-SDC ---------------------------------------------------------------------------------

// Kind `mask`: the shell's page drop never fills these, so a dropped DWI and its T1w stay
// together at #imageInput. They are disabled while PyHySCO is selected (setBusy, showMethod).
const maskFields = {
  dwi: createFileField({ id: "dwiMaskInput", label: "DWI brain mask (optional)", kind: "mask", text: "Drop a mask on the DWI grid" }),
  t1w: createFileField({ id: "t1wMaskInput", label: "T1w brain mask (optional)", kind: "mask", text: "Drop a mask on the T1w grid" }),
};
$("dwiMaskField").append(maskFields.dwi);
$("t1wMaskField").append(maskFields.t1w);

function setMask(kind, file) {
  masks[kind] = file;
  maskFields[kind].setText(file ? file.name : kind === "dwi" ? "Drop a mask on the DWI grid" : "Drop a mask on the T1w grid");
  maskFields[kind].setHasFiles(Boolean(file));
  $(`${kind}MaskInput`).dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: file ? [file] : [] } }));
  $("clearMasks").hidden = !masks.dwi && !masks.t1w;
}

for (const kind of ["dwi", "t1w"]) {
  maskFields[kind].onFiles(async (files) => {
    if (loading || running) return;
    const controller = new AbortController();
    loading = controller;
    setBusy(true);
    progress.begin("Reading brain mask…");
    progress.setCancellable(true);
    try {
      const images = await readImageFiles(await files, { signal: controller.signal });
      controller.signal.throwIfAborted();
      if (images.length !== 1) throw new Error("Choose one NIfTI mask or one DICOM mask series.");
      setMask(kind, images[0]);
      status(`${images[0].name} will be the ${kind === "dwi" ? "DWI" : "T1w"} brain mask`);
    } catch (error) {
      setMask(kind, masks[kind]);
      report(error);
    } finally {
      loading = null;
      setBusy(false);
      progress.stopTimer();
      progress.setCancellable(false);
    }
  });
}
$("clearMasks").onclick = () => {
  setMask("dwi", null);
  setMask("t1w", null);
  status("Using MindGrab brain masks");
};

/** Shows the fields of the chosen method; the inputs of the other method are dropped. */
function showMethod() {
  const synMethod = isSyn();
  $("pyhyscoFields").hidden = synMethod;
  $("synFields").hidden = !synMethod;
  $("pairHint").textContent = isPepolar()
    ? "Both images in one space; their b = 0 means are jointly aligned and unwarped."
    : "Both images in one space; their b = 0 volumes are averaged.";
  $("dropText").textContent = synMethod ? "Drop a DWI series and a T1w, NIfTI, DICOM or BIDS" : "Drop an AP/PA pair with sidecars, NIfTI or DICOM";
  $("imageInput").setAttribute("aria-label", synMethod
    ? "Choose a DWI series with its bval, bvec and JSON sidecar, and a T1-weighted image"
    : "Choose two images with opposite phase-encoding directions, with their JSON sidecars and an optional bval");
  $("runButton").textContent = synMethod ? "Correct distortion" : "Estimate field";
  // Synb0-DisCo has neither SyN-SDC's prior and registration choice nor a DWI mask.
  for (const id of ["priorField", "registrationField", "dwiMaskRow"]) $(id).hidden = isSynb0();
  if (isSynb0() && masks.dwi) setMask("dwi", null);
  $("directionField").hidden = !syn?.missing.direction;
  $("readoutField").hidden = !syn;
  $("pairReadoutField").hidden = !pair || Boolean(isPepolar() && pairTiming?.unequal);
  maskFields.dwi.disabled = Boolean(loading || running) || !synMethod || isSynb0();
  maskFields.t1w.disabled = Boolean(loading || running) || !synMethod;
  $("prior").disabled = Boolean(loading || running) || $("registration").value === "greedy";
}

function clearInputs() {
  pair = null;
  pairTiming = null;
  syn = null;
  $("direction").value = "";
  $("readout").value = "";
  $("pairReadout").value = "";
  clearOutputs();
  $("fileInfo").hidden = true;
  $("pairInfo").hidden = true;
  $("dropZone").classList.remove("has-files");
  showMethod();
  setBusy(false);
}

$("method").addEventListener("change", () => {
  // SyN-SDC and Synb0-DisCo share their inputs: keep them when switching between the two.
  if (syn && isSyn()) {
    clearOutputs();
    showMethod();
    status(`${syn.dwi.name} and ${syn.t1w.name} loaded`);
    return;
  }
  if (pair || syn) {
    exampleControl.reset();
    clearInputs();
    void showVolume(null).catch((error) => status(error.message, true));
  } else showMethod();
  status(isSyn() ? "Drop a DWI series and a T1w" : "Drop files");
});
// With EffectiveEchoSpacing but no PhaseEncodingDirection, the readout time follows the chosen
// direction's axis; a value the user typed is kept.
$("direction").addEventListener("change", () => {
  if (!syn?.missing.direction || Number($("readout").value) !== syn.readout.value) return;
  syn.readout = seriesReadout({ ...syn.sidecar, PhaseEncodingDirection: $("direction").value }, syn.dims);
  $("readout").value = String(syn.readout.value);
});
$("registration").addEventListener("change", () => {
  $("prior").disabled = Boolean(loading || running) || $("registration").value === "greedy";
});

async function loadSynFiles(filesPromise, signal) {
  if (loading || running) throw new Error("Wait for the current operation to finish, or cancel it.");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  setBusy(true);
  progress.begin("Reading images…");
  status("Reading images…");
  try {
    const files = await filesPromise;
    const chosen = (await selectBidsSyn(files)) ?? selectSynSeries(await readDiffusionSeries(files, { signal: controller.signal, anonymizeSidecar: true }));
    controller.signal.throwIfAborted();
    const buffer = await decodeNiftiBuffer(await chosen.image.arrayBuffer());
    const bval = await chosen.bval.text();
    const { data, dims, frames } = readNiftiFrames(buffer);
    const used = b0Frames(bval, frames);
    const preview = await gzipFile(createNiftiFromData(Float32Array.from(meanFrames(data, dims[0] * dims[1] * dims[2], used)), buffer, { dims }), "b0_mean.nii.gz");
    await showVolume({ file: preview }, { signal: controller.signal });
    controller.signal.throwIfAborted();
    pair = null;
    pairTiming = null;
    for (const kind of ["dwi", "t1w"]) if (masks[kind]) setMask(kind, null);
    syn = { files, dims, dwi: chosen.image, bval, bvec: await chosen.bvec.text(), sidecar: chosen.sidecar ?? null, t1w: chosen.t1w, missing: missingAcquisition(chosen.sidecar) };
    syn.readout = seriesReadout(syn.sidecar, dims);
    $("direction").value = "";
    $("readout").value = String(syn.readout.value);
    clearOutputs();
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `DWI: ${chosen.image.name} · ${dims.join("×")}×${frames} · b = 0 mean of ${used.length}`;
    $("pairInfo").hidden = false;
    $("pairInfo").textContent = `T1w: ${chosen.t1w.name}`;
    $("dropZone").classList.add("has-files");
    showMethod();
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
    progress.setProgress(0);
    const defaulted = syn.readout.source === "default" ? `; the total readout time is ${syn.readout.value} s unless you change it` : "";
    if (syn.missing.direction) status(`No sidecar gives the phase-encoding direction; enter it${defaulted}`);
    else if (defaulted) status(`No sidecar gives the total readout time; ${syn.readout.value} s is used unless you change it`);
    else status(`${chosen.image.name} and ${chosen.t1w.name} loaded`);
  } finally {
    signal?.removeEventListener("abort", abort);
    loading = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

/** The pinned prior files of models/sdc.manifest.json, checked against their SHA-256. */
async function fetchPrior(signal) {
  const prior = {};
  for (const name of Object.values(PRIOR_FILES)) {
    const asset = priorManifest.assets.find((entry) => entry.filename === name);
    const integrity = { bytes: asset.bytes, sha256: asset.sha256 };
    prior[name] = new Uint8Array(await fetchModel({ url: priorManifest.base_url + name, integrity }, { signal }));
  }
  return prior;
}

/** Runs packages/sdc's pipeline in a new worker; cancelling terminates it and its workers. */
function runSynWorker(inputs, signal, onProgress) {
  const absolute = (url) => new URL(url, location.href).href;
  const base = new URL(import.meta.env.BASE_URL, location.href).href;
  const urls = {
    registrationWorker: absolute(registrationWorker),
    denoiseWorker: absolute(denoiseWorker),
    n4Worker: absolute(n4Worker),
    greedyWorker: absolute(greedyWorker),
    // The module loads n4-bias.wasm beside itself, so the composite site can share one copy.
    n4Kernel: { module: `${base}n4/n4-bias.mjs` },
    fieldFit: absolute(fieldFitUrl),
    mindgrab: `${base}mindgrab/`,
  };
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./syn-worker.js", import.meta.url), { type: "module" });
    const finish = () => {
      worker.terminate();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      finish();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.progress) return onProgress(data.progress);
      finish();
      if (data.error !== undefined) reject(new Error(data.error));
      else resolve(data.result);
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || "The SyN-SDC worker failed."));
    };
    worker.postMessage({ urls, inputs });
  });
}

async function correctSyn(signal) {
  if (!syn || loading || running) throw new Error("Load a DWI series and a T1w before correcting.");
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  running = controller;
  setBusy(true);
  clearOutputs();
  progress.begin("Correcting the distortion…");
  progress.setCancellable(true);
  const options = { phaseEncodingDirection: syn.missing.direction ? $("direction").value : undefined };
  try {
    const readout = chosenReadout($("readout").value, syn.readout);
    // An unchanged sidecar value is left to the pipeline, which then records its sidecar source,
    // unless an invalid TotalReadoutTime in the sidecar would make acquisition() reject it.
    if (readout.source !== "sidecar" || (syn.sidecar?.TotalReadoutTime !== undefined && syn.sidecar.TotalReadoutTime !== readout.value)) {
      options.totalReadoutTime = readout.value;
    }
    log.log(`SyN-SDC: total readout time ${readout.value} s (${readout.source})`);
    // Refuse a run without the direction or the readout time before any download.
    acquisition(syn.sidecar, syn.dims, options);
    const started = performance.now();
    let stage = null;
    let stageStarted = started;
    const onProgress = (event) => {
      if (event.stage !== stage) {
        if (stage) log.log(`${stageProgress({ stage }).message}: ${((performance.now() - stageStarted) / 1000).toFixed(1)} s`);
        stage = event.stage;
        stageStarted = performance.now();
      }
      const { message, fraction } = stageProgress(event);
      progress.setProgress(fraction, `${message}…`);
    };
    const registration = $("registration").value;
    const usePrior = registration !== "greedy" && $("prior").value === "atlas";
    status(`Correcting ${syn.dwi.name} with SyN-SDC`);
    if (usePrior) progress.setProgress(0, "Downloading the distortion prior…");
    const prior = usePrior ? await fetchPrior(controller.signal) : null;
    const read = async (file) => (file ? new Uint8Array(await file.arrayBuffer()) : null);
    const result = await runSynWorker({
      dwi: await read(syn.dwi),
      bval: syn.bval,
      bvec: syn.bvec,
      sidecar: syn.sidecar,
      fileName: syn.dwi.name,
      t1w: await read(syn.t1w),
      epiMask: await read(masks.dwi),
      t1wMask: await read(masks.t1w),
      prior,
      registration,
      ...options,
    }, controller.signal, onProgress);
    log.log(`Registration: ${result.provenance.RegistrationBackend === "greedy" ? "greedy" : "ANTs"}`);
    log.log(`SyN-SDC finished in ${((performance.now() - started) / 60000).toFixed(1)} min`);
    if (result.qc.mindgrab.length) log.log(`MindGrab brain masks on ${result.qc.mindgrab.join(", ")}`);
    log.log(`Phase encoding ${result.provenance.PhaseEncodingDirection} (${result.provenance.PhaseEncodingDirectionSource}), total readout time ${result.provenance.TotalReadoutTime} s (${result.provenance.TotalReadoutTimeSource})`);
    log.log(fieldSummaryText(result.qc.field, result.provenance.PhaseEncodingDirection));
    const { names, files } = result;
    const file = (name) => new File([files[name]], name, { type: name.endsWith(".gz") ? "application/gzip" : name.endsWith(".json") ? "application/json" : "text/plain" });
    const qcName = (kind) => names.field.replace(/_desc-preproc_fieldmap\.nii\.gz$/, `_desc-${kind}QC_b0.nii.gz`);
    const rows = {
      corrected: { description: "Corrected DWI series", file: file(names.image) },
      bval: { description: "bval", file: file(names.bval), viewable: false },
      bvec: { description: "bvec", file: file(names.bvec), viewable: false },
      sidecar: { description: "DWI sidecar", file: file(names.sidecar), viewable: false },
      field: { description: "Field map (Hz)", file: file(names.field), overlay: [1, Math.max(2, Math.ceil(result.qc.field.p95))] },
      fieldSidecar: { description: "Field map sidecar", file: file(names.fieldSidecar), viewable: false },
      before: { description: "Mean b0, before (QC)", file: new File([result.qc.before], qcName("before"), { type: "application/gzip" }) },
      after: { description: "Mean b0, after (QC)", file: new File([result.qc.after], qcName("after"), { type: "application/gzip" }) },
      mask: { description: "DWI brain mask", file: file(names.mask) },
      coefficients: { description: "Field B-spline coefficients", file: file(names.coefficients), viewable: false },
      coefficientsSidecar: { description: "Coefficients sidecar", file: file(names.coefficientsSidecar), viewable: false },
      displacement: { description: "Displacement field (ITK)", file: file(names.displacement), viewable: false },
    };
    await showVolume({ file: rows.after.file, overlay: { file: rows.field.file, range: rows.field.overlay } }, { signal: controller.signal });
    controller.signal.throwIfAborted();
    outputs = rows;
    results.render(rows);
    $("outputSection").open = true;
    progress.end("Distortion corrected");
    status(`Distortion corrected in ${((performance.now() - started) / 60000).toFixed(1)} min`);
    return {
      artifacts: Object.entries(rows).map(([role, row]) => ({ role, file: row.file })),
      provenance: { method: "syn-sdc", ...result.provenance, qc: result.qc.field },
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    running = null;
    setBusy(false);
  }
}


// ---- Synb0-DisCo -----------------------------------------------------------------------------

/** The files of models/sdc-synb0.manifest.json, checked against their SHA-256. */
async function fetchSynb0Assets(signal, onProgress) {
  if (!synb0Manifest.base_url) {
    throw new Error("The Synb0-DisCo model files are not hosted yet (models/sdc-synb0.manifest.json); this method cannot run until they are.");
  }
  const assets = {};
  const total = synb0Manifest.assets.reduce((sum, asset) => sum + asset.bytes, 0);
  let done = 0;
  for (const asset of synb0Manifest.assets) {
    const integrity = { bytes: asset.bytes, sha256: asset.sha256 };
    assets[asset.filename] = new Uint8Array(await fetchModel({ url: synb0Manifest.base_url + asset.filename, integrity }, {
      signal,
      onProgress: ({ received }) => onProgress({ stage: "download", done: done + received, total }),
    }));
    done += asset.bytes;
  }
  return assets;
}

/** Runs packages/sdc's Synb0-DisCo pipeline in a new worker; cancelling terminates it and its workers. */
function runSynb0Worker(inputs, signal, onProgress) {
  const absolute = (url) => new URL(url, location.href).href;
  const base = new URL(import.meta.env.BASE_URL, location.href).href;
  const urls = {
    n4Worker: absolute(n4Worker),
    n4Kernel: { module: `${base}n4/n4-bias.mjs` },
    greedyWorker: absolute(greedyWorker),
    pepolarWorker: absolute(pepolarWorker),
    pepolarKernel: { threadsUrl: `${base}pepolar-wasm/threads/pepolar_wasm.js`, singleUrl: `${base}pepolar-wasm/single/pepolar_wasm.js`, threads: threadCount() },
    ort: { wasm: absolute(ortWasmUrl) },
    mindgrab: `${base}mindgrab/`,
  };
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./synb0-worker.js", import.meta.url), { type: "module" });
    const finish = () => {
      worker.terminate();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      finish();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.progress) return onProgress(data.progress);
      finish();
      if (data.error !== undefined) reject(new Error(data.error));
      else resolve(data.result);
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || "The Synb0-DisCo worker failed."));
    };
    // The model files move to the worker rather than being copied.
    worker.postMessage({ urls, inputs }, Object.values(inputs.assets).map((bytes) => bytes.buffer));
  });
}

async function correctSynb0(signal) {
  if (!syn || loading || running) throw new Error("Load a DWI series and a T1w before correcting.");
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  running = controller;
  setBusy(true);
  clearOutputs();
  progress.begin("Correcting the distortion…");
  progress.setCancellable(true);
  const options = { phaseEncodingDirection: syn.missing.direction ? $("direction").value : undefined };
  try {
    const readout = chosenReadout($("readout").value, syn.readout);
    if (readout.source !== "sidecar" || (syn.sidecar?.TotalReadoutTime !== undefined && syn.sidecar.TotalReadoutTime !== readout.value)) {
      options.totalReadoutTime = readout.value;
    }
    log.log(`Synb0-DisCo: total readout time ${readout.value} s (${readout.source})`);
    // Refuse a run without the direction or the readout time before any download.
    acquisition(syn.sidecar, syn.dims, options);
    const started = performance.now();
    let stage = null;
    let stageStarted = started;
    const onProgress = (event) => {
      if (event.stage === "log") return log.log(event.line);
      if (event.line !== undefined) {
        const step = parsePepolarProgress(event.line);
        log.log(`pepolar: ${event.line}`);
        if (!step) return;
        event = { stage: "field", done: step.level, total: step.total };
      }
      if (event.stage !== stage) {
        if (stage) log.log(`${synb0Progress({ stage }).message}: ${((performance.now() - stageStarted) / 1000).toFixed(1)} s`);
        stage = event.stage;
        stageStarted = performance.now();
      }
      const { message, fraction } = synb0Progress(event);
      progress.setProgress(fraction, `${message}…`);
    };
    status(`Correcting ${syn.dwi.name} with Synb0-DisCo`);
    const assets = await fetchSynb0Assets(controller.signal, onProgress);
    const read = async (file) => (file ? new Uint8Array(await file.arrayBuffer()) : null);
    const result = await runSynb0Worker({
      dwi: await read(syn.dwi),
      bval: syn.bval,
      bvec: syn.bvec,
      sidecar: syn.sidecar,
      fileName: syn.dwi.name,
      t1w: await read(syn.t1w),
      t1wMask: await read(masks.t1w),
      assets,
      ...options,
    }, controller.signal, onProgress);
    log.log(`Synb0-DisCo finished in ${((performance.now() - started) / 60000).toFixed(1)} min`);
    if (result.qc.mindgrab.length) log.log(`MindGrab brain mask on ${result.qc.mindgrab.join(", ")}`);
    log.log(`Phase encoding ${result.provenance.PhaseEncodingDirection} (${result.provenance.PhaseEncodingDirectionSource}), total readout time ${result.provenance.TotalReadoutTime} s (${result.provenance.TotalReadoutTimeSource})`);
    log.log(`Registration check: the T1w brain overlaps the template's brain by a Dice of ${result.qc.registrationDice.toFixed(3)}`);
    if (result.qc.warning) log.log(result.qc.warning, "warning");
    const { names, files } = result;
    const file = (name) => new File([files[name]], name, { type: name.endsWith(".gz") ? "application/gzip" : name.endsWith(".json") ? "application/json" : "text/plain" });
    const qcName = (kind) => names.field.replace(/_desc-preproc_fieldmap\.nii\.gz$/, `_desc-${kind}QC_b0.nii.gz`);
    const rows = {
      corrected: { description: "Corrected DWI series", file: file(names.image) },
      bval: { description: "bval", file: file(names.bval), viewable: false },
      bvec: { description: "bvec", file: file(names.bvec), viewable: false },
      sidecar: { description: "DWI sidecar", file: file(names.sidecar), viewable: false },
      field: { description: "Field map (Hz)", file: file(names.field), overlay: [1, 20] },
      fieldSidecar: { description: "Field map sidecar", file: file(names.fieldSidecar), viewable: false },
      synthetic: { description: "Synthetic undistorted b0", file: file(names.synthetic) },
      before: { description: "Mean b0, before (QC)", file: new File([result.qc.before], qcName("before"), { type: "application/gzip" }) },
      after: { description: "Mean b0, after (QC)", file: new File([result.qc.after], qcName("after"), { type: "application/gzip" }) },
    };
    await showVolume({ file: rows.after.file, overlay: { file: rows.field.file, range: rows.field.overlay } }, { signal: controller.signal });
    controller.signal.throwIfAborted();
    outputs = rows;
    results.render(rows);
    $("outputSection").open = true;
    progress.end("Distortion corrected");
    status(result.qc.warning ? "Distortion corrected; check the registration warning in the log" : `Distortion corrected in ${((performance.now() - started) / 60000).toFixed(1)} min`, Boolean(result.qc.warning));
    return {
      artifacts: Object.entries(rows).map(([role, row]) => ({ role, file: row.file })),
      provenance: { method: "synb0-disco", ...result.provenance, qc: { registrationDice: result.qc.registrationDice } },
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    running = null;
    setBusy(false);
  }
}

function report(error) {
  status(error.name === "AbortError" ? "Cancelled" : error.message, error.name !== "AbortError");
}

function importFiles(files) {
  exampleControl.cancel();
  return (isSyn() ? loadSynFiles(files) : loadFiles(files)).catch(report);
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
$("reference").addEventListener("change", () => {
  if (!pair) return;
  if ($("reference").value === "1") {
    pair = [pair[1], pair[0]];
    pairTiming = pairReadout(pair.map((input) => input.sidecar), pair[0].dims);
  }
  clearOutputs();
  renderPair();
});
bindFileDrop($("dropZone"), importFiles);
const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const method = example.method === "pyhysco" && isPepolar() ? "pepolar" : example.method;
    if ($("method").value !== method) {
      $("method").value = method;
      clearInputs();
    }
    await (isSyn() ? loadSynFiles : loadFiles)(Promise.resolve(files), signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);
showMethod();

$("runButton").addEventListener("click", () => {
  void (isSynb0() ? correctSynb0() : isSyn() ? correctSyn() : estimate()).catch(report);
});

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    pyhysco: async ({ inputs, inputDetails, parameters, signal }) => {
      exampleControl.reset();
      if ($("method").value !== "pyhysco") {
        $("method").value = "pyhysco";
        clearInputs();
      }
      const files = [1, 2].flatMap(index => imageFiles(inputs, inputDetails, {
        image: `image${index}`, sidecar: `sidecar${index}`, bval: `bval${index}`, bvec: null,
        name: `image${index}_${inputs[`image${index}`][0].name}`,
      }));
      await loadFiles(Promise.resolve(files), signal, { ordered: true });
      if (parameters?.totalReadoutTime !== undefined) $("pairReadout").value = String(parameters.totalReadoutTime);
      return estimate(signal);
    },
    pepolar: async ({ inputs, inputDetails, parameters, signal }) => {
      exampleControl.reset();
      if (!isPepolar()) {
        $("method").value = "pepolar";
        clearInputs();
      }
      const files = [1, 2].flatMap(index => imageFiles(inputs, inputDetails, {
        image: `image${index}`, sidecar: `sidecar${index}`, bval: `bval${index}`, bvec: null,
        name: `image${index}_${inputs[`image${index}`][0].name}`,
      }));
      await loadFiles(Promise.resolve(files), signal, { ordered: true });
      if (parameters?.totalReadoutTime !== undefined) $("pairReadout").value = String(parameters.totalReadoutTime);
      return estimate(signal, { totalReadoutTime: parameters?.totalReadoutTime });
    },
  },
});
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  running?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs });
