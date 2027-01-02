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

function inputRequirements(params, { hasInput }) {
  const preset = params?.aerationPreset ?? "clinical_gattinoni";
  const activeParameters = ["aerationPreset"];
  if (preset === "custom") {
    activeParameters.push("hyperHu", "normUpperHu", "nonAeratedHu");
  }
  if (!hasInput("mask")) {
    activeParameters.push("autoUpperHu", "autoLowerHu", "fillHoles2d", "minSecondComponentRatio");
  }
  return {
    activeRoles: ["image", "mask"],
    requiredRoles: ["image"],
    activeParameters,
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: { mask: { kind: "mask" } },
  inputRequirements,
  visibleWhen: {
    hyperHu: ({ params }) => params.aerationPreset === "custom",
    normUpperHu: ({ params }) => params.aerationPreset === "custom",
    nonAeratedHu: ({ params }) => params.aerationPreset === "custom",
    advancedSettings: ({ hasInput }) => !hasInput("mask"),
  },
  companions: {
    primaryRoles: ["image"],
    clearCompanionsOnPrimaryClear: true,
    offerUndoOnSlotDrop: true,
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
