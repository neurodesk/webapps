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

const isDki = ({ params }) => params.mode === "dki";
const isIvim = ({ params }) => params.mode === "ivim";

function inputRequirements(params) {
  return {
    activeRoles: params?.mode === "dki" ? ["image", "bval", "bvec", "mask"] : ["image", "bval", "mask"],
    requiredRoles: ["image", "bval"],
  };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    bval: { kind: "gradients", accept: ".bval,.bvals" },
    // Keep bvec hidden (not inert) in IVIM mode so a dropped .bvec still routes to #bvecInput.
    bvec: { kind: "gradients", accept: ".bvec,.bvecs", inertWhenInactive: false },
    mask: { kind: "mask" },
  },
  inputRequirements,
  visibleWhen: {
    dkiEstimator: isDki,
    ivimEstimator: isIvim,
    bSplit: isIvim,
    maxPerfusionFraction: isIvim,
    maxDStar: isIvim,
  },
  companions: {
    primaryRoles: ["image"],
    clearCompanionsOnPrimaryClear: false,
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
