import { parseEchoTimesMs, resolveOffResonanceBound } from "@neurodesk/dixon-fat";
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

const isComplex = ({ params }) => params.mode === "multi-echo-complex";
const isMag = ({ params }) => params.mode === "multi-echo-mag";
const isMultiEcho = (ctx) => isComplex(ctx) || isMag(ctx);

function inputRequirements(params) {
  const mode = params?.mode ?? "multi-echo-complex";
  if (mode === "multi-echo-complex") {
    return { activeRoles: ["image", "phase", "mask"], requiredRoles: ["image"] };
  }
  if (mode === "dixon-pair") {
    return { activeRoles: ["image", "fat", "mask"], requiredRoles: ["image"] };
  }
  return { activeRoles: ["image", "mask"], requiredRoles: ["image"] };
}

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  roleConfig: {
    phase: { kind: "mask" },
    fat: { kind: "mask" },
    mask: { kind: "mask" },
  },
  inputRequirements,
  visibleWhen: {
    echoTimesMs: isMultiEcho,
    imagingFrequencyMHz: isMultiEcho,
    fatSpectrum: isMultiEcho,
    phaseSign: isComplex,
    phaseUnits: isComplex,
    complexEstimator: isComplex,
    fatDominance: isMag,
    maxOffResonanceHz: isComplex,
    maxR2Star: isMultiEcho,
    spatialSmoothness: isComplex,
    maskThresholdPct: () => true,
    minExplainedEnergy: isMultiEcho,
    minSnr: isMultiEcho,
  },
  onSync: ({ params }) => {
    const isPair = params.mode === "dixon-pair";
    const imageLabel = document.getElementById("imageLabel");
    if (imageLabel) {
      imageLabel.textContent = isPair ? "3D Water image (NIfTI)" : "4D Multi-echo magnitude (NIfTI)";
    }
    const hint = document.getElementById("offResonanceHint");
    if (hint) {
      let text = "";
      if (params.mode === "multi-echo-complex") {
        const teRaw = params.echoTimesMs ?? "";
        const maxHz = params.maxOffResonanceHz;
        if (teRaw.trim() && Number.isFinite(maxHz) && maxHz > 0) {
          try {
            const timing = parseEchoTimesMs(teRaw);
            const bound = resolveOffResonanceBound(maxHz, timing);
            if (bound.clamped) {
              text = `Uniform ΔTE ${timing.minDeltaMs.toFixed(2)} ms: bounded to ±${bound.effectiveHz.toFixed(1)} Hz (Nyquist).`;
            }
          } catch {
            text = "";
          }
        }
      }
      hint.textContent = text;
      hint.hidden = !text;
    }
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
