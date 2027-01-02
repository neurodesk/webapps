import { readImageFiles } from "@neurodesk/runtime-support/dcm2niix-client";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io";
import { createAnalysis, repetitionTimeMs } from "@neurodesk/analysis-workspace";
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

const isVfa = ({ params }) => params.mode === "vfa";
const isMolli = ({ params }) => params.mode === "molli";
const isIrOrMolli = ({ params }) => params.mode === "ir" || params.mode === "molli";

function inputRequirements(params) {
  return {
    activeRoles: params?.mode === "vfa" ? ["image", "b1map", "mask"] : ["image", "mask"],
    requiredRoles: ["image"],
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
  visibleWhen: {
    vfaEstimator: isVfa,
    trMs: isVfa,
    flipAnglesDeg: isVfa,
    b1Units: isVfa,
    inversionTimesMs: isIrOrMolli,
    irDataType: isIrOrMolli,
    t1StarMinMs: isMolli,
    t1StarMaxMs: isMolli,
  },
  companionRoles: ["b1map", "mask"],
  companions: {
    primaryRoles: ["image"],
    clearCompanionsOnPrimaryClear: false,
  },
  scanParameters: {
    image: ["flipAnglesDeg", "inversionTimesMs", "trMs"],
    b1map: ["b1Units"],
  },
  async sidecarParameters(role, metadata, file) {
    if (role !== "image") return {};
    const settings = { trMs: repetitionTimeMs(metadata) };
    const angles = metadata.FlipAngles ?? metadata.FlipAngle;
    if (
      Array.isArray(angles) &&
      angles.length >= 2 &&
      angles.every((angle) => Number.isFinite(angle) && angle > 0 && angle < 180)
    ) {
      const { frames } = await describeNiftiFile(file);
      if (angles.length === frames) settings.flipAnglesDeg = angles.join(",");
    }
    return settings;
  },
  makeWorker: () => new Worker(new URL("./worker.js", import.meta.url), {
    type: "module",
    name: document.getElementById("mode").value,
  }),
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
