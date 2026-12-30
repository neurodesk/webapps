/**
 * PyPET2BIDS Neurodesk webapp entry point.
 *
 * Converts PET DICOM series (via shared `@neurodesk/runtime-support/dcm2niix-client`)
 * and Siemens ECAT 7 `.v`/`.v.gz` volumes (via terminable Web Worker) plus optional
 * blood radioactivity files into PET-BIDS NIfTI + JSON + downloadable ZIP bundles,
 * with interactive NiiVue 3D/4D visualization, strict examination isolation, and
 * BIDS schema/TAC reporting.
 */

import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  showFieldError,
  clearFieldError,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  extractDcm2niixWarnings,
  parseSidecarJsonText,
  runDcm2niix,
} from "@neurodesk/runtime-support/dcm2niix-client";
import { APP } from "./config.ts";
import examples from "../examples.json";
import {
  buildPetBidsZip,
  expandUploadedFiles,
  type ExpandedInputEntry,
} from "./core/bids-bundle.ts";
import {
  convertBloodInputs,
  type BloodConversionResult,
  type BloodInputFile,
} from "./core/blood.ts";
import { parseDicomHeader, type DicomPetHeader } from "./core/dicom-header.ts";
import { enrichDcm2niixPetSidecar } from "./core/dicom-pet-bids.ts";
import { isEcat7Bytes, type Ecat7Inspection } from "./core/ecat7.ts";
import {
  readNiftiVoxels,
  scrubNiftiBytes,
  summarizeDecodedPetNifti,
  type NiftiSummary,
} from "./core/nifti-stats.ts";
import {
  buildBidsPetStem,
  isValidClockTime,
  type SidecarValidationReport,
} from "./core/pet-metadata.ts";
import { renderPetReport } from "./report.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

// 1. Mount canonical imaging workspace shell
const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// 2. NiiVue viewer + toolbar
let nv: NiiVue | null = null;
let viewerReady: Promise<NiiVue> | null = null;
let activeView = "multiplanar";
let hasVolumeLoaded = false;
let currentFrameCount = 1;

function showReportTab(show: boolean): void {
  const reportEl = $("reportView");
  const canvasEl = $("gl1");
  const emptyEl = $("emptyState");
  const frameSlider = $<HTMLInputElement>("frameSlider");
  reportEl.hidden = !show;
  canvasEl.hidden = show;
  if (show) {
    emptyEl.hidden = true;
    frameSlider.hidden = true;
  } else {
    emptyEl.hidden = hasVolumeLoaded;
    frameSlider.hidden = !hasVolumeLoaded || currentFrameCount <= 1;
  }
}

const layouts: Record<string, (viewer: NiiVue) => void> = {
  multiplanar: (viewer) => {
    viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
  },
  axial: (viewer) => {
    viewer.sliceType = SLICE_TYPE.AXIAL;
  },
  coronal: (viewer) => {
    viewer.sliceType = SLICE_TYPE.CORONAL;
  },
  sagittal: (viewer) => {
    viewer.sliceType = SLICE_TYPE.SAGITTAL;
  },
  render: (viewer) => {
    viewer.sliceType = SLICE_TYPE.RENDER;
  },
};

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
    { id: "report", label: "PET-BIDS report" },
  ].map((view) => ({
    ...view,
    onClick: () => {
      activeView = view.id;
      toolbar.setActive(view.id);
      if (view.id === "report") {
        showReportTab(true);
      } else {
        showReportTab(false);
        if (nv && layouts[view.id]) {
          layouts[view.id](nv);
          nv.drawScene();
        }
      }
    },
  })),
});
$("viewer").prepend(toolbar);

async function ensureViewer(): Promise<NiiVue> {
  if (viewerReady) return viewerReady;
  viewerReady = (async () => {
    const viewer = new NiiVue({ isDragDropEnabled: false });
    await viewer.attachTo("gl1");
    toolbar.contrast?.attach(viewer);
    layouts.multiplanar(viewer);
    viewer.isLegendVisible = false;
    viewer.createExtensionContext().on("locationChange", (event: { detail?: { string?: string } }) => {
      const loc = event?.detail?.string;
      if (loc) {
        const frameSuffix =
          currentFrameCount > 1
            ? ` · Frame ${Number($<HTMLInputElement>("frameSlider").value) + 1}/${currentFrameCount}`
            : "";
        $("location").textContent = `${loc}${frameSuffix}`;
      }
    });
    nv = viewer;
    return viewer;
  })();
  return viewerReady;
}

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// 3. Domain types & state
interface PetDicomSeriesGroup {
  key: string;
  seriesInstanceUid?: string;
  label: string;
  entries: ExpandedInputEntry[];
  headers: DicomPetHeader[];
}

interface LoadedPetInput {
  kind: "dicom" | "ecat7";
  label: string;
  summaryText: string;
  dicomSeries: PetDicomSeriesGroup[];
  selectedSeriesKey?: string;
  ecatEntry?: ExpandedInputEntry;
}

interface ConversionSnapshot {
  pet: LoadedPetInput;
  selectedSeriesKey?: string;
  bloodFiles: BloodInputFile[];
  bloodRecording: "manual" | "automatic";
  bloodMetaboliteMethod?: string;
  bloodDispersionCorrected?: boolean;
  bloodMetaboliteRecovery?: boolean;
  subject: string;
  session: string;
  tracer: string;
  run: string;
  datasetName: string;
  omitIdentifiers: boolean;
  overrides: Record<string, unknown>;
}

interface ConversionOutputs {
  sourceKind: "dicom" | "ecat7";
  petStem: string;
  niftiFile: File;
  sidecarFile: File;
  sidecarJson: Record<string, unknown>;
  validation: SidecarValidationReport;
  niftiSummary: NiftiSummary;
  bloodResult: BloodConversionResult | null;
  bloodTsvFile: File | null;
  bloodJsonFile: File | null;
  zipFile: File;
  warnings: string[];
}

let loadedPet: LoadedPetInput | null = null;
let loadedBloodFiles: BloodInputFile[] = [];
let loadedMetadataFileOverrides: Record<string, unknown> = {};
let lastOutputs: ConversionOutputs | null = null;
let activeJob: AbortController | null = null;
let bloodReadGen = 0;
let metadataReadGen = 0;
let pendingBloodReads = 0;
let pendingMetadataReads = 0;
let bloodDispersionTouched = false;
let bloodRecoveryTouched = false;
let viewGen = 0;

function setStatus(message: string, error = false): void {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function syncControls(): void {
  const busy = activeJob !== null;
  const readingAux = pendingBloodReads > 0 || pendingMetadataReads > 0;
  $<HTMLInputElement>("imageInput").disabled = busy;
  $<HTMLInputElement>("metadataInput").disabled = busy;
  $<HTMLInputElement>("bloodInput").disabled = busy;
  $<HTMLSelectElement>("seriesSelect").disabled = busy;
  $<HTMLButtonElement>("clearBloodButton").disabled = busy || pendingBloodReads > 0;
  exampleControl.setDisabled(busy);
  $<HTMLButtonElement>("clearButton").disabled =
    busy ||
    (!loadedPet &&
      loadedBloodFiles.length === 0 &&
      Object.keys(loadedMetadataFileOverrides).length === 0 &&
      lastOutputs === null);
  $<HTMLButtonElement>("runButton").disabled = busy || readingAux || !loadedPet;
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage, entry) => {
    if (!entry) return;
    if (stage === "nifti") {
      activeView = "multiplanar";
      toolbar.setActive("multiplanar");
      showReportTab(false);
      results.setActive("nifti");
    } else if (stage === "sidecar" || stage === "bloodTsv") {
      activeView = "report";
      toolbar.setActive("report");
      showReportTab(true);
      results.setActive(stage);
    }
  },
  onDownload: (_stage, entry) => {
    if (entry?.file instanceof Blob) downloadFile(entry.file);
  },
});

function clearOutputsAndViewer(): void {
  viewGen += 1;
  lastOutputs = null;
  hasVolumeLoaded = false;
  currentFrameCount = 1;
  results.render();
  results.setActive(null);
  $<HTMLDetailsElement>("outputSection").open = false;
  $("reportView").hidden = true;
  $("reportView").replaceChildren();
  $("gl1").hidden = false;
  $("emptyState").hidden = false;
  $<HTMLInputElement>("frameSlider").hidden = true;
  $<HTMLInputElement>("frameSlider").value = "0";
  $("location").textContent = "";
  activeView = "multiplanar";
  toolbar.setActive("multiplanar");
  if (nv) {
    try {
      nv.removeAllVolumes();
      nv.drawScene();
    } catch {
      // Ignore cleanup errors if WebGL context was lost
    }
  }
}

async function displayNiftiInViewer(
  niftiFile: File,
  frames: number,
  signal?: AbortSignal,
): Promise<void> {
  const token = ++viewGen;
  currentFrameCount = Math.max(1, frames);
  const frameSlider = $<HTMLInputElement>("frameSlider");
  frameSlider.min = "0";
  frameSlider.max = String(Math.max(0, currentFrameCount - 1));
  frameSlider.value = "0";
  try {
    const viewer = await ensureViewer();
    signal?.throwIfAborted();
    if (token !== viewGen) return;
    viewer.removeAllVolumes();
    await viewer.loadVolumes([
      { url: niftiFile as unknown as string, name: niftiFile.name, colormap: "warm" },
    ]);
    if (signal?.aborted || token !== viewGen) {
      viewer.removeAllVolumes();
      return;
    }
    hasVolumeLoaded = true;
    $("emptyState").hidden = true;
    if (activeView !== "report") {
      showReportTab(false);
      layouts[activeView]?.(viewer);
      viewer.drawScene();
    }
  } catch (err) {
    if (signal?.aborted || token !== viewGen) return;
    log.log(
      `3D WebGL viewer preview unavailable (${err instanceof Error ? err.message : String(err)}); showing PET-BIDS report.`,
      "warning",
    );
    hasVolumeLoaded = false;
    activeView = "report";
    toolbar.setActive("report");
    showReportTab(true);
  }
}

$<HTMLInputElement>("frameSlider").addEventListener("input", () => {
  const idx = Number($<HTMLInputElement>("frameSlider").value);
  const volId = nv?.volumes[0]?.id;
  if (nv && volId) {
    nv.setFrame4D(volId, idx);
    $("location").textContent = `Frame ${idx + 1} / ${currentFrameCount}`;
  }
});

// 4. Pure input parser (usable by both interactive UI and isolated WebMCP automation)
async function parsePetInputFiles(
  rawFiles: readonly File[],
  signal?: AbortSignal,
): Promise<LoadedPetInput> {
  signal?.throwIfAborted();
  if (!rawFiles.length || rawFiles.every((f) => f.size === 0)) {
    throw new Error("Choose non-empty PET DICOM files, a ZIP archive, or an ECAT 7 (.v / .v.gz) scan.");
  }

  const entries = await expandUploadedFiles(rawFiles, undefined, signal);
  signal?.throwIfAborted();
  if (entries.length === 0) {
    throw new Error("No files found inside the selected input.");
  }

  // Detect BOTH ECAT 7 candidates and DICOM headers so mixed ECAT+DICOM bundles are
  // explicitly rejected instead of silently discarding DICOM scans.
  const ecatSet = new Set<ExpandedInputEntry>();
  for (const e of entries) {
    if (/\.v(\.gz)?$/i.test(e.name) && isEcat7Bytes(e.bytes)) {
      ecatSet.add(e);
    }
  }
  if (ecatSet.size === 0) {
    for (const e of entries) {
      if (!/\.dcm$/i.test(e.name) && isEcat7Bytes(e.bytes)) {
        ecatSet.add(e);
      }
    }
  }
  const ecatCandidates = [...ecatSet];

  if (ecatCandidates.length > 1) {
    throw new Error(
      `Found ${ecatCandidates.length} ECAT 7 files (${ecatCandidates.map((e) => e.name).join(", ")}). Load one ECAT 7 volume at a time.`,
    );
  }

  const nonEcatEntries = entries.filter((e) => !ecatSet.has(e));
  const allHeaders: Array<{ entry: ExpandedInputEntry; header: DicomPetHeader }> = [];
  for (const entry of nonEcatEntries) {
    const header = parseDicomHeader(entry.bytes, entry.name);
    if (header) allHeaders.push({ entry, header });
  }
  signal?.throwIfAborted();

  if (ecatCandidates.length === 1 && allHeaders.length > 0) {
    throw new Error(
      `Mixed ECAT 7 (${ecatCandidates[0].name}) and DICOM (${allHeaders.length} file(s)) inputs detected. Load either one ECAT 7 scan or PET DICOM files.`,
    );
  }

  if (ecatCandidates.length === 1) {
    const ecatEntry = ecatCandidates[0];
    const info = await inspectEcatInWorker(ecatEntry.bytes, signal);
    signal?.throwIfAborted();
    const [nx, ny, nz, nt] = info.shape;
    return {
      kind: "ecat7",
      label: ecatEntry.name,
      summaryText: `${ecatEntry.name} · ECAT ${info.swVersion} · ${nx}×${ny}×${nz}×${nt} (${info.isotopeName || "PET"})`,
      dicomSeries: [],
      ecatEntry,
    };
  }

  if (allHeaders.length === 0) {
    throw new Error(
      "No valid PET DICOM or ECAT 7 (.v) files were recognized in the selection.",
    );
  }

  const petItems = allHeaders.filter((item) => item.header.Modality === "PT");
  if (petItems.length === 0) {
    const foundModalities = [
      ...new Set(allHeaders.map((item) => item.header.Modality || "unknown")),
    ].join(", ");
    throw new Error(
      `No PET (Modality=PT) DICOM series found; detected only non-PET modalities (${foundModalities}).`,
    );
  }

  // Group PET DICOM files strictly by SeriesInstanceUID (falling back to SeriesNumber)
  const seriesMap = new Map<string, PetDicomSeriesGroup>();
  for (const { entry, header } of petItems) {
    const key =
      header.SeriesInstanceUID ||
      (header.SeriesNumber !== undefined ? `series-${header.SeriesNumber}` : "default-pet-series");
    let group = seriesMap.get(key);
    if (!group) {
      const desc = header.SeriesDescription || header.ProtocolName || "PET series";
      const sNum = header.SeriesNumber !== undefined ? `#${header.SeriesNumber} · ` : "";
      group = {
        key,
        seriesInstanceUid: header.SeriesInstanceUID,
        label: `${sNum}${desc}`,
        entries: [],
        headers: [],
      };
      seriesMap.set(key, group);
    }
    group.entries.push(entry);
    group.headers.push(header);
  }

  const dicomSeries = [...seriesMap.values()].map((g) => ({
    ...g,
    label: `${g.label} (${g.entries.length} slices)`,
  }));
  const firstHeader = dicomSeries[0].headers[0];
  const label =
    rawFiles.length === 1 ? rawFiles[0].name : `${petItems.length} PET DICOM files`;

  return {
    kind: "dicom",
    label,
    summaryText: `${label} · ${petItems.length} PET DICOM file(s) · ${firstHeader.Manufacturer || "Scanner"} ${firstHeader.ManufacturerModelName || ""}`.trim(),
    dicomSeries,
    selectedSeriesKey: dicomSeries[0].key,
  };
}

function populateSeriesSelector(pet: LoadedPetInput | null): void {
  const field = $("seriesSelectField");
  const select = $<HTMLSelectElement>("seriesSelect");
  select.replaceChildren();
  if (!pet || pet.kind !== "dicom" || pet.dicomSeries.length <= 1) {
    field.hidden = true;
    return;
  }
  for (const s of pet.dicomSeries) {
    const opt = document.createElement("option");
    opt.value = s.key;
    opt.textContent = s.label;
    select.append(opt);
  }
  select.value = pet.selectedSeriesKey ?? pet.dicomSeries[0].key;
  field.hidden = false;
}

// Interactive UI loader
async function loadPetFilesInteractive(
  filesPromise: Promise<File[]>,
  signal?: AbortSignal,
): Promise<void> {
  if (activeJob) {
    throw new Error("Another operation is running. Wait or cancel first.");
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", onAbort, { once: true });
  activeJob = controller;
  syncControls();
  progress.begin("Inspecting PET input…");
  progress.setCancellable(true);
  setStatus("Inspecting PET input…");

  try {
    const rawFiles = await filesPromise;
    const parsed = await parsePetInputFiles(rawFiles, controller.signal);
    controller.signal.throwIfAborted();

    clearOutputsAndViewer();
    loadedPet = parsed;
    populateSeriesSelector(loadedPet);
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = loadedPet.summaryText;
    $("dropZone").classList.add("has-files");

    if (loadedPet.kind === "ecat7") {
      log.log(`Detected ${loadedPet.summaryText}`, "info");
    } else {
      log.log(
        `Detected ${loadedPet.dicomSeries.length} PET DICOM series (${loadedPet.summaryText}).`,
        "info",
      );
    }

    progress.reset("Ready to convert");
    setStatus(`${loadedPet.label} ready — click Convert to PET-BIDS`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    activeJob = null;
    progress.stopTimer();
    progress.setCancellable(false);
    syncControls();
  }
}

function importPetFiles(files: Promise<File[]>): Promise<void> {
  exampleControl.cancel();
  return loadPetFilesInteractive(files).catch((error) => {
    const aborted = error instanceof Error && error.name === "AbortError";
    setStatus(
      aborted ? "Loading cancelled" : error instanceof Error ? error.message : String(error),
      !aborted,
    );
  });
}

async function readBloodFilesList(files: readonly File[]): Promise<BloodInputFile[]> {
  const loaded: BloodInputFile[] = [];
  for (const f of files) {
    loaded.push({ name: f.name, text: await f.text() });
  }
  return loaded;
}

async function loadBloodSelectionInteractive(files: File[]): Promise<void> {
  const gen = ++bloodReadGen;
  pendingBloodReads += 1;
  syncControls();
  try {
    const loaded = await readBloodFilesList(files);
    if (gen !== bloodReadGen) return;
    loadedBloodFiles = loaded;
    bloodDispersionTouched = false;
    bloodRecoveryTouched = false;
    clearOutputsAndViewer();
    $("bloodFileInfo").hidden = loaded.length === 0;
    $("bloodFileInfo").textContent = loaded.map((f) => f.name).join(", ");
    $("clearBloodButton").hidden = loaded.length === 0;
    if (loaded.length > 0) {
      setStatus(`Loaded ${loaded.length} blood file(s): ${loaded.map((f) => f.name).join(", ")}`);
    }
  } finally {
    pendingBloodReads = Math.max(0, pendingBloodReads - 1);
    syncControls();
  }
}

async function loadMetadataSelectionInteractive(files: File[]): Promise<void> {
  if (!files.length) return;
  const gen = ++metadataReadGen;
  pendingMetadataReads += 1;
  syncControls();
  const file = files[0];
  try {
    const parsed = JSON.parse(await file.text());
    if (gen !== metadataReadGen) return;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Metadata override file must be a JSON object.");
    }
    loadedMetadataFileOverrides = parsed as Record<string, unknown>;
    clearOutputsAndViewer();
    $("metadataFileInfo").hidden = false;
    $("metadataFileInfo").textContent = `${file.name} (${Object.keys(loadedMetadataFileOverrides).length} fields)`;
    setStatus(`Loaded metadata override JSON: ${file.name}`);
  } catch (err) {
    if (gen !== metadataReadGen) return;
    setStatus(err instanceof Error ? err.message : "Invalid metadata JSON file.", true);
  } finally {
    pendingMetadataReads = Math.max(0, pendingMetadataReads - 1);
    syncControls();
  }
}

function readFormOverrides(): Record<string, unknown> {
  const overrides: Record<string, unknown> = { ...loadedMetadataFileOverrides };
  const strField = (id: string, key: string) => {
    const v = $<HTMLInputElement | HTMLSelectElement>(id).value.trim();
    if (v !== "") overrides[key] = v;
  };
  const numField = (id: string, key: string) => {
    const raw = $<HTMLInputElement>(id).value.trim();
    if (raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) overrides[key] = n;
    }
  };

  strField("metaTracerName", "TracerName");
  strField("metaRadionuclide", "TracerRadionuclide");
  numField("metaInjectedRadioactivity", "InjectedRadioactivity");
  strField("metaInjectedRadioactivityUnits", "InjectedRadioactivityUnits");
  numField("metaInjectedMass", "InjectedMass");
  strField("metaInjectedMassUnits", "InjectedMassUnits");
  numField("metaSpecificRadioactivity", "SpecificRadioactivity");
  strField("metaModeOfAdministration", "ModeOfAdministration");
  strField("metaUnits", "Units");
  strField("metaAcquisitionMode", "AcquisitionMode");
  strField("metaTimeZero", "TimeZero");
  numField("metaDecayCorrTime", "ImageDecayCorrectionTime");
  strField("metaReconFilterType", "ReconFilterType");
  strField("metaAttenuation", "AttenuationCorrection");

  const decayBool = $<HTMLSelectElement>("metaImageDecayCorrected").value;
  if (decayBool === "true") overrides.ImageDecayCorrected = true;
  else if (decayBool === "false") overrides.ImageDecayCorrected = false;

  return overrides;
}

// 5. Terminable ECAT 7 Web Worker driver
function inspectEcatInWorker(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<Ecat7Inspection> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Loading cancelled", "AbortError"));
      return;
    }
    const worker = new Worker(new URL("./ecat-worker.ts", import.meta.url), {
      type: "module",
    });
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Loading cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event: MessageEvent) => {
      cleanup();
      const data = event.data;
      if (data?.ok && data.inspection) {
        resolve(data.inspection as Ecat7Inspection);
      } else {
        reject(new Error(data?.error || "ECAT 7 header inspection failed."));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || "ECAT 7 worker crashed."));
    };
    const copy = bytes.slice();
    worker.postMessage({ mode: "inspect", bytes: copy }, [copy.buffer]);
  });
}

function runEcatInWorker(
  bytes: Uint8Array,
  niftiFilename: string,
  overrides: Record<string, unknown>,
  omitIdentifiers: boolean,
  signal: AbortSignal,
): Promise<{
  niftiBytes: Uint8Array;
  sidecar: Record<string, unknown>;
  validation: SidecarValidationReport;
  warnings: string[];
  niftiSummary: NiftiSummary;
}> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Conversion cancelled", "AbortError"));
      return;
    }
    const worker = new Worker(new URL("./ecat-worker.ts", import.meta.url), {
      type: "module",
    });
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Conversion cancelled", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event: MessageEvent) => {
      cleanup();
      const data = event.data;
      if (data?.ok) {
        resolve({
          niftiBytes: data.niftiBytes,
          sidecar: data.sidecar,
          validation: data.validation,
          warnings: data.warnings,
          niftiSummary: data.niftiSummary,
        });
      } else {
        reject(new Error(data?.error || "ECAT 7 worker conversion failed."));
      }
    };
    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || "ECAT 7 worker crashed."));
    };
    const copy = bytes.slice();
    worker.postMessage(
      { bytes: copy, niftiFilename, overrides, omitIdentifiers },
      [copy.buffer],
    );
  });
}

// 6. Core PET-BIDS conversion runner — takes an immutable, self-contained snapshot
async function runConversion(
  snapshot: ConversionSnapshot,
  signal?: AbortSignal,
  options: { updateViewer?: boolean; validateDomFields?: boolean } = {},
): Promise<ConversionOutputs> {
  if (activeJob) throw new Error("Conversion already in progress.");

  const subjectVal = snapshot.subject.trim();
  if (options.validateDomFields) {
    const subjectInput = $<HTMLInputElement>("subject");
    clearFieldError(subjectInput);
    if (!/^[A-Za-z0-9]+$/.test(subjectVal)) {
      showFieldError(subjectInput, "Subject label must be alphanumeric without 'sub-'.");
      throw new Error("Invalid subject label.");
    }
    const timeZeroInput = $<HTMLInputElement>("metaTimeZero");
    clearFieldError(timeZeroInput);
    const tzVal = timeZeroInput.value.trim();
    if (tzVal && !isValidClockTime(tzVal)) {
      showFieldError(timeZeroInput, "TimeZero must be a valid 24-hour clock time (HH:MM:SS).");
      throw new Error("Invalid TimeZero format.");
    }
  } else {
    if (!/^[A-Za-z0-9]+$/.test(subjectVal)) {
      throw new Error("Subject label must be alphanumeric without 'sub-'.");
    }
    if (
      typeof snapshot.overrides.TimeZero === "string" &&
      snapshot.overrides.TimeZero &&
      !isValidClockTime(snapshot.overrides.TimeZero)
    ) {
      throw new Error("TimeZero must be a valid 24-hour clock time (HH:MM:SS).");
    }
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", onAbort, { once: true });
  activeJob = controller;
  syncControls();
  progress.begin("Converting to PET-BIDS…");
  progress.setCancellable(true);
  progress.setProgress(0.1);
  setStatus("Converting PET scan to PET-BIDS…");

  try {
    const sessionVal = snapshot.session.trim();
    const tracerOverride = snapshot.tracer.trim();
    const runVal = snapshot.run.trim();
    const datasetName = snapshot.datasetName.trim() || "PET BIDS dataset";
    const overrides = structuredClone(snapshot.overrides);

    let niftiBytes: Uint8Array;
    let sidecarJson: Record<string, unknown>;
    let validation: SidecarValidationReport;
    let warnings: string[] = [];
    let niftiSummary: NiftiSummary;
    let petStem: string;
    let niftiFilename: string;

    if (snapshot.pet.kind === "ecat7" && snapshot.pet.ecatEntry) {
      progress.setProgress(0.25);
      log.log(`Decoding ECAT 7 binary in background worker (${snapshot.pet.ecatEntry.name})…`, "info");

      const tracerForStem =
        tracerOverride ||
        (typeof overrides.TracerName === "string" ? overrides.TracerName : "");
      petStem = buildBidsPetStem({
        subject: subjectVal,
        session: sessionVal,
        tracer: tracerForStem,
        run: runVal,
      });
      niftiFilename = `${petStem}.nii.gz`;

      const workerRes = await runEcatInWorker(
        snapshot.pet.ecatEntry.bytes,
        niftiFilename,
        overrides,
        snapshot.omitIdentifiers,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      progress.setProgress(0.75);

      niftiBytes = workerRes.niftiBytes;
      sidecarJson = workerRes.sidecar;
      validation = workerRes.validation;
      warnings = workerRes.warnings;
      niftiSummary = workerRes.niftiSummary;
    } else {
      const seriesList = snapshot.pet.dicomSeries;
      if (seriesList.length === 0) {
        throw new Error("No PET DICOM series available for conversion.");
      }
      if (!snapshot.selectedSeriesKey && seriesList.length > 1) {
        throw new Error(
          `Found ${seriesList.length} PET DICOM series; select a single PET series before converting.`,
        );
      }
      const chosenSeries =
        seriesList.find((s) => s.key === snapshot.selectedSeriesKey) ?? seriesList[0];

      progress.setProgress(0.2);
      log.log(
        `Running shared dcm2niix WASM on ${chosenSeries.entries.length} PET DICOM file(s)…`,
        "info",
      );
      const dcmFiles = chosenSeries.entries.map(
        (e, idx) => new File([e.bytes.slice()], `${idx}_${e.name}`, { type: "application/dicom" }),
      );
      const dcmLogs: string[] = [];
      const dcmOutputFiles: File[] = await runDcm2niix(dcmFiles, {
        signal: controller.signal,
        niftiOnly: false,
        args: ["-b", "y", "-w", "1", "-z", "y"],
        onLog: (line) => {
          dcmLogs.push(line);
          log.log(line, "info");
        },
      });
      controller.signal.throwIfAborted();

      const dcmWarnings = extractDcm2niixWarnings(dcmLogs);
      warnings.push(...dcmWarnings);

      const niiOutputs = dcmOutputFiles.filter((f) => /\.nii(\.gz)?$/i.test(f.name));
      const jsonOutputs = dcmOutputFiles.filter((f) => /\.json$/i.test(f.name));

      // Pair every NIfTI with its matching JSON sidecar and require Modality === "PT"
      const petPairs: Array<{ nii: File; json: Record<string, unknown> }> = [];
      for (const jf of jsonOutputs) {
        const parsed = parseSidecarJsonText(await jf.text()) as Record<string, unknown>;
        const stem = jf.name.replace(/\.json$/i, "");
        const matchingNii = niiOutputs.find(
          (nf) => nf.name.replace(/\.nii(\.gz)?$/i, "") === stem,
        );
        if (matchingNii && parsed.Modality === "PT") {
          petPairs.push({ nii: matchingNii, json: parsed });
        }
      }

      if (petPairs.length === 0) {
        throw new Error(
          "dcm2niix did not produce a PET (Modality=PT) NIfTI and JSON pair from these DICOM files.",
        );
      }
      if (petPairs.length > 1) {
        throw new Error(
          `dcm2niix produced ${petPairs.length} PET volumes (${petPairs.map((p) => p.nii.name).join(", ")}); supply a single PET series.`,
        );
      }

      const { nii: chosenNii, json: chosenJson } = petPairs[0];
      progress.setProgress(0.6);

      // Decode the NIfTI volume ONCE and reuse for both frame count and TAC stats
      const rawNiftiBytes = new Uint8Array(await chosenNii.arrayBuffer());
      controller.signal.throwIfAborted();
      const decoded = readNiftiVoxels(rawNiftiBytes);

      const enriched = enrichDcm2niixPetSidecar(chosenJson, chosenSeries.headers, {
        overrides,
        niftiFrames: decoded.header.dims[3],
        omitIdentifiers: snapshot.omitIdentifiers,
        seriesInstanceUid: chosenSeries.seriesInstanceUid,
      });
      sidecarJson = enriched.sidecar;
      validation = enriched.validation;
      warnings.push(...enriched.warnings);

      niftiBytes = snapshot.omitIdentifiers
        ? scrubNiftiBytes(rawNiftiBytes)
        : rawNiftiBytes;
      niftiSummary = summarizeDecodedPetNifti(decoded, sidecarJson);

      const tracerForStem =
        tracerOverride ||
        (typeof sidecarJson.TracerName === "string" ? sidecarJson.TracerName : "");
      petStem = buildBidsPetStem({
        subject: subjectVal,
        session: sessionVal,
        tracer: tracerForStem,
        run: runVal,
      });
      const ext = chosenNii.name.toLowerCase().endsWith(".nii") ? ".nii" : ".nii.gz";
      niftiFilename = `${petStem}${ext}`;
    }

    controller.signal.throwIfAborted();
    progress.setProgress(0.8);

    // Optional blood radioactivity conversion from the immutable snapshot ONLY
    let bloodResult: BloodConversionResult | null = null;
    let bloodTsvFile: File | null = null;
    let bloodJsonFile: File | null = null;
    if (snapshot.bloodFiles.length > 0) {
      bloodResult = convertBloodInputs(snapshot.bloodFiles, {
        recordingType: snapshot.bloodRecording,
        metaboliteMethod: snapshot.bloodMetaboliteMethod,
        dispersionCorrected: snapshot.bloodDispersionCorrected,
        metaboliteRecoveryCorrectionApplied: snapshot.bloodMetaboliteRecovery,
        omitIdentifiers: snapshot.omitIdentifiers,
      });
      const bloodBase = petStem.replace(/_pet$/, `_recording-${bloodResult.recordingType}_blood`);
      bloodTsvFile = new File([bloodResult.tsvText], `${bloodBase}.tsv`, {
        type: "text/tab-separated-values",
      });
      bloodJsonFile = new File(
        [`${JSON.stringify(bloodResult.json, null, 2)}\n`],
        `${bloodBase}.json`,
        { type: "application/json" },
      );
      log.log(
        `Converted blood radioactivity table (${bloodResult.recordingType}, ${bloodResult.rows.length} samples).`,
        "info",
      );
    }

    progress.setProgress(0.9);
    const niftiFile = new File([niftiBytes.slice()], niftiFilename, {
      type: "application/gzip",
    });
    const sidecarFile = new File(
      [`${JSON.stringify(sidecarJson, null, 2)}\n`],
      `${petStem}.json`,
      { type: "application/json" },
    );

    const bundle = buildPetBidsZip({
      datasetName,
      subject: subjectVal,
      session: sessionVal || undefined,
      petStem,
      niftiFilename,
      niftiBytes,
      sidecarJson,
      appVersion: APP.version,
      blood: bloodResult
        ? {
            recordingType: bloodResult.recordingType,
            tsvText: bloodResult.tsvText,
            json: bloodResult.json,
          }
        : null,
    });
    const zipFile = new File([bundle.zipBytes.slice()], bundle.zipFilename, {
      type: "application/zip",
    });

    // Final abort check before committing any UI state or viewer results
    controller.signal.throwIfAborted();

    const outputs: ConversionOutputs = {
      sourceKind: snapshot.pet.kind,
      petStem,
      niftiFile,
      sidecarFile,
      sidecarJson,
      validation,
      niftiSummary,
      bloodResult,
      bloodTsvFile,
      bloodJsonFile,
      zipFile,
      warnings,
    };

    if (options.updateViewer !== false) {
      await displayNiftiInViewer(niftiFile, niftiSummary.dims[3], controller.signal);
      controller.signal.throwIfAborted();

      lastOutputs = outputs;
      renderPetReport($("reportView"), {
        sourceKind: outputs.sourceKind,
        petStem: outputs.petStem,
        niftiFilename: outputs.niftiFile.name,
        niftiSummary: outputs.niftiSummary,
        sidecar: outputs.sidecarJson,
        validation: outputs.validation,
        warnings: outputs.warnings,
        blood: outputs.bloodResult,
      });

      const resultEntries: Record<
        string,
        { description: string; file: File; viewable?: boolean }
      > = {
        nifti: {
          description: `PET NIfTI (${niftiSummary.dims[0]}×${niftiSummary.dims[1]}×${niftiSummary.dims[2]}${niftiSummary.dims[3] > 1 ? `×${niftiSummary.dims[3]}` : ""})`,
          file: niftiFile,
          viewable: true,
        },
        sidecar: {
          description: `PET-BIDS sidecar (${validation.mandatoryPresent}/${validation.mandatoryTotal} mandatory)`,
          file: sidecarFile,
          viewable: true,
        },
        bidsZip: {
          description: `BIDS dataset ZIP (${bundle.paths.length} files)`,
          file: zipFile,
          viewable: false,
        },
      };
      if (bloodTsvFile && bloodJsonFile) {
        resultEntries.bloodTsv = {
          description: `Blood TSV (${bloodResult!.rows.length} samples)`,
          file: bloodTsvFile,
          viewable: true,
        };
        resultEntries.bloodJson = {
          description: "Blood JSON sidecar",
          file: bloodJsonFile,
          viewable: false,
        };
      }

      results.render(resultEntries);
      $<HTMLDetailsElement>("outputSection").open = true;
      results.setActive(activeView === "report" ? "sidecar" : "nifti");
    }

    const summaryMsg = `Converted ${petStem} · ${niftiSummary.dims[0]}×${niftiSummary.dims[1]}×${niftiSummary.dims[2]}${niftiSummary.dims[3] > 1 ? `×${niftiSummary.dims[3]}` : ""} · ${validation.mandatoryPresent}/${validation.mandatoryTotal} BIDS fields`;
    progress.end(summaryMsg);
    setStatus(summaryMsg);
    return outputs;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    activeJob = null;
    progress.stopTimer();
    progress.setCancellable(false);
    syncControls();
  }
}

// 7. Wire UI events
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeJob?.abort();
};

$<HTMLInputElement>("imageInput").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  if (files.length) void importPetFiles(Promise.resolve(files));
});
bindFileDrop($("dropZone"), (files: Promise<File[]>) => void importPetFiles(files));

$<HTMLSelectElement>("seriesSelect").addEventListener("change", () => {
  if (loadedPet && loadedPet.kind === "dicom") {
    loadedPet.selectedSeriesKey = $<HTMLSelectElement>("seriesSelect").value;
    clearOutputsAndViewer();
  }
});

$<HTMLInputElement>("metadataInput").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  if (files.length) void loadMetadataSelectionInteractive(files);
});

$<HTMLInputElement>("bloodInput").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  if (files.length) void loadBloodSelectionInteractive(files);
});

$<HTMLInputElement>("bloodDispersionCorrected").addEventListener("change", () => {
  bloodDispersionTouched = true;
});

$<HTMLInputElement>("bloodMetaboliteRecovery").addEventListener("change", () => {
  bloodRecoveryTouched = true;
});

$("clearBloodButton").addEventListener("click", () => {
  if (activeJob || pendingBloodReads > 0) return;
  bloodReadGen += 1;
  loadedBloodFiles = [];
  bloodDispersionTouched = false;
  bloodRecoveryTouched = false;
  clearOutputsAndViewer();
  $("bloodFileInfo").hidden = true;
  $("bloodFileInfo").textContent = "";
  $("clearBloodButton").hidden = true;
  $("bloodInput").dispatchEvent(
    new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }),
  );
  setStatus("Cleared blood files");
  syncControls();
});

$("clearButton").addEventListener("click", () => {
  exampleControl.cancel();
  activeJob?.abort();
  bloodReadGen += 1;
  metadataReadGen += 1;
  loadedPet = null;
  loadedBloodFiles = [];
  loadedMetadataFileOverrides = {};
  bloodDispersionTouched = false;
  bloodRecoveryTouched = false;
  populateSeriesSelector(null);
  clearOutputsAndViewer();
  $("fileInfo").hidden = true;
  $("fileInfo").textContent = "";
  $("metadataFileInfo").hidden = true;
  $("metadataFileInfo").textContent = "";
  $("bloodFileInfo").hidden = true;
  $("bloodFileInfo").textContent = "";
  $("clearBloodButton").hidden = true;
  $("dropZone").classList.remove("has-files");
  for (const inputId of ["imageInput", "metadataInput", "bloodInput"]) {
    $(inputId).dispatchEvent(
      new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }),
    );
  }
  progress.reset("Drag and drop files");
  setStatus("Drag and drop files");
  automationHandle?.reset();
  syncControls();
});

$("runButton").addEventListener("click", () => {
  if (!loadedPet || activeJob || pendingBloodReads > 0 || pendingMetadataReads > 0) return;
  const snapshot: ConversionSnapshot = {
    pet: loadedPet,
    selectedSeriesKey: loadedPet.selectedSeriesKey,
    bloodFiles: [...loadedBloodFiles],
    bloodRecording: $<HTMLSelectElement>("bloodRecording").value as "manual" | "automatic",
    bloodMetaboliteMethod: $<HTMLInputElement>("bloodMetaboliteMethod").value.trim() || undefined,
    bloodDispersionCorrected: bloodDispersionTouched
      ? $<HTMLInputElement>("bloodDispersionCorrected").checked
      : undefined,
    bloodMetaboliteRecovery: bloodRecoveryTouched
      ? $<HTMLInputElement>("bloodMetaboliteRecovery").checked
      : undefined,
    subject: $<HTMLInputElement>("subject").value,
    session: $<HTMLInputElement>("session").value,
    tracer: $<HTMLInputElement>("tracerEntity").value,
    run: $<HTMLInputElement>("runEntity").value,
    datasetName: $<HTMLInputElement>("datasetName").value,
    omitIdentifiers: $<HTMLInputElement>("omitIdentifiers").checked,
    overrides: readFormOverrides(),
  };
  void runConversion(snapshot, undefined, { updateViewer: true, validateDomFields: true }).catch((err) => {
    const aborted = err instanceof Error && err.name === "AbortError";
    setStatus(
      aborted ? "Conversion cancelled" : err instanceof Error ? err.message : String(err),
      !aborted,
    );
  });
});

// 8. Example selector
const exampleControl = createExampleSelector({
  examples,
  onStatus: setStatus,
  onLoad: async (
    _example: unknown,
    { fetchFiles, assertCurrent, signal }: { fetchFiles: () => Promise<File[]>; assertCurrent: () => void; signal: AbortSignal },
  ) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadPetFilesInteractive(Promise.resolve(files), signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

// 9. WebMCP automation registration — strictly isolated from prior UI state,
//    previously loaded blood/metadata files, and live DOM form fields.
const automationHandle = registerAppAutomation({
  app: APP.id,
  operations: {
    "convert-pet-bids": async ({ inputs, parameters, signal }) => {
      const imageFiles = Array.isArray(inputs.image) ? (inputs.image as File[]) : [];
      const bloodFilesRaw = Array.isArray(inputs.blood) ? (inputs.blood as File[]) : [];

      const parsedPet = await parsePetInputFiles(imageFiles, signal);
      const parsedBlood = bloodFilesRaw.length > 0 ? await readBloodFilesList(bloodFilesRaw) : [];

      let selectedSeriesKey = parsedPet.selectedSeriesKey;
      if (parsedPet.kind === "dicom" && parsedPet.dicomSeries.length > 1) {
        const requestedUid =
          typeof parameters?.seriesUid === "string" ? parameters.seriesUid.trim() : "";
        if (!requestedUid) {
          const candidates = parsedPet.dicomSeries
            .map((s) => s.seriesInstanceUid || s.key)
            .join(", ");
          throw new Error(
            `Found ${parsedPet.dicomSeries.length} PET DICOM series (${candidates}); pass parameter "seriesUid" to select one unambiguously.`,
          );
        }
        const matched = parsedPet.dicomSeries.filter(
          (s) => s.seriesInstanceUid === requestedUid || s.key === requestedUid,
        );
        if (matched.length !== 1) {
          const candidates = parsedPet.dicomSeries
            .map((s) => s.seriesInstanceUid || s.key)
            .join(", ");
          throw new Error(
            `Parameter seriesUid "${requestedUid}" did not uniquely match a PET series (available: ${candidates}).`,
          );
        }
        selectedSeriesKey = matched[0].key;
      }

      let extraOverrides: Record<string, unknown> = {};
      if (typeof parameters?.metadataJson === "string" && parameters.metadataJson.trim()) {
        const parsedMeta = JSON.parse(parameters.metadataJson);
        if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
          throw new Error("metadataJson parameter must be a JSON object.");
        }
        extraOverrides = parsedMeta as Record<string, unknown>;
      }

      const snapshot: ConversionSnapshot = {
        pet: parsedPet,
        selectedSeriesKey,
        bloodFiles: parsedBlood,
        bloodRecording: parameters?.bloodRecording === "automatic" ? "automatic" : "manual",
        bloodMetaboliteMethod:
          typeof parameters?.bloodMetaboliteMethod === "string" && parameters.bloodMetaboliteMethod.trim()
            ? parameters.bloodMetaboliteMethod.trim()
            : undefined,
        bloodDispersionCorrected:
          typeof parameters?.bloodDispersionCorrected === "boolean"
            ? parameters.bloodDispersionCorrected
            : undefined,
        bloodMetaboliteRecovery:
          typeof parameters?.bloodMetaboliteRecovery === "boolean"
            ? parameters.bloodMetaboliteRecovery
            : undefined,
        subject: typeof parameters?.subject === "string" ? parameters.subject : "01",
        session: typeof parameters?.session === "string" ? parameters.session : "",
        tracer: typeof parameters?.tracer === "string" ? parameters.tracer : "",
        run: typeof parameters?.run === "string" ? parameters.run : "",
        datasetName: typeof parameters?.datasetName === "string" ? parameters.datasetName : "PET BIDS dataset",
        omitIdentifiers: Boolean(parameters?.omitIdentifiers),
        overrides: extraOverrides,
      };

      const out = await runConversion(snapshot, signal, {
        updateViewer: true,
        validateDomFields: false,
      });

      const artifacts: Array<{ role: string; file: File }> = [
        { role: "nifti", file: out.niftiFile },
        { role: "sidecar", file: out.sidecarFile },
        { role: "bids", file: out.zipFile },
      ];
      if (out.bloodTsvFile) artifacts.push({ role: "bloodTsv", file: out.bloodTsvFile });
      if (out.bloodJsonFile) artifacts.push({ role: "bloodJson", file: out.bloodJsonFile });

      const bloodValid = out.bloodResult ? out.bloodResult.valid : true;
      return {
        artifacts,
        provenance: {
          method: out.sourceKind === "ecat7" ? "pypet2bids-ecat7-ts" : "pypet2bids-dcm2niix-wasm",
          appVersion: APP.version,
          referenceVersion: "1.6.0",
          sourceKind: out.sourceKind,
          dims: out.niftiSummary.dims,
          zooms: out.niftiSummary.zooms,
          bidsValid: out.validation.valid && bloodValid,
          petBidsValid: out.validation.valid,
          bloodBidsValid: bloodValid,
          mandatoryPresent: out.validation.mandatoryPresent,
          mandatoryTotal: out.validation.mandatoryTotal,
        },
      };
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  activeJob?.abort();
});

syncControls();

export default Object.freeze({ workspace, toolbar, log, info, results, getLastOutputs: () => lastOutputs });
