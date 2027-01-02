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

const usesBasis = ({ params }) => params.model === "SRTM" || params.model === "SRTM2";
const usesGraphical = ({ params }) => params.model === "LoganRef" || params.model === "PatlakRef";
const usesK2prime = ({ params }) => params.model === "SRTM2" || params.model === "LoganRef";

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  visibleWhen: {
    weighting: usesBasis,
    halfLifeMin: (ctx) => usesBasis(ctx) && ctx.params.weighting === "duration-decay",
    tStarMin: usesGraphical,
    k2primeMode: usesK2prime,
    k2prime: (ctx) => usesK2prime(ctx) && ctx.params.k2primeMode === "fixed",
    theta3Min: usesBasis,
    theta3Max: usesBasis,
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
