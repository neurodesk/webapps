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

const paramsSpec = contract.operations.analyze.parameters;
const fieldOf = (id) => document.getElementById(id)?.closest(".nd-field");

function syncVisibleControls() {
  const mode = document.getElementById("mode").value;
  const isComplex = mode === "multi-echo-complex";
  const isMag = mode === "multi-echo-mag";
  const isMultiEcho = isComplex || isMag;
  const isPair = mode === "dixon-pair";

  const imageLabel = document.getElementById("imageLabel");
  if (imageLabel) {
    imageLabel.textContent = isPair ? "3D Water image (NIfTI)" : "4D Multi-echo magnitude (NIfTI)";
  }

  const phaseField = fieldOf("phaseSlot");
  if (phaseField) {
    phaseField.hidden = !isComplex;
    phaseField.inert = !isComplex;
  }
  const fatField = fieldOf("fatSlot");
  if (fatField) {
    fatField.hidden = !isPair;
    fatField.inert = !isPair;
  }

  const show = {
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
    maskThresholdPct: true,
    minExplainedEnergy: isMultiEcho,
    minSnr: isMultiEcho,
  };
  for (const [id, visible] of Object.entries(show)) {
    const field = fieldOf(id);
    if (field) field.hidden = !visible;
    if (!visible) {
      const input = document.getElementById(id);
      const spec = paramsSpec[id];
      if (input && spec.type !== "string") {
        const v = input.valueAsNumber;
        const outOfRange =
          !Number.isFinite(v) ||
          (spec.minimum !== undefined && v < spec.minimum) ||
          (spec.maximum !== undefined && v > spec.maximum);
        if (outOfRange) {
          input.value = String(spec.default);
        }
      }
    }
  }

  const hint = document.getElementById("offResonanceHint");
  if (hint) {
    let text = "";
    if (isComplex) {
      const teRaw = document.getElementById("echoTimesMs")?.value ?? "";
      const maxHz = document.getElementById("maxOffResonanceHz")?.valueAsNumber;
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
}

// Wrap worker so hidden inactive input roles are never hashed into provenance or counted toward worker limits
function makeModeAwareWorker() {
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  const rawPost = worker.postMessage.bind(worker);
  worker.postMessage = (message, transfer) => {
    if (message && message.inputs && message.parameters) {
      const mode = message.parameters.mode;
      const filteredInputs = { ...message.inputs };
      if (mode !== "multi-echo-complex") delete filteredInputs.phase;
      if (mode !== "dixon-pair") delete filteredInputs.fat;
      return rawPost({ ...message, inputs: filteredInputs }, transfer);
    }
    return rawPost(message, transfer);
  };
  return worker;
}

document.getElementById("taskSection").addEventListener("input", syncVisibleControls);
document.getElementById("taskSection").addEventListener("change", syncVisibleControls);
document.getElementById("inputSection").addEventListener("click", () => queueMicrotask(syncVisibleControls));
new MutationObserver(syncVisibleControls).observe(document.getElementById("inputSection"), {
  subtree: true,
  attributes: true,
  attributeFilter: ["data-example-state"],
});
new MutationObserver(syncVisibleControls).observe(document.getElementById("statusText"), {
  childList: true,
  characterData: true,
  subtree: true,
});

createAnalysis({
  app: APP,
  readImageFiles,
  contract,
  examples,
  makeWorker: makeModeAwareWorker,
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

// Keep secondary slots explicit-picker-only so page-wide NIfTI drops always target the primary image slot
for (const secondaryId of ["phaseInput", "fatInput", "maskInput"]) {
  const el = document.getElementById(secondaryId);
  if (el) el.dataset.neurodeskInput = "mask";
}

syncVisibleControls();
