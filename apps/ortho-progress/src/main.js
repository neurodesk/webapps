import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { createAnalysis } from "@neurodesk/analysis-workspace";
import { orderVisitFiles } from "@neurodesk/analysis-workspace/tables";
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

createAnalysis({
  app: APP,
  contract,
  examples,
  orderFiles: { tables: orderVisitFiles },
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
