// OME-Zarr Converter: a microscopy image to a multiscale OME-Zarr (NGFF 0.4 or 0.5). Reading,
// the pyramid and the writer are @neurodesk/omezarr-convert; this file is the interface, the
// archive or folder the chunks go to, and the preview read back from what was written.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  bindInfoTooltips,
  createConsole,
  createInfoDialog,
  createViewerToolbar,
  renderInfoIcon,
} from "@neurodesk/webapp-components/ui";
import { formatBytes } from "@neurodesk/webapp-components/file-io/input-limits";
import { getSharedLocalMounts, requestHandlePermission } from "@neurodesk/webapp-components/local-mounts";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { archiveName, conversionPlan, openSource, withMetadata, writeOmeZarr, zipStore } from "@neurodesk/omezarr-convert";
import { mapStore, openImage, openLevel, readVolume } from "@neurodesk/omezarr-convert/readback";
import { ARRAY_TYPES } from "@neurodesk/omezarr-convert/pyramid";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
} from "@neurodesk/microscopy-core/workspace";
import { ARCHIVE_MAX_BYTES, APP, archiveRefusal, conversionReport, describeSource, displayUnit, formSettings, metadataOverrides, noteLine, outputStem } from "./config.js";
import { channelColormap, channelNifti, displayGeometry, previewLevel, readSourcePreview, trueMicrometres, voxelMillimetres } from "./preview.js";
import { directoryStore } from "./directory-store.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const DEFAULT_EMPTY_STATE = $("emptyState").textContent;

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};
const viewer = new NiiVue({ isDragDropEnabled: false });
let geometry = null;
let activeView = null;
let input = null;
let output = null;
let metadataEdited = false;
let pickingFolder = false;

const toolbar = createViewerToolbar({
  views: [
    { id: "multiplanar", label: "3-Plane", active: true },
    { id: "axial", label: "XY" },
    { id: "coronal", label: "XZ" },
    { id: "sagittal", label: "YZ" },
    { id: "render", label: "3D" },
  ],
  contrast: viewer,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
const log = createConsole({ id: "technicalLog", resizable: true });
const info = createInfoDialog();

const nv = createNiivueController({
  viewer,
  toolbar,
  sliceTypes: SLICE_TYPES,
  initialLayout: SLICE_TYPE.MULTIPLANAR,
  formatLocation: ({ detail }) => {
    if (!geometry) return null;
    const perUnit = geometry.units === "µm" ? 1 : 1e-3;
    const position = trueMicrometres(detail.mm, geometry).map((value) => (value * perUnit).toPrecision(4)).join(", ");
    const values = detail.values.map((value, c) => `${geometry.labels[c] ?? ""} ${Number(value.value?.toPrecision?.(5) ?? value.value)}`.trim());
    return `${position} ${geometry.units} · ${values.join(" · ")}`;
  },
});

const FORM_IDS = ["imageInput", "ngffVersion", "method", "sizeX", "sizeY", "sizeZ", "sizeUnit", "chunkSize", "compression", "destination", "mountedFolderSelect"];

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Microscopy images to OME-Zarr",
  controlsContract: { privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "Microscopy images to OME-Zarr",
  toolbar,
  log,
  info,
  aboutBtnId: null,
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
    onView: () => {
      if (output) void showOutput(output).catch((error) => status(error.message, true));
    },
  },
  setBusy: (busy) => {
    for (const id of FORM_IDS) $(id).disabled = busy || (id === "mountedFolderSelect" && pickingFolder);
    for (const field of $("channelNames").querySelectorAll("input")) field.disabled = busy;
    $("runButton").disabled = busy || !input;
  },
  primaryInputId: "imageInput",
  dropZoneId: "dropZone",
  onPrimaryFiles: (files) => loadFiles(files),
});
const { progress, results, status, report, begin, finish } = shell;

const localMounts = getSharedLocalMounts(window);
const hasDirPicker = typeof window.showDirectoryPicker === "function";
if (hasDirPicker) $("destinationField").hidden = false;

const FOLDER_PLACEHOLDER = "";
const FOLDER_PICKED = "__picked__";
const FOLDER_PICK_NEW = "__pick__";
let pickedFolderHandle = null;
let lastFolderChoice = FOLDER_PLACEHOLDER;

function syncMountedFolderOptions(preferredChoice) {
  const select = $("mountedFolderSelect");
  const prev = preferredChoice ?? (select.value !== FOLDER_PICK_NEW ? select.value : lastFolderChoice);
  const fsaEntries = localMounts.entries().filter((entry) => entry.kind === "fsa");
  select.replaceChildren();
  if (fsaEntries.length === 0 && !pickedFolderHandle) {
    const placeholder = new Option("Select a folder…", FOLDER_PLACEHOLDER);
    placeholder.hidden = true;
    select.append(placeholder);
  }
  for (const entry of fsaEntries) {
    const key = entry.state === "mounted" ? `alias:${entry.alias}` : `saved:${entry.savedId}`;
    const suffix = entry.state === "mounted" ? "" : " (reconnect on run)";
    select.append(new Option(`${entry.label}${suffix}`, key));
  }
  if (pickedFolderHandle) {
    select.append(new Option(pickedFolderHandle.name || "Selected folder", FOLDER_PICKED));
  }
  select.append(new Option("Choose folder…", FOLDER_PICK_NEW));
  const has = (value) => [...select.options].some((option) => option.value === value);
  if (prev && prev !== FOLDER_PICK_NEW && has(prev)) {
    select.value = prev;
  } else if (pickedFolderHandle) {
    select.value = FOLDER_PICKED;
  } else if (fsaEntries.length > 0) {
    select.selectedIndex = 0;
  } else {
    select.value = FOLDER_PLACEHOLDER;
  }
  lastFolderChoice = select.value;
  $("mountedFolderField").hidden = !hasDirPicker || $("destination").value !== "folder";
}

localMounts.onChange(() => {
  if (!pickingFolder) syncMountedFolderOptions();
});
$("destination").addEventListener("change", () => {
  if (!pickingFolder) syncMountedFolderOptions();
  if ($("destination").value === "folder") {
    void localMounts.restore().then(() => {
      if (!pickingFolder) syncMountedFolderOptions();
    }).catch(() => {});
  }
});
$("mountedFolderSelect").addEventListener("change", async () => {
  const select = $("mountedFolderSelect");
  if (select.disabled || shell.busy || pickingFolder) return;
  if (select.value !== FOLDER_PICK_NEW) {
    lastFolderChoice = select.value;
    return;
  }
  const revertTo = lastFolderChoice;
  pickingFolder = true;
  select.disabled = true;
  try {
    // Open the readwrite picker synchronously inside the select change gesture.
    const handle = await window.showDirectoryPicker({ id: "omezarr-convert", mode: "readwrite" });
    pickedFolderHandle = handle;
    syncMountedFolderOptions(FOLDER_PICKED);
  } catch (error) {
    syncMountedFolderOptions(revertTo);
    if (error?.name !== "AbortError") report(error);
  } finally {
    pickingFolder = false;
    select.disabled = shell.busy;
  }
});
syncMountedFolderOptions();

function showNotes(notes) {
  const line = noteLine(notes);
  const element = $("fileNotes");
  element.hidden = !line;
  element.replaceChildren();
  if (!line) return;
  const text = document.createElement("span");
  text.textContent = line.text;
  element.append(text, renderInfoIcon(line.detail, { label: "What the conversion changes" }));
  bindInfoTooltips(element);
}

function clearOutput() {
  shell.clearOutputs(() => { output = null; });
}

// Voxel sizes are shown in one unit; the file's own sizes and units stay unless the user edits them.
function showMetadata(source) {
  const unit = displayUnit(source);
  $("sizeUnit").value = unit.name;
  for (const axis of ["x", "y", "z"]) $(`size${axis.toUpperCase()}`).value = unit.values[axis] ?? "";
  metadataEdited = false;
  const names = $("channelNames");
  names.replaceChildren();
  source.channels.forEach((channel, index) => {
    const field = document.createElement("div");
    field.className = "nd-field";
    const label = document.createElement("label");
    label.htmlFor = `channelName${index}`;
    label.textContent = `Channel ${index + 1} name`;
    const text = document.createElement("input");
    text.id = `channelName${index}`;
    text.type = "text";
    text.value = channel.label ?? "";
    text.placeholder = `Channel ${index}`;
    field.append(label, text);
    names.append(field);
  });
  if (!unit.complete) $("metadataSettings").open = true;
}

for (const id of ["sizeX", "sizeY", "sizeZ", "sizeUnit"]) $(id).addEventListener("input", () => { metadataEdited = true; });

async function exampleAttribution(files) {
  if (files.length !== 1) return null;
  const [file] = files;
  for (const example of examples) {
    const pinned = example.files.find(({ name, bytes }) => name === file.name && bytes === file.size);
    if (!pinned || !example.attribution) continue;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    if (Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") === pinned.sha256) return example.attribution;
  }
  return null;
}

async function loadFiles(filesPromise, signal) {
  const operation = begin("Reading image…", signal, { kind: "loading" });
  const current = operation.signal;
  try {
    const files = await filesPromise;
    const source = await openSource(files, { signal: current });
    current.throwIfAborted();
    const attribution = await exampleAttribution(files);
    current.throwIfAborted();
    await showSource(source, current);
    current.throwIfAborted();
    input = { source, files, attribution };
    clearOutput();
    showMetadata(source);
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = describeSource(source, files);
    showNotes(source.notes);
    $("dropZone").classList.add("has-files");
    log.log(`${source.format}: ${describeSource(source, files)}`, "info");
    for (const { detail } of source.notes) log.log(detail, "warning");
    progress.setProgress(0);
    status(`${files.length === 1 ? files[0].name : `${files.length} files`} loaded`);
  } finally {
    finish(operation);
  }
}

function settingsFromForm() {
  return formSettings({
    version: $("ngffVersion").value,
    method: $("method").value,
    chunk: Number($("chunkSize").value),
    compressionLevel: $("compression").valueAsNumber,
    destination: $("destination").value,
  });
}

function metadataFromForm() {
  return metadataOverrides({
    edited: metadataEdited,
    sizes: { x: $("sizeX").value, y: $("sizeY").value, z: $("sizeZ").value },
    unit: $("sizeUnit").value,
    labels: [...$("channelNames").querySelectorAll("input")].map((field) => field.value),
  });
}

async function restoreActiveView() {
  if (activeView?.kind === "volumes") {
    await nv.ready();
    await viewer.loadVolumes(activeView.volumes);
    geometry = activeView.geometry;
    $("location").textContent = "";
    nv.syncDimensionViews(activeView.is3d);
    viewer.sliceType = nv.layout;
    viewer.crosshairWidth = activeView.is3d ? 1 : 0;
    $("emptyState").hidden = true;
    return;
  }
  if (nv.attached) await viewer.removeAllVolumes();
  geometry = null;
  $("location").textContent = "";
  $("emptyState").hidden = false;
  $("emptyState").textContent = activeView?.message ?? DEFAULT_EMPTY_STATE;
}

async function showChannels(shape, spacing, channels, units, signal, { restoreOnAbort = false } = {}) {
  const display = displayGeometry(shape, spacing);
  const volumes = channels.map(({ data, label, color, inverted, range: [low, high] }, c) => ({
    url: channelNifti(data, shape, display.spacing, `${label}.nii`),
    name: label,
    colormap: channels.length === 1 ? "gray" : channelColormap(color),
    calMin: c === 0 ? low : low + (high - low) * 0.02,
    calMax: high > low ? high : low + 1,
    opacity: c === 0 ? 1 : 0.8,
    isColormapInverted: inverted === true,
  }));
  signal?.throwIfAborted();
  await nv.ready();
  signal?.throwIfAborted();
  await viewer.loadVolumes(volumes);
  if (signal?.aborted) {
    if (restoreOnAbort) await restoreActiveView().catch(() => {});
    else if (nv.attached) await viewer.removeAllVolumes().catch(() => {});
    signal.throwIfAborted();
  }
  const is3d = shape[0] > 1;
  geometry = { ...display, units, labels: channels.map(({ label }) => label) };
  $("location").textContent = "";
  nv.syncDimensionViews(is3d);
  viewer.sliceType = nv.layout;
  viewer.crosshairWidth = is3d ? 1 : 0;
  $("emptyState").hidden = true;
  activeView = { kind: "volumes", volumes, geometry, is3d };
}

async function showNoPreview(message, signal, { restoreOnAbort = false } = {}) {
  signal?.throwIfAborted();
  if (nv.attached) await viewer.removeAllVolumes();
  if (signal?.aborted) {
    if (restoreOnAbort) await restoreActiveView().catch(() => {});
    signal.throwIfAborted();
  }
  geometry = null;
  $("location").textContent = "";
  $("emptyState").hidden = false;
  $("emptyState").textContent = message;
  activeView = { kind: "empty", message };
}

async function showSource(source, signal) {
  const preview = await readSourcePreview(source, { signal, onPlane: (fraction) => progress.setProgress(fraction, "Reading image for the preview…") });
  signal?.throwIfAborted();
  if (!preview) {
    await showNoPreview("Too large to preview before conversion; convert to view the pyramid.", signal, { restoreOnAbort: true });
    return;
  }
  const channels = source.channels.map((channel, c) => ({ data: preview.volumes[c].data, label: channel.label ?? `Channel ${c}`, color: channel.color, inverted: channel.inverted, range: preview.volumes[c].range }));
  await showChannels(preview.shape, preview.spacing, channels, source.units.x ? "µm" : "(no unit)", signal, { restoreOnAbort: true });
  log.log(`Viewing the input${preview.stride > 1 ? `, every ${preview.stride}th pixel in Y and X` : ""}`, "info");
}

async function showOutput({ store, version }, signal) {
  const image = await openImage(store);
  signal?.throwIfAborted();
  const plan = await Promise.all(image.multiscales.datasets.map((_, level) => openLevel(image, level)));
  signal?.throwIfAborted();
  const level = previewLevel(plan.map((array) => array.shape), ARRAY_TYPES[plan[0].dtype]?.BYTES_PER_ELEMENT ?? 8);
  if (level < 0) {
    await showNoPreview("The OME-Zarr was written; even its smallest level is too large to preview here.", signal);
    log.log("No preview: every level of the output is above the 1 GB preview limit", "info");
    return;
  }
  const array = plan[level];
  const [, count, depth, height, width] = array.shape;
  const spacing = voxelMillimetres(image.multiscales.axes, image.multiscales.datasets[level].coordinateTransformations[0].scale);
  const channels = [];
  for (let c = 0; c < count; c += 1) {
    signal?.throwIfAborted();
    const { label, color, window, inverted } = image.omero.channels[c];
    channels.push({ data: await readVolume(array, 0, c), label, color, inverted, range: [window.start, window.end] });
  }
  const unit = image.multiscales.axes.find(({ name }) => name === "x")?.unit;
  await showChannels([depth, height, width], spacing, channels, unit ? "µm" : "(no unit)", signal);
  log.log(`Viewing level ${level} (${height} × ${width} × ${depth}) of the ${version === "0.5" ? ".ozx" : "Zarr v2"} output, read back from what was written`, "info");
}

async function convert(signal, settings = settingsFromForm(), overrides = metadataFromForm(), folderTarget = null) {
  if (!input) throw new Error("Load an image before converting it.");
  const source = withMetadata(input.source, overrides);
  const folder = folderTarget?.handle ?? folderTarget;
  const refusal = folder ? null : archiveRefusal(source, settings);
  if (refusal) throw new Error(refusal);
  const operation = begin(`Converting ${source.name}…`, signal, { cancellable: true });
  const current = operation.signal;
  clearOutput();
  let store = null;
  let lease = null;
  try {
    const stem = outputStem(source);
    const map = new Map();
    if (folder) {
      lease = await localMounts.acquireExportLease(folder, {
        alias: folderTarget?.alias,
        expectedMountId: folderTarget?.mountId,
        savedId: folderTarget?.savedId,
        signal: current,
        onWait: () => progress.setProgress(0, "Waiting for another tab to finish writing…"),
      });
    }
    store = lease ? await directoryStore(lease.handle, `${stem}.ome.zarr`) : { set: (key, value) => map.set(key, value), get: async (key) => map.get(key.replace(/^\//, "")) };
    const plan = conversionPlan(source.shape, settings);
    log.log(`OME-Zarr ${settings.version}, ${settings.method} pyramid of ${plan.length} levels (${plan.map(({ shape }) => `${shape[3]} × ${shape[4]}`).join(", ")}), chunks ${settings.chunk} px, compression ${settings.compressionLevel}`, "info");
    const started = performance.now();
    const written = await writeOmeZarr(source, store, settings, {
      signal: current,
      maxBytes: folder ? Infinity : ARCHIVE_MAX_BYTES,
      onProgress: (fraction, { t, z }) => progress.setProgress(fraction, `Converting… plane ${z + 1} of ${source.shape.z}${source.shape.t > 1 ? `, time ${t + 1}` : ""}`),
    });
    const seconds = (performance.now() - started) / 1000;
    const reportRecord = conversionReport({ source, files: input.files.map((file) => file.name), settings, written, seconds, attribution: input.attribution });
    const reportFile = new File([JSON.stringify(reportRecord, null, 2)], `${stem}.conversion.json`, { type: "application/json" });
    const rows = {};
    let archive = null;
    if (!folder) {
      progress.setProgress(1, "Building the archive…");
      archive = new File([await zipStore(map, settings.version, { signal: current })], archiveName(stem, settings.version), { type: "application/zip" });
      rows.archive = { description: `OME-Zarr ${settings.version} · ${plan.length} level${plan.length === 1 ? "" : "s"} · ${formatBytes(archive.size)}`, file: archive };
    }
    rows.report = { description: "Conversion report", file: reportFile, viewable: false };
    output = { store: folder ? store : mapStore(map), version: settings.version, archive, report: reportFile, folder: folder ? `${stem}.ome.zarr` : null };
    results.render(rows);
    $("outputSection").open = true;
    log.log(`Wrote ${written.chunksWritten} chunks (${formatBytes(written.bytesWritten)}) in ${seconds.toFixed(1)} s${folder ? ` to ${folder.name}/${stem}.ome.zarr` : ""}`, "info");
    if (folder) {
      if (pickedFolderHandle === folder) pickedFolderHandle = null;
      await localMounts.mountHandle(folder, { remember: false }).catch(() => {});
    }
    lease?.release();
    lease = null;
    try {
      await showOutput(output, current);
    } catch (error) {
      const cancelled = error.name === "AbortError";
      log.log(`The written OME-Zarr was not previewed: ${cancelled ? "cancelled" : error.message}`, cancelled ? "info" : "error");
      await showNoPreview(`The OME-Zarr was written; its preview was ${cancelled ? "cancelled" : "not possible"}.`).catch(() => {});
    }
    const done = folder ? `Saved to ${folder.name}/${stem}.ome.zarr` : "OME-Zarr ready";
    progress.end(done);
    status(done);
    return {
      artifacts: [...(archive ? [{ role: "archive", file: archive }] : []), { role: "summary", file: reportFile }],
      provenance: reportRecord,
    };
  } catch (error) {
    clearOutput();
    if (folder && store?.discard) {
      await store.discard().catch((cleanup) => log.log(`Could not remove ${folder.name}/${store.name}: ${cleanup.message}`, "error"));
    }
    progress.reset();
    throw error;
  } finally {
    lease?.release();
    finish(operation);
  }
}

$("runButton").addEventListener("click", async () => {
  let settings;
  let overrides;
  try {
    settings = settingsFromForm();
    overrides = metadataFromForm();
  } catch (error) {
    $(error.field === "metadata" ? "metadataSettings" : "advancedSettings").open = true;
    report(error);
    return;
  }
  let folderTarget = null;
  if (settings.destination === "folder") {
    try {
      const choice = $("mountedFolderSelect").value;
      if (choice === FOLDER_PICKED && pickedFolderHandle) {
        await requestHandlePermission(pickedFolderHandle, "readwrite", pickedFolderHandle.name || "folder");
        folderTarget = { handle: pickedFolderHandle };
      } else if (choice.startsWith("alias:")) {
        folderTarget = await localMounts.requestWriteHandle(choice.slice("alias:".length));
      } else if (choice.startsWith("saved:")) {
        folderTarget = await localMounts.requestWriteHandle(choice.slice("saved:".length));
      } else {
        const handle = await window.showDirectoryPicker({ id: "omezarr-convert", mode: "readwrite" });
        pickedFolderHandle = handle;
        syncMountedFolderOptions(FOLDER_PICKED);
        folderTarget = { handle };
      }
    } catch (error) {
      report(error.name === "AbortError" ? new Error("No folder chosen") : error);
      return;
    }
  }
  void convert(undefined, settings, overrides, folderTarget).catch(report);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    convert: async ({ inputs, parameters, signal }) => {
      const settings = formSettings({ ...parameters, destination: "archive" });
      await loadFiles(Promise.resolve(inputs.image), signal);
      $("ngffVersion").value = settings.version;
      $("method").value = settings.method;
      return convert(signal, settings, metadataFromForm());
    },
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results, output: () => output });
