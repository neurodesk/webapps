// Microscope QC: PSF from bead z-stacks and field illumination, with MetroloJ_QC's definitions.
// Numerics live in src/core and run in a module worker; this file is the workflow, the report
// and the viewer.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  createConsole,
  createInfoDialog,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { textFile } from "@neurodesk/microscopy-core/segmentation";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import { ANALYSES, APP, SettingsError, boxHalfWidth, checkFileSize, clearMetadataFilledForParameters, mergeHeaderMetadata, provenance, readSettings, saturationLevel, suggestedAnalysis } from "./config.js";
import { maxProjection } from "./core/psf.js";
import {
  beadRecords,
  beadsCsv,
  fieldMetricsCsv,
  fieldPointsCsv,
  fieldProfilesCsv,
  outputStem,
  profilesCsv,
  psfSummaryCsv,
  reportJson,
} from "./outputs.js";
import { buildFieldReportNodes, buildPsfReportNodes } from "./report.js";
import { BEAD_COLORMAP, beadOverlay, displayNifti, displaySpacing, zoneColormap, zoneLabels } from "./display.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const OPTIC_IDS = ["microscope", "na", "refractiveIndex", "emission", "excitation", "pixelX", "pixelY", "zStep"];
const PSF_ADVANCED = ["boxRadius", "prominence", "minR2"];
const FIELD_ADVANCED = ["step"];
const SETTING_IDS = ["analysis", ...OPTIC_IDS, ...PSF_ADVANCED, ...FIELD_ADVANCED];
const CHECK_IDS = ["excludeSaturated", "blur", "referenceZone"];
const ADVANCED = new Set([...PSF_ADVANCED, ...FIELD_ADVANCED]);

const toolbar = createViewerToolbar({
  views: [
    { id: "image", label: "Image", active: true },
    { id: "report", label: "Report" },
  ],
  contrast: true,
  colormap: false,
  download: false,
  screenshot: false,
});
const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [{ id: "analysis", label: "Analysis" }, { id: "technical", label: "Technical" }],
});
const info = createInfoDialog();

const viewer = new NiiVue({ isDragDropEnabled: false });
toolbar.contrast?.attach(viewer);

let input = null;
let run = null;
let runCount = 0;
let overlayOpacity = 0.8;
let metadataFilled = new Set();

const nv = createNiivueController({
  viewer,
  formatLocation: (event) => {
    const vox = event.detail.vox;
    const value = event.detail.values?.[0]?.value;
    return vox && input ? `x ${Math.round(vox[0])}, y ${Math.round(vox[1])} px${Number.isFinite(value) ? ` · ${Number(value.toPrecision(6))}` : ""}` : "";
  },
});

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "PSF and field illumination quality control",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "PSF and field illumination quality control",
  toolbar,
  log,
  info,
  defaultStatusChannel: "analysis",
  examples,
  exampleOptions: {
    onStatus: (message, error) => status(message, error),
    onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
      const files = await fetchFiles();
      assertCurrent();
      await loadFiles(Promise.resolve(files), signal);
      assertCurrent();
    },
  },
  resultsOptions: {
    onView: (stage) => void show(stage).catch(report),
  },
  setBusy: (busy) => {
    for (const id of ["imageInput", ...SETTING_IDS, ...CHECK_IDS]) $(id).disabled = busy;
    $("runButton").disabled = busy || !input;
  },
  onError: (error) => {
    if (error instanceof SettingsError) {
      if (ADVANCED.has(error.field)) $("advancedSettings").open = true;
      $(error.field)?.focus();
    }
  },
  primaryInputId: "imageInput",
  dropZoneId: "dropZone",
  onPrimaryFiles: (files) => loadFiles(files),
});
const { progress, results, status, report, begin, finish } = shell;

for (const id of OPTIC_IDS) {
  $(id).addEventListener("input", () => metadataFilled.delete(id));
  $(id).addEventListener("change", () => metadataFilled.delete(id));
}

function technical(message) {
  log.log(message, "info", "technical");
}

function updateAnalysisFields() {
  const field = $("analysis").value === "field";
  $("psfFields").hidden = field;
  $("psfAdvanced").hidden = field;
  $("fieldAdvanced").hidden = !field;
  const excitation = $("microscope").value === "confocal" || $("microscope").value === "multiphoton";
  $("excitation").required = excitation;
  $("emission").required = !excitation;
}
$("analysis").addEventListener("change", updateAnalysisFields);
$("microscope").addEventListener("change", updateAnalysisFields);

function callWorker(message, { signal, onProgress, transfer = [] } = {}) {
  return runWorker(
    () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
    message,
    { signal, onProgress, transfer, protocol: "result" },
  );
}

async function restoreStack(signal) {
  if (input.data.buffer.byteLength) return;
  const buffer = await input.file.arrayBuffer();
  input.data = (await callWorker({ type: "decode", buffer }, { signal, transfer: [buffer] })).data;
}

async function callWithStack(message, options) {
  const target = input;
  try {
    const { data, ...result } = await callWorker({ ...message, data: target.data }, { ...options, transfer: [target.data.buffer] });
    target.data = data;
    return result;
  } catch (error) {
    if (error.data) target.data = error.data;
    throw error;
  }
}

function clearRun() {
  shell.clearOutputs(() => { run = null; });
  $("report").replaceChildren();
  setView("image");
}

function applyMetadata(decoded) {
  const current = Object.fromEntries(OPTIC_IDS.map((id) => [id, $(id).value]));
  const merged = mergeHeaderMetadata(current, decoded, metadataFilled);
  for (const id of OPTIC_IDS) $(id).value = merged.values[id];
  metadataFilled = merged.metadataFilled;
  $("analysis").value = suggestedAnalysis(decoded.pages);
  updateAnalysisFields();
  return merged.recorded;
}

async function loadFiles(filesPromise, signal) {
  const operation = begin("Reading image…", signal, { kind: "loading", cancellable: true });
  const current = operation.signal;
  try {
    const files = await filesPromise;
    if (files.length !== 1) throw new Error(`Choose one TIFF image; this selection has ${files.length} files.`);
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);
    if (!/\.tiff?$/i.test(file.name)) throw new Error(`${file.name} is not a TIFF (.tif, .tiff or .ome.tif) image.`);
    checkFileSize(file);
    const buffer = await file.arrayBuffer();
    current.throwIfAborted();
    const decoded = await callWorker({ type: "decode", buffer }, {
      signal: current,
      transfer: [buffer],
      onProgress: (fraction) => progress.setProgress(fraction * 0.9, "Reading image…"),
    });
    current.throwIfAborted();
    const dims = { width: decoded.width, height: decoded.height, planes: decoded.pages, dtype: decoded.dtype, metadataKind: decoded.metadata.kind };
    input = { file, dims, data: decoded.data, display: null };
    clearRun();
    const recorded = applyMetadata(decoded);
    syncInputFiles("imageInput", [file]);
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${dims.width} × ${dims.height} · ${dims.planes} plane${dims.planes > 1 ? "s" : ""} · ${dims.dtype}`;
    $("dropZone").classList.add("has-files");
    technical(`Decoded ${decoded.metadata.kind} TIFF: ${dims.planes} pages of ${dims.width} × ${dims.height} ${dims.dtype}; header records ${recorded.join(", ") || "no optics or voxel size"}`);
    await show("input");
    progress.setProgress(0);
    status(recorded.length ? `${file.name} loaded` : `${file.name} loaded · enter the optics and voxel size`);
  } finally {
    finish(operation);
  }
}

function formValues() {
  const values = Object.fromEntries(SETTING_IDS.map((id) => [id, $(id).value]));
  for (const id of CHECK_IDS) values[id] = $(id).checked;
  return values;
}

function showSettings(settings, parameters = null) {
  for (const id of SETTING_IDS) {
    if (settings[id] !== undefined && settings[id] !== null) $(id).value = String(settings[id]);
  }
  metadataFilled = clearMetadataFilledForParameters(metadataFilled, parameters);
  for (const id of CHECK_IDS) if (settings[id] !== undefined) $(id).checked = settings[id];
  updateAnalysisFields();
}

const formatNumber = (value, digits = 3) => (value === null || value === undefined || !Number.isFinite(value) ? "–" : Number(value).toFixed(digits));

function setView(view) {
  toolbar.setActive(view);
  const showReport = view === "report" && Boolean(run);
  $("report").hidden = !showReport;
  $("gl1").hidden = showReport;
  toolbar.contrast?.setAvailable(!showReport);
  const overlayControl = toolbar.control("overlayOpacityControl");
  if (overlayControl) overlayControl.hidden = showReport;
}

toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  overlayOpacity = detail.value;
  if (nv.attached && viewer.volumes.length >= 2) {
    void viewer.setVolume(1, { opacity: overlayOpacity }).catch(() => {});
  }
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Run quality control to see the report");
    toolbar.setActive("image");
    return;
  }
  setView(detail.value);
});

function inputDisplay() {
  if (!input.display) {
    const { width, height, planes } = input.dims;
    const spacing = displaySpacing({ x: Number($("pixelX").value) || 1, y: Number($("pixelY").value) || 1, z: Number($("zStep").value) || 1 });
    const image = planes > 1 ? Float32Array.from(maxProjection(input.data, width, height, planes)) : input.data;
    input.display = { spacing, file: displayNifti(planes > 1 ? "projection.nii" : "input.nii", image, { width, height, planes: 1, spacing }) };
  }
  return input.display;
}

async function show(stage) {
  if (stage !== "input" && stage !== "overlay") {
    setView("report");
    return;
  }
  setView("image");
  await nv.ready();
  const base = inputDisplay();
  const volumes = [{ url: base.file, name: base.file.name, colormap: "gray" }];
  if (stage === "overlay" && run) volumes.push({ url: run.overlay, name: run.overlay.name, opacity: overlayOpacity });
  await viewer.loadVolumes(volumes);
  if (stage === "overlay" && run) await nv.applyLabelColormap(1, run.analysis === "psf" ? BEAD_COLORMAP : zoneColormap(run.settings.step));
  viewer.sliceType = SLICE_TYPE.AXIAL;
  $("emptyState").hidden = true;
}

async function runQc(signal, settings) {
  if (!input) throw new Error("Load an image before running quality control.");
  const { width, height, planes, dtype } = input.dims;
  if (settings.analysis === "psf" && planes < 3) throw new SettingsError("analysis", `PSF needs a bead z-stack; ${input.file.name} has ${planes} plane${planes > 1 ? "s" : ""}. Choose Field illumination for a single image.`);
  if (settings.analysis === "field" && planes !== 1) throw new SettingsError("analysis", `Field illumination needs one image; ${input.file.name} has ${planes} planes. Save one plane, or choose PSF from beads.`);
  const operation = begin(`Running ${ANALYSES[settings.analysis].toLowerCase()}…`, signal, { cancellable: true });
  const current = operation.signal;
  clearRun();
  try {
    const started = performance.now();
    await restoreStack(current);
    const stem = outputStem(input.file.name);
    const saturation = saturationLevel(dtype);
    let next;
    if (settings.analysis === "psf") {
      input.display = null;
      inputDisplay();
      const spacing = { x: settings.pixelX, y: settings.pixelY, z: settings.zStep };
      const halfBox = boxHalfWidth(settings);
      const prominence = settings.prominence;
      const result = await callWithStack({
        type: "psf",
        dims: { nx: width, ny: height, nz: planes, spacing },
        options: { halfBox, prominence, autoProminence: 10, minR2: settings.minR2, saturation: settings.excludeSaturated ? saturation : null },
        theory: settings.theory,
      }, { signal: current, onProgress: (fraction) => progress.setProgress(0.1 + 0.85 * fraction, "Fitting bead profiles…") });
      current.throwIfAborted();
      const record = provenance({ input: input.file, settings, dims: input.dims, extra: { boxHalfWidthPx: halfBox, prominence: result.prominence, background: result.background, summary: result.summary } });
      next = { analysis: "psf", settings, ...result, halfBox, record };
      const overlay = beadOverlay(result.beads, input.dims, halfBox);
      next.overlay = displayNifti("beads.nii", overlay, { width, height, planes: 1, spacing: inputDisplay().spacing, window: [0, 3] });
      next.files = {
        overlay: { description: `Bead boxes on the projection · ${result.summary.used} used`, file: new File([writeTiffStack({ width, height, data: overlay, pixelSize: { x: spacing.x, y: spacing.y } })], `${stem}_beads.tif`, { type: "image/tiff" }) },
        summary: { description: "FWHM summary (CSV)", file: textFile(psfSummaryCsv(result.summary), `${stem}_psf_summary.csv`, "text/csv") },
        beads: { description: "Beads (CSV)", file: textFile(beadsCsv(result.beads, spacing), `${stem}_beads.csv`, "text/csv") },
        profiles: { description: "Profiles and fits (CSV)", file: textFile(profilesCsv(result.beads, spacing), `${stem}_profiles.csv`, "text/csv") },
        provenance: { description: "Report (JSON)", file: textFile(reportJson(record, beadRecords(result.beads)), `${stem}_psf_report.json`, "application/json") },
      };
      log.log(`Beads: ${result.maximaCount} maxima above prominence ${result.prominence.toFixed(1)}; ${result.summary.measured} measured, ${result.summary.used} used`, "info", "analysis");
      log.log(`FWHM (mean ± SD, µm): x ${formatNumber(result.summary.x.mean)} ± ${formatNumber(result.summary.x.sd)}, y ${formatNumber(result.summary.y.mean)} ± ${formatNumber(result.summary.y.sd)}, z ${formatNumber(result.summary.z.mean)} ± ${formatNumber(result.summary.z.sd)}`, "info", "analysis");
    } else {
      const field = await callWithStack({ type: "field", dims: { width, height, dtype }, options: { blur: settings.blur, step: settings.step, referenceZone: settings.referenceZone, saturation } }, { signal: current });
      current.throwIfAborted();
      const { zones, profiles: _profiles, smoothed: _smoothed, ...summary } = field;
      const record = provenance({ input: input.file, settings, dims: input.dims, extra: { metrics: { uniformity: field.uniformity, fieldUniformity: field.fieldUniformity, centeringAccuracy: field.centeringAccuracy } } });
      next = { analysis: "field", settings, field, record };
      next.overlay = displayNifti("zones.nii", zoneLabels(zones, settings.step), { ...input.dims, spacing: inputDisplay().spacing, window: [0, Math.round(100 / settings.step) + 1] });
      next.files = {
        overlay: { description: `Iso-intensity zones · ${settings.step} % steps`, file: new File([writeTiffStack({ width, height, data: zones })], `${stem}_zones.tif`, { type: "image/tiff" }) },
        metrics: { description: "Field metrics (CSV)", file: textFile(fieldMetricsCsv(field), `${stem}_field_metrics.csv`, "text/csv") },
        points: { description: "Reference points (CSV)", file: textFile(fieldPointsCsv(field), `${stem}_field_points.csv`, "text/csv") },
        profiles: { description: "Profiles (CSV)", file: textFile(fieldProfilesCsv(field), `${stem}_field_profiles.csv`, "text/csv") },
        provenance: { description: "Report (JSON)", file: textFile(reportJson(record, summary), `${stem}_field_report.json`, "application/json") },
      };
      log.log(`Field: uniformity ${formatNumber(field.uniformity, 2)} %, field uniformity ${formatNumber(field.fieldUniformity, 2)} %, centering accuracy ${formatNumber(field.centeringAccuracy, 2)} %`, "info", "analysis");
    }
    next.id = ++runCount;
    run = next;
    results.render(run.files);
    $("report").replaceChildren(...(run.analysis === "psf" ? buildPsfReportNodes(run) : buildFieldReportNodes(run)));
    $("outputSection").open = true;
    await show("overlay");
    current.throwIfAborted();
    const seconds = (performance.now() - started) / 1000;
    technical(`${ANALYSES[settings.analysis]} took ${seconds.toFixed(2)} s`);
    const done = run.analysis === "psf" ? `Quality control complete · ${run.summary.used} beads used` : `Quality control complete · uniformity ${formatNumber(run.field.uniformity, 1)} %`;
    progress.end(done);
    status(done);
    return { artifacts: Object.entries(run.files).map(([role, { file }]) => ({ role, file })), provenance: run.record };
  } catch (error) {
    run = null;
    results.render();
    progress.reset();
    throw error;
  } finally {
    finish(operation);
  }
}

updateAnalysisFields();

function settingsOrReport() {
  try {
    return readSettings(formValues());
  } catch (error) {
    report(error);
    return null;
  }
}

$("runButton").addEventListener("click", () => {
  const settings = settingsOrReport();
  if (settings) void runQc(undefined, settings).catch(report);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    "run-qc": async ({ inputs, parameters, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal);
      const settings = readSettings({ ...formValues(), ...parameters });
      showSettings(settings, parameters);
      return runQc(signal, settings);
    },
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results, run: () => run });
