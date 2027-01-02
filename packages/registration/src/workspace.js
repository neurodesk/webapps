// Shared 3-pane synced registration workspace controller for ANTs, Greedy,
// EdgeReg, elastix, and FireANTs.
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { sendHandoff } from "@neurodesk/webapp-components/handoff";
import {
  bindInfoTooltips,
  createImagePair,
  createResultList,
  createStatusReporter,
  createSyncedViewerGroup,
  errorMessage,
  ProgressManager,
  templatesFor,
} from "@neurodesk/webapp-components/ui";
import { createNiivueAdapter, registerAppAutomation, registerViewer } from "@neurodesk/webapp-components/automation";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { extractBrain } from "./brain-extraction.js";

export { createRegistrationRunner } from "./runner.js";
export { createBrainExtractor, extractBrain, strippedName } from "./brain-extraction.js";

export const REGISTRATION_VIEWS = Object.freeze([
  Object.freeze(["multiplanar", "3-Plane"]),
  Object.freeze(["axial", "Axial"]),
  Object.freeze(["coronal", "Coronal"]),
  Object.freeze(["sagittal", "Sagittal"]),
  Object.freeze(["render", "3D"]),
]);

/**
 * Mounts and wires the standard 3-pane registration workspace:
 * - Fixed, Moving, and Resliced/Registered synced NiiVue panes (`createSyncedViewerGroup`)
 * - Shared `nd-image-pair` with examples & template catalogue
 * - Optional per-slot MindGrab brain extraction buttons (`#fixedExtractButton`, `#movingExtractButton`)
 * - `ProgressManager` + `createStatusReporter` driving `footer#status`
 * - `createResultList` + optional `#reuseTransforms` handoff to `transform-studio`
 * - `registerAppAutomation` and WebMCP `registerViewer`
 * - Clean `pagehide` teardown
 */
export function createRegistrationWorkspace({
  appId,
  title,
  subtitle,
  controlsContract = { about: "#aboutBtn", privacy: "#privacyBtn" },
  mountWorkspace = true,
  examples,
  templateCatalogue,
  createViewer,
  enums = null,
  outputPane = { id: "resliced", label: "Resliced", canvas: "glResliced" },
  meshXRay = 0.08,
  showMmUnit = true,
  createToolbar,
  log,
  info,
  aboutTitle = `About ${title}`,
  onStandalone = null,
  read,
  open,
  onClearSlot = null,
  onPairChange = null,
  brainExtract = null,
  reuseTransforms = null,
  onDownload = null,
  onClearOutput = null,
  onBusyChange = null,
  onCancel = null,
  onAbortTask = null,
  onInit = null,
  onPageHide = null,
  convertDicom = null,
  automationRegister = null,
  readyMessage = "Drag and drop files",
  abortableTasks = false,
  document: doc = globalThis.document,
  window: win = globalThis.window,
}) {
  const $ = (id) => doc.getElementById(id);

  if (mountWorkspace && !doc.querySelector("#controls.nd-imaging-controls")) {
    mountImagingWorkspace({
      document: doc,
      controls: "#controls",
      viewer: "#viewer",
      status: "#status",
      title,
      subtitle,
      controlsContract,
    });
  }

  const outputId = outputPane.id ?? "resliced";
  const outputLabel = outputPane.label ?? "Resliced";
  const outputCanvas = outputPane.canvas ?? "glResliced";

  const viewerGroup = createSyncedViewerGroup({
    document: doc,
    locationEl: "location",
    emptyState: "emptyState",
    viewerErrorEl: "viewerError",
    enums,
    showMmUnit,
    panes: [
      { id: "fixed", label: "Fixed", canvas: "glFixed", createViewer: () => createViewer("fixed"), yoked: true, meshXRay },
      { id: "moving", label: "Moving", canvas: "glMoving", createViewer: () => createViewer("moving"), meshXRay },
      { id: outputId, label: outputLabel, canvas: outputCanvas, createViewer: () => createViewer(outputId), yoked: true, meshXRay },
    ],
    syncPairs: [["fixed", outputId]],
  });

  const { viewers } = viewerGroup;

  const toolbar = createToolbar({
    contrast: viewerGroup.contrastTargets(),
    views: REGISTRATION_VIEWS.map(([id, label], index) => ({
      id,
      label,
      active: index === 0,
      onClick: () => {
        viewerGroup.applyLayout(id);
        toolbar.setActive(id);
      },
    })),
  });
  $("viewer").prepend(toolbar);
  $("viewer").append(log);
  bindInfoTooltips(doc);

  const progress = new ProgressManager({
    barElement: $("progress"),
    textElement: $("statusText"),
    elapsedElement: $("elapsed"),
    cancelElement: $("cancelButton"),
  });
  const status = createStatusReporter({ progress, log });

  if ($("aboutBtn") && $("aboutContent")) {
    $("aboutBtn").onclick = () => info.open(aboutTitle, $("aboutContent"));
  }
  if ($("privacyBtn") && $("privacyContent")) {
    $("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));
  }
  if (onStandalone && $("standaloneBtn")) {
    $("standaloneBtn").onclick = () => onStandalone(info);
  }

  const extractButtons = brainExtract
    ? { fixed: $("fixedExtractButton"), moving: $("movingExtractButton") }
    : null;

  let busy = false;
  let activeTask = null;
  let reuseController = null;
  let currentOutputs = {};
  let currentOutputFile = null;
  let currentReferenceFile = null;

  function setBusy(value) {
    busy = Boolean(value);
    const ready = viewerGroup.isReady();
    const disabled = busy || !ready;
    pair.disabled = disabled;
    if (extractButtons) {
      for (const [slot, button] of Object.entries(extractButtons)) {
        if (button) button.disabled = disabled || !pair[slot] || Boolean(pair[slot].image?.brainExtracted);
      }
    }
    const reuseBtn = $("reuseTransforms");
    if (reuseBtn && reuseTransforms) {
      reuseBtn.disabled = busy || Boolean(reuseController);
    }
    const runBtn = $("runButton");
    if (runBtn) runBtn.disabled = disabled || !pair.ready;
    onBusyChange?.({ busy, viewersReady: ready, pairReady: pair.ready, disabled, pair });
    if (!busy && !abortableTasks) {
      progress.stopTimer(true);
      progress.setCancellable(false);
    }
  }

  function showWarning(text) {
    const el = $("outputWarning");
    if (!el) return;
    if (text) {
      el.textContent = text;
      el.hidden = false;
    } else {
      el.textContent = "";
      el.hidden = true;
    }
  }

  async function clearOutput() {
    reuseController?.abort();
    currentReferenceFile = null;
    const reuseBtn = $("reuseTransforms");
    if (reuseBtn) reuseBtn.hidden = true;
    currentOutputFile = null;
    currentOutputs = {};
    const outSec = $("outputSection");
    if (outSec) outSec.open = false;
    showWarning("");
    $("resultList")?.replaceChildren();
    if (!abortableTasks) progress.setProgress(0);
    await onClearOutput?.();
    await viewerGroup.clearPane(outputId);
  }

  async function perform(message, task, { signal } = {}) {
    if (busy) {
      throw new Error(abortableTasks
        ? "Wait for the current step to finish, or cancel it."
        : "Wait for the current operation to finish.");
    }
    if (!abortableTasks) {
      setBusy(true);
      status(message);
      try {
        return await task();
      } finally {
        setBusy(false);
      }
    }
    const controller = new AbortController();
    const forward = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", forward, { once: true });
    activeTask = controller;
    setBusy(true);
    progress.begin(message);
    status(message);
    try {
      return await task(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) onAbortTask?.();
      const cancelled = controller.signal.aborted || error?.name === "AbortError";
      progress.end(cancelled ? "Cancelled" : errorMessage(error), { success: false });
      throw cancelled && error?.name !== "AbortError" ? new DOMException("Cancelled", "AbortError") : error;
    } finally {
      signal?.removeEventListener("abort", forward);
      activeTask = null;
      setBusy(false);
    }
  }

  async function runTask(message, task, cancelMessage = "Cancelled.") {
    try {
      return await perform(message, task);
    } catch (error) {
      if (abortableTasks && error?.name === "AbortError") status(cancelMessage);
      else status(errorMessage(error), true);
      return undefined;
    }
  }

  const pair = createImagePair({
    examples,
    templates: templatesFor(templateCatalogue, appId),
    read,
    open: async (slot, candidate, ctx) => {
      if (!viewerGroup.isReady()) {
        throw new Error("The image viewers are not ready. Try again after initialization.");
      }
      return open(slot, candidate, { ...ctx, viewers, viewerGroup, log });
    },
    clear: async (slot) => {
      await onClearSlot?.(slot);
      return viewerGroup.clearPane(slot);
    },
    perform,
    onStatus: status,
    onChange: (event) => {
      void clearOutput();
      setBusy(busy);
      if (onPairChange) {
        onPairChange(event, { complete, status });
      } else {
        const state = event[event.slot];
        if (state) status(`${state.image.name} loaded as the ${event.slot} image.`);
      }
    },
  }, doc);
  $("imagePair").replaceWith(pair);
  pair.disabled = true;

  function complete(message) {
    progress.end(message);
    status(message);
  }

  if (brainExtract && extractButtons) {
    async function runBrainExtract(slot) {
      const state = pair[slot];
      if (!state || state.image?.brainExtracted) return;
      const source = state.candidate.file;
      progress.setIndeterminate(`Brain extracting ${source.name} with MindGrab…`);
      status(`Brain extracting ${source.name} with MindGrab…`);
      try {
        const result = await extractBrain({
          file: source,
          assetPath: brainExtract.assetPath,
          segmenter: brainExtract.segmenter,
          onLog: (message) => log.log(message),
        });
        await pair.useWithin(slot, { name: result.file.name, file: result.file, brainExtracted: true });
        progress.setProgress(0);
        status(`${source.name} brain extracted in ${(result.elapsedMs / 1000).toFixed(1)} s (${result.backend}).`);
      } catch (error) {
        progress.setProgress(0);
        throw error;
      }
    }
    for (const [slot, button] of Object.entries(extractButtons)) {
      if (button) {
        button.onclick = () => void runTask(`Brain extracting the ${slot} image…`, () => runBrainExtract(slot));
      }
    }
  }

  if (reuseTransforms && $("reuseTransforms")) {
    $("reuseTransforms").onclick = async () => {
      if (!currentReferenceFile || busy || reuseController) return;
      const controller = new AbortController();
      reuseController = controller;
      $("reuseTransforms").disabled = true;
      try {
        const files = reuseTransforms.getFiles({ referenceFile: currentReferenceFile, outputs: currentOutputs });
        await sendHandoff({
          target: reuseTransforms.target ?? "transform-studio",
          source: { app: appId, title },
          files,
          signal: controller.signal,
        });
      } catch (error) {
        if (!controller.signal.aborted) status(errorMessage(error), true);
      } finally {
        reuseController = null;
        $("reuseTransforms").disabled = busy;
      }
    };
  }

  const results = createResultList({
    element: $("resultList"),
    onView: () => viewers[outputId].drawScene(),
    onDownload: (stage, entry) => {
      if (onDownload) {
        onDownload(stage, entry);
      } else {
        downloadFile(currentOutputs[stage] ?? entry?.file ?? currentOutputFile);
      }
    },
  });

  if ($("cancelButton")) {
    $("cancelButton").onclick = () => {
      if (abortableTasks) {
        status("Cancelling…");
        pair.exampleControl?.cancel();
        activeTask?.abort();
      } else {
        onCancel?.({ status, progress });
      }
    };
  }

  async function init() {
    if (abortableTasks) {
      setBusy(true);
      try {
        await viewerGroup.attach();
        await onInit?.({ viewerGroup, status });
        status(readyMessage);
      } catch (error) {
        status(`Visualization unavailable: ${errorMessage(error)}`, true);
      } finally {
        setBusy(false);
      }
      return;
    }
    await runTask("Initializing image viewers…", async () => {
      await viewerGroup.attach();
      await onInit?.({ viewerGroup, status });
      status(readyMessage);
    });
  }

  win?.addEventListener("pagehide", () => {
    pair.exampleControl?.destroy();
    progress.stopTimer(false);
    onPageHide?.();
    viewerGroup.destroy();
  });

  const initialization = init();

  if (automationRegister) {
    registerAppAutomation({
      app: appId,
      ...(convertDicom ? { convertDicom } : {}),
      operations: {
        register: async (req) => {
          await initialization;
          req.signal.throwIfAborted();
          if (!viewerGroup.isReady()) throw new Error("The image viewers are unavailable.");
          if (!abortableTasks && busy) throw new Error("Wait for the current operation to finish.");
          pair.exampleControl?.reset();
          return automationRegister(req, {
            pair,
            viewers,
            viewerGroup,
            perform,
            setBusy,
            clearOutput,
          });
        },
      },
    });
    viewerGroup.registerViewers(registerViewer, createNiivueAdapter);
  }

  function warnUnextractedInputs() {
    for (const slot of ["fixed", "moving"]) {
      if (!pair[slot]?.image?.brainExtracted) {
        log.log(`The ${slot} image is not brain extracted; scalp can distort the registration.`);
      }
    }
  }

  async function showOutput({
    file,
    rows,
    outputs = null,
    referenceFile = null,
    syncReadout = false,
  }) {
    currentOutputFile = file;
    currentOutputs = outputs ?? { registered: file };
    await viewerGroup.loadPane(outputId, [{ url: file, name: file.name }]);
    if (syncReadout) viewerGroup.syncPaneReadout("fixed", outputId);
    if (referenceFile && reuseTransforms && $("reuseTransforms")) {
      currentReferenceFile = referenceFile;
      $("reuseTransforms").hidden = false;
    }
    results.render(rows ?? { registered: { description: "Registered moving image", file } });
    const outSec = $("outputSection");
    if (outSec) outSec.open = true;
  }

  return {
    $,
    viewers,
    viewerGroup,
    toolbar,
    log,
    info,
    progress,
    status,
    complete,
    pair,
    results,
    perform,
    runTask,
    setBusy,
    isBusy: () => busy,
    isReady: () => viewerGroup.isReady(),
    clearOutput,
    showOutput,
    showWarning,
    warnUnextractedInputs,
    applyLayout: (id) => {
      viewerGroup.applyLayout(id);
      toolbar.setActive(id);
    },
    initialization,
    exports: Object.freeze({ toolbar, log, info, results }),
  };
}
