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
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createElement } from "@neurodesk/webapp-components/core";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import {
  registerAppAutomation,
  registerViewer,
  createNiivueAdapter,
} from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { APP, buildSubfieldColormap, subjectPrefixFromFilename } from "./config.js";
import { buildOutputs, formatVolumeSummary } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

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
let activeSurfaceStage = null;
const OVERLAY_OPACITY = 0.7;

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
  "surface-native": () => {
    viewer.sliceType = SLICE_TYPE.RENDER;
    viewer.is3DCrosshairVisible = false;
    viewer.azimuth = 110;
    viewer.elevation = 15;
  },
  "surface-unfold": () => {
    viewer.sliceType = SLICE_TYPE.RENDER;
    viewer.is3DCrosshairVisible = false;
    viewer.azimuth = 0;
    viewer.elevation = 89;
  },
};

const overlayToggle = createElement("button", {
  type: "button",
  className: "nd-tool-btn",
  text: "Overlay",
  title: "Toggle subfield overlay visibility",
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
    { id: "surface-native", label: "Native surf" },
    { id: "surface-unfold", label: "Flatmap" },
  ].map((view) => ({
    ...view,
    onClick: () => void switchViewMode(view.id),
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

let source = null;
let convertedSeries = [];
let outputEntries = {};
let job = null;

function inferInputModality(filename) {
  if (!filename) return null;
  if (/(?:^|[_-])T2w(?:[._-]|$)/i.test(filename)) return "T2w";
  if (/(?:^|[_-])T1w(?:[._-]|$)/i.test(filename)) return "T1w";
  return null;
}

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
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
        onLocationChange: (data) => {
          $("location").textContent = data?.string || "";
        },
      });
      await nv.attachToCanvas($("gl1"));
      nv.addColormap("hippunfold_subfields", buildSubfieldColormap());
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
  for (let i = 1; i < viewer.volumes.length; i++) {
    viewer.setVolume(i, { opacity: visible ? OVERLAY_OPACITY : 0 });
  }
  viewer.drawScene();
}

function centerCrosshairOnOverlay(nv) {
  if (!nv || nv.volumes.length < 2) return;
  const bg = nv.volumes[0];
  const ov = nv.volumes[1];
  const dims = ov?.dims;
  const bgDims = bg?.dims;
  if (!ov?.img || !dims || !bgDims) return;
  if (dims[1] !== bgDims[1] || dims[2] !== bgDims[2] || dims[3] !== bgDims[3]) return;
  const nx = dims[1];
  const ny = dims[2];
  const nz = dims[3];
  const nxy = nx * ny;
  const data = ov.img;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let count = 0;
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
  if (count === 0) return;
  let vx = sx / count;
  let vy = sy / count;
  let vz = sz / count;
  const m = ov.toRASvox;
  if (m && m.length === 16) {
    const rx = m[0] * vx + m[4] * vy + m[8] * vz + m[12];
    const ry = m[1] * vx + m[5] * vy + m[9] * vz + m[13];
    const rz = m[2] * vx + m[6] * vy + m[10] * vz + m[14];
    vx = rx;
    vy = ry;
    vz = rz;
  }
  if (typeof nv.vox2frac === "function" && typeof nv.setCrosshairPos === "function") {
    const frac = nv.vox2frac([vx, vy, vz]);
    if (frac?.every?.(Number.isFinite)) nv.setCrosshairPos(frac);
  }
}

async function showVolumeScene(overlayStage = null) {
  await queueView(async () => {
    try {
      const nv = await ensureViewer();
      while (nv.meshes.length) await nv.removeMesh(0);
      const vols = [];
      if (source) {
        vols.push({
          url: source,
          name: source.name,
        });
      }
      const stages = overlayStage
        ? [overlayStage]
        : ["subfields_L", "subfields_R"].filter((k) => outputEntries[k]);
      for (const key of stages) {
        const entry = outputEntries[key];
        if (!entry?.file) continue;
        vols.push({
          url: entry.file,
          name: entry.file.name,
          colormap: "hippunfold_subfields",
          calMin: 0,
          calMax: 8,
          isNearestInterpolation: true,
          opacity: overlayVisible ? OVERLAY_OPACITY : 0,
        });
      }
      if (vols.length) {
        await nv.loadVolumes(vols);
        toolbar.contrast?.setAvailable?.(true);
        if (vols.length >= 2) centerCrosshairOnOverlay(nv);
      } else {
        while (nv.volumes.length) await nv.removeVolume(0);
        toolbar.contrast?.setAvailable?.(false);
      }
      overlayToggle.hidden = vols.length < 2;
      $("surfaceOverlayField").hidden = true;
      layouts[viewMode === "surface-native" || viewMode === "surface-unfold" ? "multiplanar" : viewMode]();
      nv.drawScene();
    } catch (err) {
      log.log(`Viewer volume render failed: ${err?.message || err}`, "error");
    }
  });
}

async function showSurfaceScene(stageKey, isUnfold) {
  await queueView(async () => {
    try {
      const entry = outputEntries[stageKey];
      if (!entry?.file) {
        status("Run HippUnfold to view hippocampal surfaces.");
        return;
      }
      activeSurfaceStage = stageKey;
      const nv = await ensureViewer();
      while (nv.volumes.length) await nv.removeVolume(0);
      const overlayKind = $("surfaceOverlay").value || "subfields";
      const overlayFile = entry.overlayFiles?.[overlayKind];
      const layers = [];
      if (overlayFile) {
        const layerSpec = {
          url: overlayFile,
          name: overlayFile.name,
          colormap:
            overlayKind === "subfields"
              ? "hippunfold_subfields"
              : overlayKind === "curvature"
                ? "blue2red"
                : "viridis",
          opacity: 1.0,
        };
        if (overlayKind === "subfields") {
          layerSpec.calMin = 0;
          layerSpec.calMax = 8;
        }
        layers.push(layerSpec);
      }
      await nv.loadMeshes([{ url: entry.file, name: entry.file.name, layers }]);
      toolbar.contrast?.setAvailable?.(false);
      overlayToggle.hidden = true;
      $("surfaceOverlayField").hidden = false;
      viewMode = isUnfold ? "surface-unfold" : "surface-native";
      toolbar.setActive(viewMode);
      layouts[viewMode]();
      nv.drawScene();
    } catch (err) {
      log.log(`Viewer surface render failed: ${err?.message || err}`, "error");
    }
  });
}

async function switchViewMode(mode) {
  if (mode === "surface-native") {
    const target =
      (activeSurfaceStage && outputEntries[activeSurfaceStage]?.kind === "surface-native" && activeSurfaceStage) ||
      (outputEntries.surf_mid_L ? "surf_mid_L" : outputEntries.surf_mid_R ? "surf_mid_R" : null);
    if (!target) {
      status("Run HippUnfold first to inspect native surfaces.");
      return;
    }
    await showSurfaceScene(target, false);
    return;
  }
  if (mode === "surface-unfold") {
    const target =
      (activeSurfaceStage && outputEntries[activeSurfaceStage]?.kind === "surface-unfold" && activeSurfaceStage) ||
      (outputEntries.surf_unfold_L ? "surf_unfold_L" : outputEntries.surf_unfold_R ? "surf_unfold_R" : null);
    if (!target) {
      status("Run HippUnfold first to inspect unfolded flatmaps.");
      return;
    }
    await showSurfaceScene(target, true);
    return;
  }
  viewMode = mode;
  toolbar.setActive(mode);
  if (!source) return;
  if (viewer && viewer.meshes.length > 0) {
    await showVolumeScene();
  } else if (viewer) {
    layouts[mode]();
    viewer.drawScene();
  }
}

$("surfaceOverlay").addEventListener("change", () => {
  if (activeSurfaceStage && outputEntries[activeSurfaceStage]) {
    const isUnfold = outputEntries[activeSurfaceStage].kind === "surface-unfold";
    void showSurfaceScene(activeSurfaceStage, isUnfold);
  }
});

const results = createResultList({
  element: $("resultList"),
  onView: (stage, entry) => {
    if (entry.kind === "surface-native") {
      void showSurfaceScene(stage, false);
    } else if (entry.kind === "surface-unfold") {
      void showSurfaceScene(stage, true);
    } else if (entry.kind === "volume") {
      viewMode = "multiplanar";
      toolbar.setActive("multiplanar");
      void showVolumeScene(stage);
    } else if (entry.kind === "metric" && entry.surfaceStage && outputEntries[entry.surfaceStage]) {
      $("surfaceOverlay").value = entry.overlayKey;
      void showSurfaceScene(entry.surfaceStage, false);
    } else {
      downloadFile(entry.file);
    }
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

function renderVolumeTable(result) {
  const table = $("volumeTable");
  const tbody = table.querySelector("tbody");
  tbody.innerHTML = "";
  let count = 0;
  for (const hemi of ["L", "R"]) {
    const rows = result.hemispheres?.[hemi]?.subfieldVolumes;
    if (!rows?.length) continue;
    for (const r of rows) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${hemi} ${r.name}</td><td>${Number(r.volume_mm3).toFixed(1)} mm³</td>`;
      tbody.append(tr);
      count++;
    }
  }
  table.hidden = count === 0;
}

function refreshControls() {
  const busy = job !== null;
  exampleControl.setDisabled(busy);
  $("imageInput").disabled = busy;
  $("seriesPicker").disabled = busy;
  $("model").disabled = busy;
  $("templateContrast").disabled = busy;
  $("hemispheres").disabled = busy;
  $("density").disabled = busy;
  $("folds").disabled = busy;
  $("backend").disabled = busy;
  $("runN4").disabled = busy;
  $("shapeInjection").disabled = busy;
  $("unfoldReg").disabled = busy;
  $("includeDentate").disabled = busy;
  $("runButton").disabled = busy || !source;
  $("templateContrastField").hidden = $("model").value !== "synthseg";
}

$("model").addEventListener("change", refreshControls);

function begin(phase, message) {
  const controller = new AbortController();
  job = { phase, controller, worker: null };
  progress.begin(message);
  status(message);
  refreshControls();
  return job;
}

function end(current, message, { success = true, error = false } = {}) {
  if (job !== current) return false;
  current.worker?.terminate();
  job = null;
  progress.end(message, { success });
  status(message, error);
  refreshControls();
  return true;
}

function resetSeriesPicker() {
  convertedSeries = [];
  const picker = $("seriesPicker");
  picker.innerHTML = "";
  $("seriesPickerField").hidden = true;
}

function clearLoadedResults() {
  outputEntries = {};
  activeSurfaceStage = null;
  results.render({});
  $("volumeTable").hidden = true;
  $("outputSection").open = false;
}

async function selectSourceFile(loadedFile) {
  source = loadedFile;
  clearLoadedResults();
  $("fileInfo").hidden = false;
  $("fileInfo").textContent = source.name;
  $("dropZone").classList.add("has-files");
  $("emptyState").hidden = true;
  refreshControls();
  try {
    await showVolumeScene();
  } catch (viewErr) {
    log.log(`Viewer preview skipped: ${viewErr?.message || viewErr}`, "warn");
  }
}

$("seriesPicker").addEventListener("change", async () => {
  const idx = Number($("seriesPicker").value);
  const picked = convertedSeries[idx];
  if (!picked || job) return;
  const current = begin("load", `Loading ${picked.name}…`);
  try {
    await selectSourceFile(picked);
    end(current, `${picked.name} selected`);
  } catch (err) {
    end(current, err?.message || "Failed to load selected series", { success: false, error: true });
  }
});

async function loadFiles(filesPromise, signal) {
  if (job) throw new Error("Another task is running. Cancel or wait before loading a new scan.");
  const current = begin("load", "Loading image…");
  const abort = () => current.controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const rawFiles = await filesPromise;
    current.controller.signal.throwIfAborted();
    if (!rawFiles?.length) throw new Error("No files selected.");

    resetSeriesPicker();
    let loadedFile;
    const isNifti =
      rawFiles.length === 1 && /\.(nii|nii\.gz)$/i.test(rawFiles[0].name);
    if (isNifti) {
      loadedFile = rawFiles[0];
    } else {
      status("Converting DICOM files with dcm2niix…");
      const files = await readImageFiles(rawFiles);
      current.controller.signal.throwIfAborted();
      const converted = await runDcm2niix(files, {
        onLog: (m) => log.log(m),
      });
      current.controller.signal.throwIfAborted();
      if (!converted?.length) throw new Error("dcm2niix produced no NIfTI volumes.");
      if (converted.length > 1) {
        convertedSeries = converted;
        const picker = $("seriesPicker");
        picker.innerHTML = "";
        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "Choose a converted structural series…";
        placeholder.selected = true;
        placeholder.disabled = true;
        picker.append(placeholder);
        converted.forEach((f, idx) => {
          const opt = document.createElement("option");
          opt.value = String(idx);
          opt.textContent = f.name;
          picker.append(opt);
        });
        $("seriesPickerField").hidden = false;
        source = null;
        clearLoadedResults();
        $("fileInfo").hidden = true;
        $("dropZone").classList.remove("has-files");
        $("emptyState").hidden = false;
        await showVolumeScene();
        end(current, `${converted.length} DICOM series found — choose a series to unfold`);
        return null;
      }
      loadedFile = converted[0];
    }

    if (!loadedFile.size) throw new Error("Selected image file is empty.");
    await loadedFile.arrayBuffer();
    current.controller.signal.throwIfAborted();

    await selectSourceFile(loadedFile);
    end(current, `${source.name} loaded`);
    return source;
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

const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadFiles(Promise.resolve(files), signal);
    assertCurrent();
    if (example.model && $("model").value !== "synthseg") {
      $("model").value = example.model;
      refreshControls();
    }
  },
});
$("exampleControl").append(exampleControl);

function runProcessing(overrides = {}, signal = null) {
  if (!source) return Promise.reject(new Error("Load a structural MRI first."));
  if (job) return Promise.reject(new Error("HippUnfold is already running."));

  const current = begin("run", "Starting HippUnfold…");
  const opts = {
    file: source,
    subjectId: subjectPrefixFromFilename(source.name),
    model: overrides.model ?? $("model").value,
    inputModality: inferInputModality(source.name),
    templateContrast: overrides.templateContrast ?? $("templateContrast").value,
    hemispheres: overrides.hemispheres ?? $("hemispheres").value,
    density: overrides.density ?? $("density").value,
    folds: Number(overrides.folds ?? $("folds").value),
    backend: overrides.backend ?? $("backend").value,
    runN4: overrides.runN4 ?? $("runN4").checked,
    shapeInjection: overrides.shapeInjection ?? $("shapeInjection").checked,
    unfoldReg: overrides.unfoldReg ?? $("unfoldReg").checked,
    includeDentate: overrides.includeDentate ?? $("includeDentate").checked,
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    current.worker = worker;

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
        worker.postMessage({ type: "cancel" });
      } catch {
        // worker may already be terminated
      }
      settle(false, new DOMException("Cancelled", "AbortError"), "Processing cancelled", {
        success: false,
        error: false,
      });
    };

    if (signal?.aborted || current.controller.signal.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    current.controller.signal.addEventListener("abort", onAbort, { once: true });

    worker.onmessage = async ({ data }) => {
      if (settled || job !== current) return;
      if (data.type === "progress") {
        progress.setProgress(data.value ?? 0);
        if (data.message) status(data.message);
      } else if (data.type === "log") {
        log.log(data.message);
      } else if (data.type === "cancelled") {
        settle(false, new DOMException("Cancelled", "AbortError"), "Processing cancelled", {
          success: false,
          error: false,
        });
      } else if (data.type === "done") {
        const built = buildOutputs(data.result);
        outputEntries = built.entries;
        results.render(outputEntries);
        renderVolumeTable(data.result);
        $("outputSection").open = true;
        viewMode = "multiplanar";
        toolbar.setActive("multiplanar");
        await showVolumeScene();
        const summary = formatVolumeSummary(data.result);
        const partialNote = data.result.qc?.partial ? " (partial — see log)" : "";
        const doneMsg = summary
          ? `Complete${partialNote} · ${summary}`
          : `HippUnfold complete${partialNote}`;
        settle(
          true,
          {
            artifacts: built.artifacts,
            provenance: data.result.qc,
          },
          doneMsg,
          { success: true, error: false },
        );
      } else if (data.type === "error") {
        const msg = data.message || "HippUnfold failed";
        settle(false, new Error(msg), msg, { success: false, error: true });
      }
    };

    worker.onerror = (event) => {
      if (settled || job !== current) return;
      const msg = event.message || "Worker crashed";
      settle(false, new Error(msg), msg, { success: false, error: true });
    };

    worker.postMessage(opts);
  });
}

$("runButton").addEventListener("click", () => {
  void runProcessing().catch(() => {});
});

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    unfold: async ({ inputs, parameters, signal }) => {
      const loaded = await loadFiles(Promise.resolve(inputs.image), signal);
      if (!loaded) {
        throw new Error("Multiple DICOM series found; supply a single structural series.");
      }
      return runProcessing(parameters || {}, signal);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  job?.worker?.terminate();
  job?.controller.abort();
});

refreshControls();

export default Object.freeze({ workspace, toolbar, log, info, results });
