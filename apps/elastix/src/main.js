import "./pipelines.js";
import examples from "../examples.json";
import templateCatalogue from "../../../registry/templates.json";
import NiiVue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import { createWebWorker } from "itk-wasm";
import { defaultParameterMap, elastix } from "@itk-wasm/elastix";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { bindFileDrop, createConsole, createInfoDialog, createViewerToolbar } from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { createRegistrationWorkspace } from "@neurodesk/registration/workspace";
import { APP } from "./config.js";
import {
  abortable,
  readCustomParameters,
  readNiftiFile,
  readSource,
  resetIo,
  writeImageFile,
  writeOmeZarrFile,
  writeOmeTiffFile,
  writeTransformFile,
  writeTransformOmeZarrFile,
  writeTransformParameterFiles,
} from "./io.js";
import { assertCompatiblePair, classifySource } from "@neurodesk/elastix/sources";
import { METHOD_LABELS, parameterFileNames, presetSettings, sortParameterFiles, stageNames } from "@neurodesk/elastix/parameter-maps";
import { hdf5Writable, omeTiffIssue, outputNames } from "@neurodesk/elastix/outputs";
import { createRegistrationRunner } from "./registration.js";

const $ = (id) => document.getElementById(id);
const urlInputs = { fixed: $("fixedUrl"), moving: $("movingUrl") };
let customParameters = null;
let output = null;

// A candidate is a NIfTI file (one per DICOM series), a template file or an
// already-read source. Opening reads it once and keeps the source on it.
async function readCandidates(files, { signal }) {
  if (["nifti", "dicom"].includes(classifySource(files))) {
    const images = await abortable(readImageFiles(files), signal);
    return images.map((file) => ({ name: file.name, file }));
  }
  const source = await abortable(readSource(files, { signal }), signal);
  return [{ name: source.name, source }];
}

const registration = createRegistrationRunner({
  elastix,
  defaultParameterMap,
  createWebWorker: () => createWebWorker(null),
});

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "elastix",
  subtitle: "Rigid, affine and B-spline image registration",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const ws = createRegistrationWorkspace({
  appId: APP.id,
  title: "elastix",
  mountWorkspace: false,
  examples,
  templateCatalogue,
  createViewer: () => new NiiVue({ backend: "webgl2", isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] }),
  enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER },
  outputPane: { id: "registered", label: "Registered", canvas: "glRegistered" },
  meshXRay: undefined,
  showMmUnit: false,
  abortableTasks: true,
  onAbortTask: resetIo,
  createToolbar: ({ contrast, views }) => createViewerToolbar({
    contrast,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
    views,
  }),
  log: createConsole({ id: "technicalLog", resizable: true }),
  info: createInfoDialog({ id: "infoDialog" }),
  readyMessage: "Drag and drop files",
  onBusyChange: ({ disabled }) => {
    for (const input of Object.values(urlInputs)) input.disabled = disabled;
    $("urlButton").disabled = disabled;
    $("parameterInput").disabled = disabled;
    $("parameterClear").disabled = disabled;
    for (const id of ["method", "resolutions", "gridSpacing"]) $(id).disabled = disabled || Boolean(customParameters);
  },
  onClearOutput: () => {
    output = null;
    $("omeTiffNote").hidden = true;
  },
  read: readCandidates,
  open: async (slot, candidate, { signal, viewerGroup, log }) => {
    candidate.source ??= await abortable(readNiftiFile(candidate.file), signal);
    const { source } = candidate;
    await viewerGroup.loadPane(slot, [{ url: source.displayFile, name: source.displayFile.name }], { signal });
    if (slot === "fixed") ws.applyLayout(source.image.imageType.dimension === 2 ? "axial" : "multiplanar");
    log.log(`${slot} image: ${source.name} · ${source.note}`);
    const dims = Array.from(source.image.size);
    return {
      name: source.name,
      dims,
      spacingMm: Array.from(source.image.spacing),
      dimensionality: source.image.imageType.dimension,
      // The summary already shows the registered size; keep only what the note adds.
      note: source.note.replace(`${dims.join("×")} `, ""),
    };
  },
  onPairChange: ({ slot, [slot]: state }, { complete }) => {
    if (state) complete(`${state.image.name} loaded as the ${slot} image.`);
  },
  onDownload: (stage) => void ws.runTask(
    `Preparing ${output?.rows[stage]?.description ?? "download"}…`,
    (signal) => download(stage, signal),
  ),
  onPageHide: () => {
    registration.cancel();
    resetIo();
  },
  convertDicom: runDcm2niix,
  automationRegister: async ({ inputs, parameters, signal, progress: report }, { pair, perform }) =>
    perform("Registering images…", async (stepSignal) => {
      await pair.loadWithin("fixed", inputs.fixed, stepSignal);
      await pair.loadWithin("moving", inputs.moving, stepSignal);
      $("method").value = parameters.method;
      $("resolutions").value = String(parameters.resolutions);
      $("gridSpacing").value = String(parameters.gridSpacing);
      const provenance = await register({ ...parameters, signal: stepSignal, report });
      const files = output.files;
      if (output.rows.transform) files.transform = await abortable(writeTransformFile(output.transform, output.names.transform), stepSignal);
      const parameterFiles = await writeParameters(stepSignal);
      return {
        artifacts: [
          { role: "registered", file: files.nifti },
          ...(files.transform ? [{ role: "transform", file: files.transform }] : []),
          ...parameterFiles.map((file) => ({ role: "parameters", file })),
        ],
        provenance: { algorithm: "elastix", implementation: "@itk-wasm/elastix 2.1.0", ...provenance },
      };
    }, { signal }),
});

$("urlButton").onclick = () => {
  ws.pair.exampleControl?.reset();
  void ws.runTask("Opening image URLs…", async (signal) => {
    const urls = Object.entries(urlInputs).filter(([, input]) => input.value.trim());
    if (!urls.length) throw new Error("Enter a fixed or moving image URL.");
    for (const [name, input] of urls) {
      const url = input.value.trim();
      if (!/^https?:\/\//i.test(url)) throw new Error(`The ${name} URL must start with https:// or http://.`);
      ws.progress.setText(`Opening the ${name} image URL…`);
      const source = await abortable(readSource(url, { signal }), signal);
      await ws.pair.useWithin(name, { name: source.name, source }, signal);
    }
    ws.complete(`Opened ${urls.map(([name]) => name).join(" and ")} image URL${urls.length > 1 ? "s" : ""}.`);
  });
};

function showParameters() {
  const parameterInfo = $("parameterInfo");
  parameterInfo.hidden = !customParameters;
  $("parameterClear").hidden = !customParameters;
  $("parameterDropZone").classList.toggle("has-files", Boolean(customParameters));
  if (customParameters) {
    parameterInfo.textContent = `${customParameters.files.length} parameter file${customParameters.files.length > 1 ? "s" : ""} · ${stageNames(customParameters.parameterObject).join(" → ")}`;
  }
  ws.setBusy(ws.isBusy());
}

async function loadParameterFiles(filesPromise) {
  await ws.runTask("Reading elastix parameter files…", async (signal) => {
    const files = sortParameterFiles(await filesPromise);
    const parameterObject = await abortable(readCustomParameters(files), signal);
    if (!parameterObject.length) throw new Error("The parameter files hold no parameter maps.");
    customParameters = { files, parameterObject };
    await ws.clearOutput();
    showParameters();
    ws.complete(`Registering with ${files.length} parameter file${files.length > 1 ? "s" : ""} instead of the method preset.`);
  });
}

$("parameterInput").onchange = () => {
  const files = Array.from($("parameterInput").files);
  $("parameterInput").value = "";
  if (files.length) void loadParameterFiles(Promise.resolve(files));
};
bindFileDrop($("parameterDropZone"), (files) => void loadParameterFiles(files));
$("parameterClear").onclick = () => {
  customParameters = null;
  showParameters();
  void ws.clearOutput();
  ws.status(`Registering with the ${METHOD_LABELS[$("method").value]} preset.`);
};
for (const id of ["method", "resolutions", "gridSpacing"]) $(id).onchange = () => void ws.clearOutput();

function resultRows(nifti, names, parameterNames, hdf5, tiff) {
  return {
    registered: { description: "Registered NIfTI", file: nifti },
    omeZarr: { description: "Registered OME-Zarr", file: names.omeZarr, viewable: false },
    ...(tiff ? { omeTiff: { description: "Registered OME-TIFF", file: names.omeTiff, viewable: false } } : {}),
    ...(hdf5 ? { transform: { description: "Transform (ITK HDF5)", file: names.transform, viewable: false } } : {}),
    transformOmeZarr: { description: "Transform (OME-Zarr)", file: names.transformOmeZarr, viewable: false },
    ...Object.fromEntries(parameterNames.map((name, index) => [`parameters${index}`, {
      description: `TransformParameters.${index}.toml`,
      file: name,
      viewable: false,
    }])),
  };
}

async function writeParameters(signal) {
  output.files.parameters ??= await abortable(writeTransformParameterFiles(output.transformParameterObject, output.names.stem), signal);
  return output.files.parameters;
}

async function outputFile(stage, signal) {
  const { files, names } = output;
  if (stage === "registered") return files.nifti;
  if (stage === "omeZarr") return (files.omeZarr ??= await abortable(writeOmeZarrFile(output.result, names.omeZarr), signal));
  if (stage === "omeTiff") return (files.omeTiff ??= await abortable(writeOmeTiffFile(output.result, output.spatialUnits, names.omeTiff, { signal, tiffMetadata: output.tiffMetadata }), signal));
  if (stage === "transform") return (files.transform ??= await abortable(writeTransformFile(output.transform, names.transform), signal));
  if (stage === "transformOmeZarr") {
    return (files.transformOmeZarr ??= await abortable(writeTransformOmeZarrFile(output, names.transformOmeZarr), signal));
  }
  return (await writeParameters(signal))[Number(stage.replace("parameters", ""))];
}

async function download(stage, signal) {
  if (!output) throw new Error("Register the images first.");
  const file = await outputFile(stage, signal);
  downloadFile(file);
  ws.complete(`Downloaded ${file.name}`);
}

async function register({
  method = $("method").value,
  resolutions = $("resolutions").value,
  gridSpacing = $("gridSpacing").value,
  signal,
  report = () => {},
} = {}) {
  const moving = ws.pair.moving?.candidate.source;
  const fixed = ws.pair.fixed?.candidate.source;
  if (!moving || !fixed) throw new Error("Choose both fixed and moving images.");
  assertCompatiblePair(fixed.image, moving.image);
  const settings = customParameters ? null : presetSettings({ method, resolutions, gridSpacing });
  await ws.clearOutput();
  const started = performance.now();
  const phase = (message) => {
    ws.progress.setText(message);
    ws.log.log(message);
    report({ message });
  };
  const run = await registration.run({
    fixed: fixed.image,
    moving: moving.image,
    settings,
    parameterObject: customParameters?.parameterObject,
    onPhase: phase,
    signal,
  });
  phase("Writing the registered image");
  const names = outputNames(moving.name);
  const nifti = await abortable(writeImageFile(run.result, names.nifti), signal);
  const parameterNames = parameterFileNames(names.stem, run.transformParameterObject.length);
  const tiffIssue = omeTiffIssue(run.result, fixed.spatialUnits, fixed.tiffMetadata);
  const rows = resultRows(nifti, names, parameterNames, hdf5Writable(run.transform), !tiffIssue);
  output = { ...run, fixed: fixed.image, moving: moving.image, spatialUnits: fixed.spatialUnits, tiffMetadata: fixed.tiffMetadata, names, rows, files: { nifti } };
  await ws.showOutput({ file: nifti, rows });
  signal?.throwIfAborted();
  $("omeTiffNote").textContent = tiffIssue ?? "";
  $("omeTiffNote").hidden = !tiffIssue;
  const elapsedMs = performance.now() - started;
  ws.complete(`Registration complete in ${(elapsedMs / 1000).toFixed(1)} s`);
  return {
    stages: stageNames(run.parameterObject),
    numberOfResolutions: settings?.numberOfResolutions ?? null,
    finalGridSpacing: settings?.method === "bspline" ? settings.finalGridSpacing : null,
    parameterSource: customParameters ? "parameter files" : `${METHOD_LABELS[settings.method]} preset`,
    elapsedMs,
  };
}

$("runButton").onclick = () => void ws.runTask("Starting registration…", (signal) => register({ signal }), "Registration cancelled. Your images are unchanged.");

export default ws.exports;
