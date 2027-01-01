import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  bindFileInputDrop,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createElement } from "@neurodesk/webapp-components/core";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import {
  registerAppAutomation,
  registerViewer,
  createNiivueAdapter,
} from "@neurodesk/webapp-components/automation";
import { readImageFiles, readDiffusionSeries, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  BUNDLE_GROUPS,
  bundleGroup,
  bundleLabel,
  computePeakNormVolume,
  parseBvals,
  parseBvecs,
  parseNifti,
  validateTractSegOptions,
  writeNiftiGz,
} from "@neurodesk/tractseg";
import { APP, buildBundleColormap, buildEndingsColormap, subjectPrefixFromFilename } from "./config.js";
import { buildOutputs, formatSummaryStatus } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

// Match shared dcm2niix-client FSL naming conventions (dwi.bval/bvec or bare bvals/bvecs)
const BVAL_FILE = /(^|\.)bvals?$/i;
const BVEC_FILE = /(^|\.)bvecs?$/i;
const BARE_GRAD_FILE = /^b(val|vec)s?$/i;
const NIFTI_FILE = /\.nii(\.gz)?$/i;

function fileStem(name) {
  return name.replace(/\.(nii\.gz|nii|bvals?|bvecs?|json)$/i, "");
}

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { privacy: "#privacyBtn" },
});

let viewer = null;
let viewerReady = null;
let viewQueue = Promise.resolve();
let viewMode = "multiplanar";
let overlayVisible = true;
const OVERLAY_OPACITY = 0.72;

const layouts = {
  multiplanar: () => {
    viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
    viewer.is3DCrosshairVisible = true;
  },
  axial: () => {
    viewer.sliceType = SLICE_TYPE.AXIAL;
  },
  coronal: () => {
    viewer.sliceType = SLICE_TYPE.CORONAL;
  },
  sagittal: () => {
    viewer.sliceType = SLICE_TYPE.SAGITTAL;
  },
  render: () => {
    viewer.sliceType = SLICE_TYPE.RENDER;
  },
};

const overlayToggle = createElement("button", {
  type: "button",
  className: "nd-tool-btn",
  text: "Overlay",
  title: "Toggle tract overlay visibility",
  "aria-pressed": "true",
  hidden: true,
  onClick: () => setOverlayVisible(!overlayVisible),
});

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: "multiplanar", label: "3-Plane", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "render", label: "3D" },
  ].map((view) => ({
    ...view,
    onClick: () => {
      viewMode = view.id;
      toolbar.setActive(view.id);
      if (viewer && viewer.volumes.length) {
        layouts[view.id]();
        viewer.drawScene();
      }
    },
  })),
  actions: [overlayToggle],
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Current examination state
let loadedInput = null;
let maskFile = null;
let convertedSeries = [];
let selectedSeriesIndex = "";
let outputEntries = {};
let lastResult = null;
let lastTsvText = "";
let lastSubjectPrefix = "subject";
let activeOverlayFile = null;
let activeOverlayMax = 72;
let activeOverlayCentroidMm = null;
let job = null;
let activeWorker = null;
let workerRequestSeq = 0;
let resultGeneration = 0;
const pendingWorkerRequests = new Map();

function status(message, error = false) {
  if (error) progress.setError(message);
  else progress.setText(message);
  log.log(message, error ? "error" : "info");
}

function queueView(fn) {
  viewQueue = viewQueue.then(fn, fn);
  return viewQueue;
}

async function ensureViewer() {
  if (!viewerReady) {
    viewerReady = (async () => {
      const nv = new NiiVue({
        dragAndDropEnabled: false,
        backColor: [0.08, 0.08, 0.09, 1],
      });
      await nv.attachToCanvas($("gl1"));
      nv.createExtensionContext().on("locationChange", (event) => {
        $("location").textContent = event?.detail?.string || "";
      });
      nv.addColormap("tractseg_bundles", buildBundleColormap());
      nv.addColormap("tractseg_endings", buildEndingsColormap());
      toolbar.contrast?.attach?.(nv);
      registerViewer("main", createNiivueAdapter(nv));
      viewer = nv;
      return nv;
    })();
  }
  return viewerReady;
}

function setOverlayVisible(visible) {
  overlayVisible = visible;
  overlayToggle.setAttribute("aria-pressed", String(visible));
  if (!viewer || viewer.volumes.length < 2) return;
  viewer.setVolume(1, { opacity: visible ? OVERLAY_OPACITY : 0 });
  viewer.drawScene();
}

function centerCrosshairOnOverlay(nv, centroidMm = null) {
  if (!nv || nv.volumes.length < 2) return;
  if (Array.isArray(centroidMm) && centroidMm.length === 3 && centroidMm.every(Number.isFinite)) {
    nv.setCrosshairPos(centroidMm);
    return;
  }
  const ov = nv.volumes[1];
  const dims = ov?.dims;
  if (!ov?.img || !dims) return;
  const nx = dims[1];
  const ny = dims[2];
  const nz = dims[3];
  const nxy = nx * ny;
  const data = ov.img;
  let sx = 0, sy = 0, sz = 0, count = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] > 0) {
      const z = Math.floor(i / nxy);
      const rem = i - z * nxy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      sx += x;
      sy += y;
      sz += z;
      count++;
    }
  }
  if (!count) return;
  const vox = [sx / count, sy / count, sz / count];
  if (typeof nv.vox2mm === "function") {
    const mm = nv.vox2mm(vox);
    if (mm?.every?.(Number.isFinite)) nv.setCrosshairPos(mm);
  }
}

async function renderScene(
  overlayFile = activeOverlayFile,
  cmapName = null,
  calMax = activeOverlayMax,
  centroidMm = activeOverlayCentroidMm,
) {
  const expectedGen = overlayFile ? resultGeneration : null;
  await queueView(async () => {
    if (expectedGen !== null && expectedGen !== resultGeneration) return;
    try {
      const nv = await ensureViewer();
      const vols = [];
      if (loadedInput?.previewFile) {
        vols.push({
          url: loadedInput.previewFile,
          name: loadedInput.previewFile.name,
        });
      }
      if (overlayFile) {
        vols.push({
          url: overlayFile,
          name: overlayFile.name,
          colormap: cmapName || (lastResult?.task === "endings_segmentation" ? "tractseg_endings" : "tractseg_bundles"),
          calMin: 0,
          calMax: calMax || 72,
          isNearestInterpolation: true,
          opacity: overlayVisible ? OVERLAY_OPACITY : 0,
        });
      }
      if (vols.length) {
        await nv.loadVolumes(vols);
        toolbar.contrast?.setAvailable?.(true);
        if (vols.length >= 2) centerCrosshairOnOverlay(nv, centroidMm);
      } else {
        while (nv.volumes.length) await nv.removeVolume(0);
        toolbar.contrast?.setAvailable?.(false);
      }
      overlayToggle.hidden = vols.length < 2;
      layouts[viewMode]();
      nv.drawScene();
    } catch (err) {
      log.log(`Viewer render failed: ${err?.message || err}`, "error");
    }
  });
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage, entry) => {
    if (stage === "atlas" && entry.file) {
      activeOverlayFile = entry.file;
      activeOverlayMax = lastResult?.names?.length || 72;
      activeOverlayCentroidMm = lastResult?.atlasCentroidMm || null;
      $("tractFilter").value = "all";
      results.setActive("atlas");
      void renderScene(activeOverlayFile, null, activeOverlayMax, activeOverlayCentroidMm);
    } else if (entry?.file) {
      downloadFile(entry.file);
    }
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

function setMaskFile(file, { emit = true, silent = false } = {}) {
  maskFile = file || null;
  if (maskFile) {
    $("maskInfo").hidden = false;
    $("maskInfo").textContent = maskFile.name;
    $("maskDrop").classList.add("has-files");
    $("clearMaskButton").hidden = false;
    if (!silent) log.log(`Brain mask selected: ${maskFile.name}`);
  } else {
    $("maskInfo").hidden = true;
    $("maskInfo").textContent = "";
    $("maskDrop").classList.remove("has-files");
    $("clearMaskButton").hidden = true;
  }
  if (emit) {
    $("maskInput").dispatchEvent(
      new CustomEvent("nd-files", { bubbles: true, detail: { files: maskFile ? [maskFile] : [] } }),
    );
  }
  refreshControls();
}

function clearMask(opts = {}) {
  setMaskFile(null, opts);
}

function rejectPendingWorkerRequests(reason) {
  for (const [, pending] of pendingWorkerRequests) {
    pending.reject(new Error(reason));
  }
  pendingWorkerRequests.clear();
}

function terminateActiveWorker(reason = "Worker terminated") {
  rejectPendingWorkerRequests(reason);
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }
}

function sendWorkerAuxRequest(payload) {
  if (!activeWorker) return Promise.reject(new Error("No active segmentation worker."));
  const requestId = ++workerRequestSeq;
  return new Promise((resolve, reject) => {
    pendingWorkerRequests.set(requestId, { resolve, reject });
    try {
      activeWorker.postMessage({ ...payload, requestId });
    } catch (err) {
      pendingWorkerRequests.delete(requestId);
      reject(err);
    }
  });
}

function refreshControls() {
  const busy = job !== null;
  const isEndings = $("outputType").value === "endings_segmentation";
  exampleControl.setDisabled(job !== null && job.phase === "run");
  $("imageInput").disabled = busy;
  $("maskInput").disabled = busy;
  $("clearMaskButton").disabled = busy;
  $("seriesPicker").disabled = busy;
  $("outputType").disabled = busy;
  $("orientationMode").disabled = busy;
  $("threshold").disabled = busy;
  $("blobSizeThr").disabled = busy || isEndings || !$("postprocess").checked;
  $("backend").disabled = busy;
  $("bundleSpecificPost").disabled = busy || isEndings;
  $("postprocess").disabled = busy || isEndings;
  $("saveProbabilities").disabled = busy;
  $("runButton").disabled = busy || !loadedInput;
}

$("outputType").addEventListener("change", refreshControls);
$("postprocess").addEventListener("change", refreshControls);

function begin(phase, message) {
  const controller = new AbortController();
  job = { phase, controller, worker: null };
  progress.begin(message);
  progress.setCancellable(true);
  log.log(message);
  refreshControls();
  return job;
}

function end(current, message, { success = true, error = false } = {}) {
  if (job !== current) return false;
  if (!success) {
    if (current.worker && current.worker === activeWorker) {
      terminateActiveWorker(message);
    } else {
      current.worker?.terminate();
    }
  }
  job = null;
  progress.end(message, { success });
  if (error) progress.setError(message);
  log.log(message, error ? "error" : "info");
  refreshControls();
  return true;
}

function clearOutputs() {
  resultGeneration++;
  rejectPendingWorkerRequests("Examination outputs cleared");
  outputEntries = {};
  lastResult = null;
  lastTsvText = "";
  activeOverlayFile = null;
  activeOverlayCentroidMm = null;
  try {
    activeWorker?.postMessage({ type: "clearResult" });
  } catch {
    // worker not ready
  }
  results.render({});
  results.setActive(null);
  $("groupFilterField").hidden = true;
  $("tractFilterField").hidden = true;
  $("downloadZipButton").hidden = true;
  $("statsTable").hidden = true;
  $("statsTable").querySelector("tbody").replaceChildren();
  $("outputSection").open = false;
}

function populateGroupAndTractControls(result) {
  const groupSelect = $("groupFilter");
  groupSelect.replaceChildren(
    ...BUNDLE_GROUPS.map((g) => new Option(g, g, g === "All", g === "All")),
  );
  $("groupFilterField").hidden = false;
  $("tractFilterField").hidden = false;
  $("downloadZipButton").hidden = false;
  refreshTractTableAndPicker(result, "All");
}

function refreshTractTableAndPicker(result, groupName) {
  const filtered = result.bundleStats.filter(
    (row) => row.voxels > 0 && (groupName === "All" || bundleGroup(row.name) === groupName),
  );
  const tractSelect = $("tractFilter");
  tractSelect.replaceChildren(
    new Option(`All ${groupName === "All" ? "detected" : groupName} (${filtered.length})`, "all", true, true),
    ...filtered.map(
      (row) => new Option(`${row.name} — ${row.volumeMl.toFixed(2)} mL`, String(row.index)),
    ),
  );

  const tbody = $("statsTable").querySelector("tbody");
  tbody.replaceChildren();
  for (const row of filtered) {
    const tr = document.createElement("tr");
    tr.dataset.tractIndex = String(row.index);
    tr.title = bundleLabel(row.name);
    tr.innerHTML = `<td>${row.name}</td><td>${row.voxels}</td><td>${row.volumeMl.toFixed(2)}</td>`;
    tr.addEventListener("click", () => {
      $("tractFilter").value = String(row.index);
      void showSelectedTractOverlay(String(row.index));
    });
    tbody.append(tr);
  }
  $("statsTable").hidden = filtered.length === 0;
}

async function showSelectedTractOverlay(selection) {
  if (!lastResult) return;
  const gen = resultGeneration;
  const targetResult = lastResult;
  const groupName = $("groupFilter").value || "All";
  const maxClasses = targetResult.names.length;
  if (selection === "all" && groupName === "All") {
    activeOverlayFile = outputEntries.atlas?.file || null;
    activeOverlayMax = maxClasses;
    activeOverlayCentroidMm = targetResult.atlasCentroidMm || null;
    results.setActive("atlas");
    await renderScene(activeOverlayFile, null, activeOverlayMax, activeOverlayCentroidMm);
    return;
  }
  const indices =
    selection === "all"
      ? targetResult.bundleStats
          .filter((r) => r.voxels > 0 && bundleGroup(r.name) === groupName)
          .map((r) => r.index)
      : [Number(selection)];
  const label = selection === "all" ? `group_${groupName.toLowerCase()}` : targetResult.names[indices[0]];
  try {
    const { bytes, centroidMm } = await sendWorkerAuxRequest({ type: "buildSubset", indices, label });
    if (gen !== resultGeneration || lastResult !== targetResult) return;
    activeOverlayFile = new File([bytes], `${label}.nii.gz`, { type: "application/gzip" });
    activeOverlayMax = maxClasses;
    activeOverlayCentroidMm = centroidMm;
    await renderScene(activeOverlayFile, null, activeOverlayMax, activeOverlayCentroidMm);
  } catch (err) {
    if (gen !== resultGeneration || lastResult !== targetResult) return;
    status(err?.message || "Failed to build tract overlay", true);
  }
}

$("groupFilter").addEventListener("change", () => {
  if (!lastResult) return;
  refreshTractTableAndPicker(lastResult, $("groupFilter").value);
  void showSelectedTractOverlay("all");
});

$("tractFilter").addEventListener("change", () => {
  void showSelectedTractOverlay($("tractFilter").value);
});

$("downloadZipButton").addEventListener("click", async () => {
  if (!lastResult || !activeWorker) return;
  const gen = resultGeneration;
  const btn = $("downloadZipButton");
  btn.disabled = true;
  status("Packaging individual tract NIfTI masks…");
  try {
    const { bytes, filename } = await sendWorkerAuxRequest({
      type: "buildZip",
      subjectPrefix: lastSubjectPrefix,
      tsvText: lastTsvText,
    });
    if (gen !== resultGeneration) return;
    const zipFile = new File([bytes], filename, { type: "application/zip" });
    downloadFile(zipFile);
    status(`Downloaded ${zipFile.name}`);
  } catch (err) {
    if (gen !== resultGeneration) return;
    status(err?.message || "Failed to package individual tracts", true);
  } finally {
    btn.disabled = false;
  }
});

function buildMeanB0Preview(dwiParsed, bvals) {
  const [nx, ny, nz, nt] = dwiParsed.dims;
  const nxyz = nx * ny * nz;
  const b0Indices = [];
  for (let i = 0; i < nt; i++) {
    if (bvals[i] <= 100) b0Indices.push(i);
  }
  if (!b0Indices.length) {
    throw new Error("DWI dataset contains no b0 (b <= 100 s/mm²) reference volumes.");
  }
  const meanB0 = new Float32Array(nxyz);
  for (const bi of b0Indices) {
    const off = bi * nxyz;
    for (let i = 0; i < nxyz; i++) meanB0[i] += dwiParsed.data[off + i] / b0Indices.length;
  }
  const gz = writeNiftiGz(meanB0, [nx, ny, nz], dwiParsed.affine, {
    descrip: "TractSeg mean b0 preview",
    sourceHeader: dwiParsed.headerBytes,
    xyztUnits: dwiParsed.xyztUnits,
  });
  return new File([gz], "mean_b0_preview.nii.gz", { type: "application/gzip" });
}

function buildPeakNormPreview(peaksParsed) {
  const [nx, ny, nz] = peaksParsed.dims;
  const norm = computePeakNormVolume(peaksParsed.data, peaksParsed.dims);
  const gz = writeNiftiGz(norm, [nx, ny, nz], peaksParsed.affine, {
    descrip: "TractSeg peak norm preview",
    sourceHeader: peaksParsed.headerBytes,
    xyztUnits: peaksParsed.xyztUnits,
  });
  return new File([gz], "peak_magnitude_preview.nii.gz", { type: "application/gzip" });
}

async function preparePeaksInput(file, signal) {
  if (!file.size) throw new Error("Selected NIfTI file is empty.");
  const buf = await file.arrayBuffer();
  signal?.throwIfAborted();
  const parsed = parseNifti(new Uint8Array(buf));
  if (parsed.dims[3] !== 9) {
    throw new Error(
      `Expected 9-channel CSD peaks [x,y,z,9] (got ${parsed.dims.join("×")}). For raw DWI, include matching .bval and .bvec files.`,
    );
  }
  const previewFile = buildPeakNormPreview(parsed);
  return {
    mode: "peaks",
    file,
    previewFile,
    dims: parsed.dims,
    affine: parsed.affine,
    infoText: `${file.name} · CSD peaks (${parsed.dims[0]}×${parsed.dims[1]}×${parsed.dims[2]}×9)`,
  };
}

async function prepareDwiInput({ image, bval, bvec }, signal) {
  if (!image?.size) throw new Error("Selected DWI NIfTI file is empty.");
  const [buf, bvalText, bvecText] = await Promise.all([
    image.arrayBuffer(),
    bval.text(),
    bvec.text(),
  ]);
  signal?.throwIfAborted();
  const parsed = parseNifti(new Uint8Array(buf));
  const bvals = parseBvals(bvalText);
  const bvecs = parseBvecs(bvecText, parsed.dims[3]);
  if (parsed.dims[3] !== bvals.length || bvecs.length !== parsed.dims[3] * 3) {
    throw new Error(`DWI has ${parsed.dims[3]} volumes, but gradients list ${bvals.length} entries.`);
  }
  const previewFile = buildMeanB0Preview(parsed, bvals);
  const b0Count = Array.from(bvals).filter((b) => b <= 100).length;
  const maxB = Math.round(Math.max(...bvals));
  return {
    mode: "dwi",
    file: image,
    bvalFile: bval,
    bvecFile: bvec,
    previewFile,
    dims: parsed.dims,
    affine: parsed.affine,
    infoText: `${image.name} · DWI (${parsed.dims.join("×")}, ${b0Count}×b0, max b=${maxB}; approx. browser CSD)`,
  };
}

function matchSingleGradient(candidates, imageStem, kind) {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    const file = candidates[0];
    if (BARE_GRAD_FILE.test(file.name) || fileStem(file.name) === imageStem) return file;
    throw new Error(
      `Gradient file "${file.name}" does not match image "${imageStem}". Rename the ${kind} file to match the image stem or supply bare FSL "${kind}s".`,
    );
  }
  const exact = candidates.filter((f) => fileStem(f.name) === imageStem);
  if (exact.length === 1) return exact[0];
  throw new Error(
    `Ambiguous ${kind} files (${candidates.map((f) => f.name).join(", ")}) for image "${imageStem}". Supply one matching ${kind} file.`,
  );
}

async function inspectAndPrepareInput(rawFiles, signal) {
  const bvalFiles = rawFiles.filter((f) => BVAL_FILE.test(f.name));
  const bvecFiles = rawFiles.filter((f) => BVEC_FILE.test(f.name));
  const niftiFiles = rawFiles.filter((f) => NIFTI_FILE.test(f.name));
  const otherFiles = rawFiles.filter(
    (f) => !BVAL_FILE.test(f.name) && !BVEC_FILE.test(f.name) && !NIFTI_FILE.test(f.name) && !/\.json$/i.test(f.name),
  );

  // Direct NIfTI path (non-recursive)
  if (niftiFiles.length === 1 && otherFiles.length === 0) {
    const image = niftiFiles[0];
    if (bvalFiles.length === 0 && bvecFiles.length === 0) {
      return preparePeaksInput(image, signal);
    }
    if (bvalFiles.length === 0 || bvecFiles.length === 0) {
      throw new Error("Raw DWI requires both .bval and .bvec files (or bare FSL bvals and bvecs).");
    }
    const imgStem = fileStem(image.name);
    const bval = matchSingleGradient(bvalFiles, imgStem, "bval");
    const bvec = matchSingleGradient(bvecFiles, imgStem, "bvec");
    return prepareDwiInput({ image, bval, bvec }, signal);
  }

  // DICOM diffusion series or multi-file folder
  const diffSeries = await readDiffusionSeries(rawFiles, { signal });
  signal?.throwIfAborted();
  const completeDwi = diffSeries.filter((s) => s.image && s.bval && s.bvec);
  if (completeDwi.length > 1) {
    return { multiSeries: completeDwi };
  }
  if (completeDwi.length === 1) {
    return prepareDwiInput(completeDwi[0], signal);
  }

  const converted = await readImageFiles(rawFiles, { signal });
  signal?.throwIfAborted();
  if (!converted?.length) {
    throw new Error("No readable CSD peaks NIfTI or diffusion MRI series found.");
  }
  if (converted.length > 1) {
    return { multiSeries: converted.map((image) => ({ image, bval: null, bvec: null })) };
  }
  return preparePeaksInput(converted[0], signal);
}

function resetSeriesPicker() {
  convertedSeries = [];
  selectedSeriesIndex = "";
  $("seriesPicker").replaceChildren();
  $("seriesPickerField").hidden = true;
}

async function commitPreparedInput(prepared, originalFiles, { explicitMask = undefined } = {}) {
  loadedInput = prepared;
  // Scope mask strictly to the loaded examination: clear stale mask on scan replacement
  if (explicitMask !== undefined) {
    setMaskFile(explicitMask, { emit: true, silent: !explicitMask });
  } else {
    clearMask({ emit: true, silent: true });
  }
  clearOutputs();
  $("fileInfo").hidden = false;
  $("fileInfo").textContent = prepared.infoText;
  $("dropZone").classList.add("has-files");
  $("emptyState").hidden = true;
  if (originalFiles) {
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: originalFiles } }));
  }
  refreshControls();
  await renderScene(null);
}

$("seriesPicker").addEventListener("change", async () => {
  const prevSelection = selectedSeriesIndex;
  const nextVal = $("seriesPicker").value;
  const idx = Number(nextVal);
  const picked = convertedSeries[idx];
  if (!picked || job) {
    $("seriesPicker").value = prevSelection;
    return;
  }
  const current = begin("load", `Loading ${picked.image.name}…`);
  try {
    const prepared =
      picked.bval && picked.bvec
        ? await prepareDwiInput(picked, current.controller.signal)
        : await preparePeaksInput(picked.image, current.controller.signal);
    const files = [picked.image, picked.bval, picked.bvec].filter(Boolean);
    selectedSeriesIndex = nextVal;
    await commitPreparedInput(prepared, files);
    end(current, `${picked.image.name} loaded`);
  } catch (err) {
    $("seriesPicker").value = prevSelection;
    const cancelled = err?.name === "AbortError";
    end(current, cancelled ? "Loading cancelled" : err?.message || "Failed to load selected series", {
      success: false,
      error: !cancelled,
    });
  }
});

async function loadFiles(filesPromise, signal, { explicitMask = undefined } = {}) {
  if (job) throw new Error("Another task is running. Cancel or wait before loading new files.");
  const current = begin("load", "Reading diffusion input…");
  const abort = () => current.controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const rawFiles = await filesPromise;
    current.controller.signal.throwIfAborted();
    if (!rawFiles?.length) throw new Error("No files selected.");

    resetSeriesPicker();
    const prepared = await inspectAndPrepareInput(rawFiles, current.controller.signal);
    current.controller.signal.throwIfAborted();

    if (prepared.multiSeries) {
      convertedSeries = prepared.multiSeries;
      selectedSeriesIndex = "";
      const picker = $("seriesPicker");
      const placeholder = new Option("Choose a diffusion series…", "", true, true);
      placeholder.disabled = true;
      picker.replaceChildren(
        placeholder,
        ...convertedSeries.map((s, idx) => new Option(s.image.name, String(idx))),
      );
      $("seriesPickerField").hidden = false;
      loadedInput = null;
      clearMask({ emit: true, silent: true });
      clearOutputs();
      $("fileInfo").hidden = true;
      $("dropZone").classList.remove("has-files");
      $("emptyState").hidden = false;
      await renderScene(null);
      end(current, `${convertedSeries.length} series found — choose one to segment`);
      return null;
    }

    await commitPreparedInput(prepared, rawFiles, { explicitMask });
    end(current, `${prepared.file.name} loaded`);
    return prepared;
  } catch (error) {
    const cancelled = error?.name === "AbortError";
    end(current, cancelled ? "Loading cancelled" : error.message, {
      success: false,
      error: !cancelled,
    });
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function importFiles(files) {
  exampleControl.cancel();
  return loadFiles(files).catch(() => {});
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  if (job) {
    const current = job;
    current.controller.abort();
    end(current, "Cancelled", { success: false, error: false });
  }
};

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
});

$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (!files.length) return;
  setMaskFile(files[0]);
});

$("clearMaskButton").addEventListener("click", () => {
  clearMask();
  log.log("Brain mask cleared");
});

// Route mask drop zone through the shared file-input drop controller (awaits Promise<File[]>)
const maskDropBinding = bindFileInputDrop($("maskInput"), (err) => {
  status(err?.message || "Failed to read dropped brain mask", true);
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadFiles(Promise.resolve(files), signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

function readValidatedRunOptions(overrides = {}) {
  const outputType = overrides.outputType ?? $("outputType").value;
  const singleOrientation =
    overrides.singleOrientation !== undefined
      ? Boolean(overrides.singleOrientation)
      : $("orientationMode").value === "single";

  let threshold;
  if (overrides.threshold !== undefined) {
    threshold = Number(overrides.threshold);
  } else {
    const el = $("threshold");
    if (!el.checkValidity() || !Number.isFinite(el.valueAsNumber)) {
      throw new Error("Threshold must be a number between 0.05 and 0.95.");
    }
    threshold = el.valueAsNumber;
  }

  let blobSizeThr;
  if (overrides.blobSizeThr !== undefined) {
    blobSizeThr = Number(overrides.blobSizeThr);
  } else {
    const el = $("blobSizeThr");
    if (!el.checkValidity() || !Number.isFinite(el.valueAsNumber)) {
      throw new Error("Min blob size must be an integer between 0 and 500.");
    }
    blobSizeThr = el.valueAsNumber;
  }

  const bundleSpecificPostprocessing =
    overrides.bundleSpecificPostprocessing !== undefined
      ? Boolean(overrides.bundleSpecificPostprocessing)
      : $("bundleSpecificPost").checked;
  const postprocess =
    overrides.postprocess !== undefined ? Boolean(overrides.postprocess) : $("postprocess").checked;
  const returnProbs =
    overrides.returnProbs !== undefined ? Boolean(overrides.returnProbs) : $("saveProbabilities").checked;
  const backend = overrides.backend ?? $("backend").value;
  if (!["auto", "webgpu", "wasm"].includes(backend)) {
    throw new Error(`Unsupported inference backend: "${backend}".`);
  }

  const validated = validateTractSegOptions({
    task: outputType,
    singleOrientation,
    threshold,
    bundleSpecificPostprocessing,
    postprocess,
    blobSizeThr,
    returnProbs,
  });

  return { ...validated, backend };
}

function runSegmentation(overrides = {}, signal = null) {
  if (!loadedInput) return Promise.reject(new Error("Load CSD peaks or a DWI series first."));
  if (job) return Promise.reject(new Error("TractSeg is already running."));

  let runOpts;
  try {
    runOpts = readValidatedRunOptions(overrides);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    status(msg, true);
    return Promise.reject(err);
  }

  // Capture immutable run inputs so concurrent UI changes cannot alter the active run
  const runInput = loadedInput;
  const runMask = overrides.maskFile !== undefined ? overrides.maskFile : maskFile;
  const subjectPrefix = subjectPrefixFromFilename(runInput.file.name);
  const current = begin("run", "Starting TractSeg…");

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      current.controller.signal.removeEventListener("abort", onAbort);
    };

    const settle = (ok, payload, message, endOpts) => {
      if (settled) return;
      settled = true;
      cleanup();
      end(current, message, endOpts);
      if (ok) resolve(payload);
      else reject(payload);
    };

    const onAbort = () => {
      try {
        current.worker?.postMessage({ type: "cancel" });
      } catch {
        // worker already closed
      }
      settle(false, new DOMException("Cancelled", "AbortError"), "Segmentation cancelled", {
        success: false,
        error: false,
      });
    };

    try {
      if (!activeWorker) {
        activeWorker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      }
      const worker = activeWorker;
      current.worker = worker;

      if (signal?.aborted || current.controller.signal.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      current.controller.signal.addEventListener("abort", onAbort, { once: true });

      worker.onmessage = async ({ data }) => {
        if (data.type === "subsetReady" || data.type === "subsetError") {
          const req = pendingWorkerRequests.get(data.requestId);
          if (req) {
            pendingWorkerRequests.delete(data.requestId);
            if (data.type === "subsetReady") req.resolve(data);
            else req.reject(new Error(data.message || "Subset overlay failed"));
          }
          return;
        }
        if (data.type === "zipReady" || data.type === "zipError") {
          const req = pendingWorkerRequests.get(data.requestId);
          if (req) {
            pendingWorkerRequests.delete(data.requestId);
            if (data.type === "zipReady") req.resolve(data);
            else req.reject(new Error(data.message || "ZIP export failed"));
          }
          return;
        }

        if (settled || job !== current) return;
        if (data.type === "progress") {
          progress.setProgress(data.value ?? 0, data.message || null);
          if (data.message) log.log(data.message);
        } else if (data.type === "log") {
          log.log(data.message);
        } else if (data.type === "cancelled") {
          settle(false, new DOMException("Cancelled", "AbortError"), "Segmentation cancelled", {
            success: false,
            error: false,
          });
        } else if (data.type === "done") {
          try {
            resultGeneration++;
            lastResult = data.result;
            lastSubjectPrefix = subjectPrefix;
            const built = buildOutputs(data.result, subjectPrefix);
            outputEntries = built.entries;
            lastTsvText = built.tsvText;
            results.render(outputEntries);
            populateGroupAndTractControls(data.result);
            $("outputSection").open = true;
            activeOverlayFile = outputEntries.atlas.file;
            activeOverlayMax = data.result.names.length;
            activeOverlayCentroidMm = data.result.atlasCentroidMm || null;
            results.setActive("atlas");
            await renderScene(activeOverlayFile, null, activeOverlayMax, activeOverlayCentroidMm);
            const doneMsg = formatSummaryStatus(data.result);
            settle(
              true,
              {
                artifacts: built.artifacts,
                provenance: built.summaryPayload,
              },
              doneMsg,
              { success: true, error: false },
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            settle(false, err, msg, { success: false, error: true });
          }
        } else if (data.type === "error") {
          const msg = data.message || "TractSeg failed";
          settle(false, new Error(msg), msg, { success: false, error: true });
        }
      };

      worker.onerror = (event) => {
        const msg = event?.message || "TractSeg worker failed";
        rejectPendingWorkerRequests(msg);
        if (settled || job !== current) {
          terminateActiveWorker(msg);
          return;
        }
        settle(false, new Error(msg), msg, { success: false, error: true });
      };

      worker.postMessage({
        mode: runInput.mode,
        imageFile: runInput.file,
        bvalFile: runInput.bvalFile || null,
        bvecFile: runInput.bvecFile || null,
        maskFile: runMask,
        options: {
          task: runOpts.task,
          singleOrientation: runOpts.singleOrientation,
          threshold: runOpts.threshold,
          bundleSpecificPostprocessing: runOpts.bundleSpecificPostprocessing,
          postprocess: runOpts.postprocess,
          blobSizeThr: runOpts.blobSizeThr,
          returnProbs: runOpts.returnProbs,
          backend: runOpts.backend,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      settle(false, err, msg, { success: false, error: true });
    }
  });
}

$("runButton").addEventListener("click", () => {
  void runSegmentation().catch(() => {});
});

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    segment: async ({ inputs, parameters, signal, inputDetails }) => {
      const sidecars = inputDetails?.image?.sidecars || [];
      const imageFiles = inputs.image || [];
      const bvals = inputs.bval?.length ? inputs.bval : sidecars.filter((f) => BVAL_FILE.test(f.name));
      const bvecs = inputs.bvec?.length ? inputs.bvec : sidecars.filter((f) => BVEC_FILE.test(f.name));
      const autoMask = inputs.mask?.[0] ?? null;

      const files = [...imageFiles, ...bvals, ...bvecs];
      const loaded = await loadFiles(Promise.resolve(files), signal, { explicitMask: autoMask });
      if (!loaded) {
        throw new Error("Multiple diffusion series found; supply a single peaks or DWI series.");
      }
      return runSegmentation({ ...(parameters || {}), maskFile: autoMask }, signal);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  maskDropBinding.destroy();
  job?.controller.abort();
  terminateActiveWorker("Page closed");
});

refreshControls();

export default Object.freeze({ workspace, toolbar, log, info, results });
