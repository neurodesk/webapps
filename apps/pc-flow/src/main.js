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

function isPositiveDecimal(raw) {
  const text = String(raw ?? "").trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return false;
  const n = Number(text);
  return Number.isFinite(n) && n > 0;
}

function inputRequirements(_params, { hasInput }) {
  const activeParameters = ["phaseEncoding", "vencCmS", "backgroundOrder", "unwrapAliasing", "rrIntervalMs"];
  if (!hasInput("mask")) {
    activeParameters.push("vesselThresholdPct", "minVesselAreaMm2");
  }
  return {
    activeRoles: ["phase", "magnitude", "mask"],
    requiredRoles: ["phase"],
    activeParameters,
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    magnitude: { kind: "mask" },
    mask: { kind: "mask" },
  },
  inputRequirements,
  canRun: ({ params, hasInput }) => {
    const hasMag = hasInput("magnitude");
    const hasRoi = hasInput("mask");
    const bgOrder = params.backgroundOrder ?? "linear";
    const unwrapOn = (params.unwrapAliasing ?? "off") === "on";
    const validVenc = isPositiveDecimal(params.vencCmS);
    const missingMagForOptions = !hasMag && (bgOrder !== "none" || unwrapOn);
    return (hasMag || hasRoi) && validVenc && !missingMagForOptions;
  },
  companions: {
    primaryRoles: ["phase"],
    preserveExampleOnCompanionEdit: true,
    clearCompanionsOnPrimaryClear: true,
    offerUndoOnPrimaryReplace: true,
    undoParameters: true,
    resetParametersOnPrimaryChange: {
      phaseEncoding: "cm_s",
      vencCmS: "",
      rrIntervalMs: "1000",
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
