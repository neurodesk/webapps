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

function inputRequirements(params) {
  const conv = params?.labelConvention ?? "standard_lv";
  const ahaOn = (params?.anatomicalAha ?? "off") === "on";
  const activeParameters = [
    "labelConvention",
    "unitScale",
    "heartRateBpm",
    "edFrame",
    "esFrame",
    "frameDurationMs",
    "bsaM2",
    "myocardialDensity",
    "sliceOrder",
    "anatomicalAha",
  ];
  if (conv === "custom") activeParameters.push("lvLabel", "myoLabel", "rvLabel");
  if (ahaOn) activeParameters.push("septalAngleDeg");
  return {
    activeRoles: ["cine", "mask"],
    requiredRoles: ["cine", "mask"],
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
  companions: {
    primaryRoles: ["cine"],
    preserveExampleOnCompanionEdit: true,
    clearCompanionsOnPrimaryClear: true,
    offerUndoOnPrimaryReplace: true,
    undoParameters: true,
    resetParametersOnPrimaryChange: {
      labelConvention: "standard_lv",
      unitScale: "clinical",
      heartRateBpm: "",
      lvLabel: "2",
      myoLabel: "1",
      rvLabel: "3",
      edFrame: "auto",
      esFrame: "auto",
      frameDurationMs: "",
      bsaM2: "",
      myocardialDensity: "1.05",
      sliceOrder: "auto",
      anatomicalAha: "off",
      septalAngleDeg: "",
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
