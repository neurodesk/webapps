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

function inputRequirements() {
  return {
    activeRoles: ["masks", "reference"],
    requiredRoles: ["masks"],
    activeParameters: ["timepoints", "timeUnit", "targetLabels", "minMeasurableMm", "maxTargets"],
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: { reference: { kind: "mask" } },
  inputRequirements,
  defaultWhenBlank: ["minMeasurableMm", "maxTargets"],
  companions: {
    primaryRoles: ["masks"],
    preserveExampleOnCompanionEdit: true,
    clearCompanionsOnPrimaryClear: true,
    offerUndoOnPrimaryReplace: true,
    undoParameters: true,
    resetParametersOnPrimaryChange: {
      timepoints: "",
      timeUnit: "days",
      targetLabels: "all",
      minMeasurableMm: "10",
      maxTargets: "5",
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
