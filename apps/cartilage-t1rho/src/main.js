import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole, createViewerToolbar } from "@neurodesk/webapp-components/ui";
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

function inputRequirements(_params, { hasInput }) {
  const activeParameters = ["contrast", "timesMs", "model", "dropFirstEcho", "r2Threshold", "minTimeMs", "maxTimeMs"];
  if (!hasInput("mask")) activeParameters.push("backgroundFraction");
  return {
    activeRoles: ["image", "mask", "bone_mask"],
    requiredRoles: ["image"],
    activeParameters,
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    mask: { kind: "mask" },
    bone_mask: { kind: "mask" },
  },
  inputRequirements,
  canRun: ({ params }) => Boolean((params.timesMs ?? "").trim()),
  companions: {
    primaryRoles: ["image"],
    preserveExampleOnCompanionEdit: true,
    clearCompanionsOnPrimaryClear: true,
    offerUndoOnSlotDrop: true,
    undoParameters: ["timesMs", "contrast", "model", "dropFirstEcho"],
    resetParametersOnPrimaryChange: { timesMs: "" },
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
