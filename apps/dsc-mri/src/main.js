import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { APP } from "./config.js";
import { DSC_ROLE_LABELS, wireDscCompanions } from "./companion-wiring.js";
import contract from "../automation.json";
import examples from "../examples.json";

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

function inputRequirements(params, { hasInput }) {
  const method = params?.deconvolutionMethod ?? "oSVD";
  const baseMode = params?.baselineMode ?? "auto";
  const activeParameters = [
    "deconvolutionMethod",
    "leakageCorrection",
    "teMs",
    "trSec",
    "baselineMode",
    "maskThresholdPct",
  ];
  if (method === "oSVD") activeParameters.push("oiThreshold");
  else activeParameters.push("svdThreshold");
  if (baseMode === "manual") activeParameters.push("baselineStart", "baselineEnd");
  if (!hasInput("aifMask")) activeParameters.push("aifVoxelCount");
  return {
    activeRoles: ["image", "mask", "aifMask"],
    requiredRoles: ["image"],
    activeParameters,
  };
}

let svdThresholdUserEdited = false;
const svdThresholdEl = document.getElementById("svdThreshold");
const trSecEl = document.getElementById("trSec");
const methodEl = document.getElementById("deconvolutionMethod");
svdThresholdEl.addEventListener("input", () => {
  svdThresholdUserEdited = true;
});
methodEl.addEventListener("change", () => {
  if (svdThresholdUserEdited) return;
  if (methodEl.value === "sSVD") svdThresholdEl.value = "0.2";
  else if (methodEl.value === "cSVD") svdThresholdEl.value = "0.15";
});

const log = createConsole({ id: "technicalLog", resizable: true });

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    mask: { kind: "mask" },
    aifMask: { kind: "mask" },
  },
  inputRequirements,
  makeWorker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
  toolbar: createViewerToolbar({
    views: [],
    contrast: false,
    window: false,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
  }),
  info: createInfoDialog(),
  log,
});

const ALL_ROLES = ["image", "mask", "aifMask"].map((role) => {
  const input = document.getElementById(`${role}Input`);
  return {
    role,
    label: DSC_ROLE_LABELS[role] ?? role,
    isPrimary: role === "image",
    input,
    field: input?.closest("nd-file-field"),
    filesInfo: document.getElementById(`${role}Files`),
    clearBtn: document.getElementById(`${role}Clear`),
  };
});

const ALL_PARAMS = Object.keys(contract.operations.analyze.parameters);

function captureParams() {
  const out = {};
  for (const id of ALL_PARAMS) {
    const el = document.getElementById(id);
    if (el) out[id] = el.value;
  }
  return out;
}

function restoreParams(snapshot) {
  if (!snapshot) return;
  for (const [id, value] of Object.entries(snapshot)) {
    const el = document.getElementById(id);
    if (el && el.value !== value) el.value = value;
  }
  document.getElementById("taskSection").dispatchEvent(new Event("change", { bubbles: true }));
}

async function readHeaderTrSec(file) {
  if (!file || !/\.nii(\.gz)?$/i.test(file.name)) return null;
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const header = parseNiftiVolumeHeader(bytes);
  const rawTr = header.pixDims?.[4];
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = (header.xyztUnits ?? 0) & 0x38;
  if (timeCode === 8) return rawTr;
  if (timeCode === 16) return rawTr / 1000;
  if (timeCode === 24) return rawTr / 1e6;
  if (timeCode === 0 && rawTr <= 30) return rawTr;
  return null;
}

wireDscCompanions({
  roles: ALL_ROLES,
  inputSection: document.getElementById("inputSection"),
  exampleSelector: document.querySelector("#exampleControl nd-example-selector"),
  isExampleLoading: () =>
    document.querySelector("[data-neurodesk-examples]")?.getAttribute("data-example-state") === "loading",
  log,
  getStatusEl: () => document.getElementById("statusText"),
  trSecEl,
  readHeaderTrSec,
  taskSection: document.getElementById("taskSection"),
  statusContainer: document.getElementById("status"),
  captureParams,
  restoreParams,
});
