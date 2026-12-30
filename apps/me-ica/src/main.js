import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVueGPU, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createPreviewQueue,
  createResultList,
  createViewerToolbar,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { zipStore } from "./zip.js";
import { APP } from "./config.js";
import { applyLoadedEchoes, applyMask, createSessionState, formatFileSummary, groupEchoes, parseEchoTimes } from "./inputs.js";
import { createRunner } from "./runner.js";
import examples from "../examples.json";

// tedana's PCA classifies voxels with good signal in 3+ echoes; with 2 it has none and fails.
const MIN_ECHOES = 3;
// Trees with an external_regressor_config; they need the regressors TSV (tedana --external)
// or motion correction (--moco), which generates fMRIPrep motion confounds automatically.
const REGRESSOR_TREES = new Set([...document.querySelectorAll('#tree optgroup option')].map((o) => o.value));
let regressors = null;
let maskFile = null;

const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "ME-ICA",
  subtitle: "Multi-echo fMRI denoising (tedana) in the browser",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// Viewer: one NiiVue canvas; the Components tab swaps in the metrics table.
const viewer = new NiiVueGPU({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] });
const layouts = { multiplanar: SLICE_TYPE.MULTIPLANAR, axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL, render: SLICE_TYPE.RENDER };
const toolbar = createViewerToolbar({
  contrast: viewer,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    ["multiplanar", "3-Plane"],
    ["axial", "Axial"],
    ["coronal", "Coronal"],
    ["sagittal", "Sagittal"],
    ["render", "3D"],
  ]
    .map(([id, label], index) => ({ id, label, active: index === 0, onClick: () => showLayout(id) }))
    .concat({ id: "components", label: "Components", hidden: true, onClick: () => showComponents() }),
});
$("viewer").prepend(toolbar);
const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);
const viewerReady = viewer.attachTo("gl1").then(() => {
  viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
  viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
  viewer.showRender = SHOW_RENDER.ALWAYS;
  viewer.isLegendVisible = false;
  viewer.createExtensionContext().on("locationChange", ({ detail }) => {
    const value = detail.values[0]?.value;
    $("location").textContent = `${detail.mm.map(Math.round).join("×")} mm  ${value == null ? "" : Number(value).toPrecision(4)}`;
  });
});

const info = createInfoDialog({ id: "infoDialog" });
$("aboutBtn").onclick = () => info.open("About ME-ICA", $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

// Workflow state: echoes in TE order, optional brain mask, then the last run's outputs.
let session = createSessionState();
let echoes = [];
let ignoredFiles = [];
let outputs = null;
let busy = false;
let active = null;
let importController = null;
let dataController = new AbortController();

const results = createResultList({
  element: $("resultList"),
  onView: (stage, result) => {
    if (stage === "metrics") return showComponents();
    const signal = outputs?.signal;
    void show(result.file, result.description, { signal, statMap: stage === "accepted" || stage === "components", ...(stage === "t2star" && { cal: T2STAR_WINDOW }) })
      .catch(error => { if (error.name !== "AbortError") status(error.message, true); });
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});
const runner = createRunner({
  createWorker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
});

function setBusy(value) {
  busy = value;
  $("imageInput").disabled = value;
  $("maskInput").disabled = value;
  $("clearMaskButton").disabled = value;
  exampleControl.setDisabled(value);
  for (const id of ["echoTimes", "tree", "moco", "dummyScans", "tedpca", "seed", "maxit", "maxrestart"]) $(id).disabled = value;
  $("runButton").disabled = value || echoes.length < MIN_ECHOES;
  $("zipButton").disabled = value || !outputs;
}

function renderFileInfo() {
  const summary = formatFileSummary(session);
  $("fileInfo").hidden = !summary;
  $("fileInfo").textContent = summary;
}

function setMask(file, { clearPending = false } = {}) {
  session = applyMask(session, file);
  maskFile = session.mask;
  if (maskFile) {
    $("maskInfo").hidden = false;
    $("maskInfo").textContent = `Mask: ${maskFile.name}`;
    $("maskDrop").classList.add("has-files");
    $("clearMaskButton").hidden = false;
    $("maskInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [maskFile] } }));
  } else {
    $("maskInfo").hidden = true;
    $("maskInfo").textContent = "";
    $("maskDrop").classList.remove("has-files");
    $("clearMaskButton").hidden = true;
    $("maskInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], ...(clearPending && { cancelPending: true }) } }));
  }
  renderFileInfo();
}

// tedana caps T2* fits at 10x the 99.5th percentile, so the map has outliers to hundreds of seconds
// that wash out the default window; tissue T2* sits around 0.02-0.08 s.
const T2STAR_WINDOW = { calMin: 0, calMax: 0.1 };

/** Show an image. Component maps (tedana's "stat-z" maps: regression weights on z-scored data,
 * mostly within ±0.7) go over the S0 map as warm/cool overlays from |0.3|, about the top 10%. */
const display = createPreviewQueue({
  ready: viewerReady,
  render: async (preview) => {
    if (!preview) {
      await viewer.removeAllVolumes();
      $("emptyState").hidden = false;
      $("imageLabel").textContent = "";
      $("componentReport").hidden = true;
      toolbar.contrast?.setAvailable(true);
      return;
    }
    const window = preview.range ? { calMin: preview.range[0], calMax: preview.range[1] } : {};
    const volumes = preview.base
      ? [{ url: preview.base, name: preview.base.name }, { url: preview.file, name: preview.file.name, colormap: "warm", colormapNegative: "winter", calMin: 0.3, calMax: 0.7 }]
      : [{ url: preview.file, name: preview.file.name, ...window }];
    await viewer.loadVolumes(volumes);
    if (preview.frame) await viewer.setFrame4D(viewer.volumes.at(-1).id, preview.frame);
    $("componentReport").hidden = true;
    toolbar.contrast?.setAvailable(true);
    $("emptyState").hidden = true;
    $("imageLabel").textContent = preview.label;
    if (toolbar.viewTabs.querySelector(".active")?.dataset.view === "components") showLayout("multiplanar");
  },
});

function show(file, label, { frame = 0, statMap = false, cal, signal } = {}) {
  const preview = Object.freeze({
    file,
    base: statMap ? outputs?.files.get("S0map.nii.gz") ?? null : null,
    label,
    frame,
    range: cal ? Object.freeze([cal.calMin, cal.calMax]) : null,
  });
  return display(preview, { signal });
}

function showLayout(id) {
  $("componentReport").hidden = true;
  toolbar.contrast?.setAvailable(true);
  viewer.sliceType = layouts[id];
  viewer.drawScene();
  toolbar.setActive(id);
}

function clearOutputs() {
  outputs = null;
  results.render();
  $("summary").textContent = "";
  $("componentReport").replaceChildren();
  $("componentReport").hidden = true;
  toolbar.contrast?.setAvailable(true);
  toolbar.viewTabs.querySelector('[data-view="components"]').hidden = true;
  $("outputSection").open = false;
  $("zipButton").disabled = true;
}

// Inputs: echo images (any order) with optional sidecars that supply TE and ordering.
async function loadFiles(files, signal) {
  if (busy) throw new Error("ME-ICA is busy. Wait or cancel, then retry.");
  signal?.throwIfAborted();
  importController?.abort();
  const controller = new AbortController();
  importController = controller;
  const maskVersionAtStart = session.maskVersion;
  $("runButton").disabled = true;
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const grouped = await groupEchoes(files);
    controller.signal.throwIfAborted();
    if (grouped.echoes.length < MIN_ECHOES) throw new Error("Choose at least three echo NIfTI images (with their JSON sidecars if available).");
    await show(grouped.echoes[0].file, `Echo 1 · ${grouped.echoes[0].file.name}`, { signal: controller.signal });
    controller.signal.throwIfAborted();
    dataController.abort();
    dataController = new AbortController();
    clearOutputs();
    const committed = applyLoadedEchoes(session, grouped, { maskVersionAtStart });
    session = committed.state;
    echoes = session.echoes;
    regressors = session.regressors;
    ignoredFiles = session.ignored;
    if (committed.clearedMask) setMask(null);
    else maskFile = session.mask;
    $("echoTimes").value = grouped.echoTimes;
    renderFileInfo();
    $("dropZone").classList.add("has-files");
    $("runButton").disabled = false;
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [...files] } }));
    if (grouped.echoTimeWarning) {
      log.log(`Warning: ${grouped.echoTimeWarning}`, "warn");
      status(`${echoes.length} echoes loaded; ${grouped.echoTimeWarning}`);
    } else {
      status(grouped.echoTimes ? `${echoes.length} echoes loaded; echo times from sidecars` : `${echoes.length} echoes loaded; enter their echo times`);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    if (importController === controller) {
      importController = null;
      $("runButton").disabled = busy || echoes.length < MIN_ECHOES;
    }
  }
}

function importFiles(files) {
  exampleControl.cancel();
  return loadFiles(files).catch((error) => { if (error.name !== "AbortError") status(error.message, true); });
}
$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(files);
});
bindFileDrop($("dropZone"), (files) => Promise.resolve(files).then(importFiles));

function importMask(files) {
  const nifti = Array.from(files).find((f) => /\.nii(\.gz)?$/i.test(f.name));
  if (!nifti) {
    status("Choose a 3D NIfTI brain mask (.nii or .nii.gz).", true);
    return;
  }
  setMask(nifti);
  status(`Brain mask loaded: ${nifti.name}`);
}
$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) importMask(files);
});
bindFileDrop($("maskDrop"), (files) => Promise.resolve(files).then(importMask));
$("clearMaskButton").addEventListener("click", () => {
  setMask(null, { clearPending: true });
  status("Brain mask cleared");
});

const exampleControl = createExampleSelector({
  examples,
  scope: $("inputSection"),
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadFiles(files, signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

// Progress through the workflow's own log lines.
const STAGES = [
  ["Starting", 0.02],
  ["Loading niimath", 0.05],
  ["Estimating BOLD reference", 0.1],
  ["Extracting brain mask", 0.22],
  ["Resampling echo", 0.34],
  ["Computing EPI mask", 0.4],
  ["Computing PCA of", 0.5],
  ["Computing PCA component", 0.62],
  ["Selected", 0.68],
  ["ICA with", 0.78],
  ["Selecting components", 0.84],
  ["Writing tables", 0.88],
  ["Writing component maps", 0.92],
];
function onPhase(phase) {
  const stage = STAGES.find(([prefix]) => phase.startsWith(prefix));
  progress.setProgress(stage ? stage[1] : progress.value ?? 0, phase);
  log.log(phase);
}

const MEDIA = { ".nii.gz": "application/gzip", ".tsv": "text/tab-separated-values", ".json": "application/json" };
const asFile = ({ name, buffer }) => new File([buffer], name, { type: Object.entries(MEDIA).find(([ext]) => name.endsWith(ext))?.[1] ?? "application/octet-stream" });

async function run(signal) {
  signal?.throwIfAborted();
  if (importController) throw new Error("Wait for the echo import to finish.");
  if (busy || echoes.length < MIN_ECHOES) return null;
  const tes = parseEchoTimes($("echoTimes").value, echoes.length);
  const moco = $("moco").checked;
  const dummyScans = Number($("dummyScans").value);
  const external = REGRESSOR_TREES.has($("tree").value);
  if (external && !regressors && !moco) {
    throw new Error("This tree needs a regressors TSV, such as fMRIPrep's *_desc-confounds_timeseries.tsv (or enable Motion correction & brain mask).");
  }
  const options = {
    tree: $("tree").value,
    tedpca: $("tedpca").value,
    seed: Number($("seed").value),
    maxit: Number($("maxit").value),
    maxrestart: Number($("maxrestart").value),
    ...(dummyScans > 0 && { dummy_scans: dummyScans }),
    command: `me-ica (browser) -e ${tes.join(" ")} --tree ${$("tree").value} --tedpca ${$("tedpca").value} --seed ${$("seed").value}${moco ? " --moco" : ""}${dummyScans > 0 ? ` --dummy-scans ${dummyScans}` : ""}${maskFile ? ` --mask ${maskFile.name}` : ""}${external && regressors ? ` --external ${regressors.name}` : ""}`,
  };
  if (![options.seed, options.maxit, options.maxrestart, dummyScans].every(Number.isInteger) || options.seed < 0 || dummyScans < 0) {
    throw new Error("Dummy scans, seed, iterations and restarts must be non-negative integers.");
  }
  clearOutputs();
  setBusy(true);
  active = new AbortController();
  const controller = active;
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  progress.begin(moco ? "Starting motion correction and ME-ICA…" : "Starting ME-ICA…");
  try {
    if (external && regressors) options.external = await regressors.text();
    controller.signal.throwIfAborted();
    const buffers = await Promise.all(echoes.map((e) => e.file.arrayBuffer()));
    const maskBuffer = maskFile ? await maskFile.arrayBuffer() : null;
    const transfer = maskBuffer ? [...buffers, maskBuffer] : buffers;
    const base = new URL(import.meta.env.BASE_URL, window.location.href).href;
    const payload = {
      base,
      echoes: echoes.map((e, i) => ({ name: e.file.name, buffer: buffers[i] })),
      tes,
      moco,
      ...(maskBuffer && { mask: maskBuffer }),
      options,
    };
    const out = await runner.run(payload, transfer, onPhase, controller.signal);
    controller.signal.throwIfAborted();
    const next = { summary: out.summary, files: new Map(out.files.map((f) => [f.name, asFile(f)])), signal: dataController.signal };
    await show(next.files.get("desc-denoised_bold.nii.gz"), "Denoised series", { signal: controller.signal });
    controller.signal.throwIfAborted();
    outputs = next;
    renderOutputs();
    progress.end(`${out.summary.accepted} of ${out.summary.n_components} components accepted`);
    const dummyNote = out.summary.dummy_scans ? `, ${out.summary.dummy_scans} dummy scans` : "";
    status(`Done: ${out.summary.n_components} components, ${out.summary.accepted} accepted, ${out.summary.rejected} rejected (seed ${out.summary.seed}${dummyNote})`);
    return outputs;
  } catch (error) {
    progress.end(error.name === "AbortError" ? "Cancelled" : "Failed", { success: false });
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    active = null;
    setBusy(false);
  }
}

const RESULTS = [
  ["denoised", "desc-denoised_bold.nii.gz", "Denoised series"],
  ["optcom", "desc-optcom_bold.nii.gz", "Optimally combined series"],
  ["t2star", "T2starmap.nii.gz", "T2* map (s)"],
  ["s0", "S0map.nii.gz", "S0 map"],
  ["accepted", "desc-ICAAccepted_stat-z_components.nii.gz", "Accepted component maps"],
  ["components", "desc-ICA_stat-z_components.nii.gz", "All component maps"],
  ["mask", "desc-adaptiveGoodSignal_mask.nii.gz", "Adaptive mask (good echoes)"],
  ["brainMask", "desc-brain_mask.nii.gz", "Brain mask (MindGrab)"],
  ["mocoConfounds", "desc-mocoConfounds_timeseries.tsv", "Motion confounds (TSV)", { viewable: false }],
  ["metrics", "desc-tedana_metrics.tsv", "Component metrics (table)"],
];

function renderOutputs() {
  const items = {};
  for (const [stage, name, description, extra] of RESULTS) {
    const file = outputs.files.get(name);
    if (file) items[stage] = { description, file, ...extra };
  }
  results.render(items);
  const s = outputs.summary;
  $("summary").textContent = `${s.n_components} components · ${s.accepted} accepted · ${s.rejected} rejected${s.dummy_scans ? ` · ${s.dummy_scans} dummy` : ""}`;
  toolbar.viewTabs.querySelector('[data-view="components"]').hidden = false;
  $("outputSection").open = true;
  $("zipButton").disabled = false;
}

// Components tab: tedana's metrics table; a row shows that component's z-map.
async function showComponents() {
  if (!outputs) return;
  const current = outputs;
  const [header, ...rows] = (await current.files.get("desc-tedana_metrics.tsv").text()).trim().split("\n").map((l) => l.split("\t"));
  if (outputs !== current) return;
  const col = (name) => header.indexOf(name);
  const columns = [["Component", "Component"], ["classification", "Class"], ["kappa", "Kappa"], ["rho", "Rho"], ["variance explained", "Variance %"], ["classification_tags", "Tags"]];
  const table = document.createElement("table");
  table.className = "nd-data-table";
  table.createTHead().insertRow().append(...columns.map(([, label]) => Object.assign(document.createElement("th"), { textContent: label })));
  const body = table.createTBody();
  rows.forEach((row, k) => {
    const tr = body.insertRow();
    tr.setAttribute("role", "button");
    tr.tabIndex = 0;
    tr.title = `Show ${row[0]}'s map`;
    for (const [name] of columns) {
      const value = row[col(name)];
      tr.insertCell().textContent = /^-?\d+\.\d+/.test(value) ? Number(value).toFixed(2) : value === "n/a" ? "" : value;
    }
    const open = () => void show(current.files.get("desc-ICA_stat-z_components.nii.gz"), `${row[0]} map · ${row[col("classification")]}`, { frame: k, statMap: true, signal: current.signal })
      .catch(error => { if (error.name !== "AbortError") status(error.message, true); });
    tr.onclick = open;
    tr.onkeydown = (event) => (event.key === "Enter" || event.key === " ") && (event.preventDefault(), open());
  });
  const scroll = Object.assign(document.createElement("div"), { className: "nd-table-scroll" });
  scroll.append(table);
  const lead = Object.assign(document.createElement("p"), { className: "nd-report-lead", textContent: `${outputs.summary.accepted} accepted, ${outputs.summary.rejected} rejected. Select a component to view its map.` });
  $("componentReport").replaceChildren(lead, scroll);
  $("componentReport").hidden = false;
  toolbar.contrast?.setAvailable(false);
  toolbar.setActive("components");
}

$("runButton").addEventListener("click", () => {
  run().catch((error) => status(error.name === "AbortError" ? "Cancelled" : error.message, error.name !== "AbortError"));
});
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  active?.abort();
  runner.cancel();
};
$("zipButton").addEventListener("click", () => {
  if (!outputs) return;
  Promise.all([...outputs.files.values()].map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
    .then((files) => downloadFile(new File([zipStore(files)], "me-ica_outputs.zip", { type: "application/zip" })))
    .catch((e) => status(e.message, true));
});

registerAppAutomation({
  app: APP.id,
  operations: {
    denoise: async ({ inputs, parameters, signal }) => {
      await loadFiles([...inputs.echoes, ...(inputs.sidecars ?? []), ...(inputs.regressors ?? [])], signal);
      setMask(inputs.mask?.[0] ?? null);
      if (parameters.echoTimes) $("echoTimes").value = parameters.echoTimes;
      $("moco").checked = Boolean(parameters.moco);
      $("dummyScans").value = String(parameters.dummyScans ?? 0);
      for (const id of ["tree", "tedpca", "seed"]) if (parameters[id] != null) $(id).value = String(parameters[id]);
      const done = await run(signal);
      const file = (name) => done.files.get(name);
      const artifacts = [
        { role: "denoised", file: file("desc-denoised_bold.nii.gz") },
        { role: "optcom", file: file("desc-optcom_bold.nii.gz") },
        { role: "t2star", file: file("T2starmap.nii.gz") },
        { role: "metrics", file: file("desc-tedana_metrics.tsv") },
      ];
      if (file("desc-mocoConfounds_timeseries.tsv")) artifacts.push({ role: "confounds", file: file("desc-mocoConfounds_timeseries.tsv") });
      if (file("desc-brain_mask.nii.gz")) artifacts.push({ role: "brainMask", file: file("desc-brain_mask.nii.gz") });
      return {
        artifacts,
        measurements: done.summary,
        provenance: {
          method: "me-ica (tedana e07066c workflow)",
          tree: $("tree").value,
          moco: $("moco").checked,
          dummyScans: done.summary.dummy_scans ?? Number($("dummyScans").value),
          seed: done.summary.seed,
          regressors: REGRESSOR_TREES.has($("tree").value) ? (regressors?.name ?? ($("moco").checked ? "desc-mocoConfounds_timeseries.tsv" : undefined)) : undefined,
        },
      };
    },
  },
});
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  importController?.abort();
  dataController.abort();
  active?.abort();
  runner.cancel();
});
