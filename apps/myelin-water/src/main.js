import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { APP } from "./config.js";
import contract from "../automation.json";
import examples from "../examples.json";

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const BASE_PARAMETERS = [
  "model",
  "echoSpacingMs",
  "regularization",
  "t2MinMs",
  "t2MaxMs",
  "nT2",
  "spMinMs",
  "spMaxMs",
  "mpMinMs",
  "mpMaxMs",
  "sigmoidWidthMs",
];

function inputRequirements(params, { hasInput }) {
  const isEpg = (params?.model ?? "epg") === "epg";
  const faMode = params?.flipAngleMode ?? "optimize";
  const reg = params?.regularization ?? "chi2";
  const needsB1 = isEpg && faMode === "b1map";
  const activeParameters = [...BASE_PARAMETERS];
  if (!hasInput("mask")) activeParameters.push("maskThresholdPct");
  if (reg === "chi2") activeParameters.push("chi2Factor");
  if (isEpg) {
    activeParameters.push("flipAngleMode", "t1Ms", "refConAngleDeg");
    if (faMode === "optimize") activeParameters.push("minRefAngleDeg");
    else if (faMode === "fixed") activeParameters.push("fixedFlipAngleDeg");
    else if (faMode === "b1map") activeParameters.push("b1Units");
  }
  return {
    activeRoles: needsB1 ? ["image", "b1map", "mask"] : ["image", "mask"],
    requiredRoles: needsB1 ? ["image", "b1map"] : ["image"],
    activeParameters,
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    b1map: { kind: "mask" },
    mask: { kind: "mask" },
  },
  inputRequirements,
  companions: {
    primaryRoles: ["image"],
    verifySamePrimary: true,
    clearCompanionsOnPrimaryClear: false,
    syncUndoEmptyChange: false,
    roleLabels: {
      image: "multi-echo series",
      b1map: "B1+ map",
      mask: "ROI mask",
    },
  },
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
  log: createConsole({ id: "technicalLog", resizable: true }),
});
