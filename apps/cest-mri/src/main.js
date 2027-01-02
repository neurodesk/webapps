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
  const mode = params?.analysisMode ?? "asymmetry";
  const b0 = params?.b0Method ?? "smoothing_spline";
  const needExternalB0 = b0 === "external";
  const activeParameters = ["analysisMode", "offsetsPpm", "b0Method", "m0OffsetMinPpm"];
  if (mode === "asymmetry") {
    activeParameters.push("targetOffsetPpm", "smoothingParam");
  } else {
    activeParameters.push("lorentzianModel");
    if (b0 === "smoothing_spline") activeParameters.push("smoothingParam");
  }
  if (b0 === "smoothing_spline" || b0 === "lorentzian_water") {
    activeParameters.push("b0SearchRangePpm");
  }
  if (!hasInput("mask")) activeParameters.push("maskThresholdPct");
  return {
    activeRoles: needExternalB0 ? ["image", "b0map", "mask"] : ["image", "mask"],
    requiredRoles: needExternalB0 ? ["image", "b0map"] : ["image"],
    activeParameters,
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    b0map: { kind: "mask" },
    mask: { kind: "mask" },
  },
  inputRequirements,
  canRun: ({ params }) => Boolean((params.offsetsPpm ?? "").trim()),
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
