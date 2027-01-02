import examples from "../examples.json";
import templateCatalogue from "../../../registry/templates.json";
import * as mindgrab from "@brainchop/core";
import NiiVueGPU, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog, createViewerToolbar, errorMessage, renderCommand } from "@neurodesk/webapp-components/ui";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io";
import { artifactFiles } from "@neurodesk/ants/outputs";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { withBackendChoice } from "@neurodesk/runtime-support/mindgrab/backend";
import { inflateNifti } from "@neurodesk/registration";
import { prepareNiftiForItk } from "@neurodesk/registration/nifti";
import { createRegistrationRunner, createRegistrationWorkspace } from "@neurodesk/registration/workspace";

const $ = (id) => document.getElementById(id);
const { segment } = withBackendChoice(mindgrab);

const TRANSFORM_ROWS = {
  affine: { description: "Affine transform (.mat)" },
  warp: { description: "Forward warp" },
  "inverse-warp": { description: "Inverse warp" },
};

const registration = createRegistrationRunner({
  createWorker: () => new Worker(new URL("./registration-worker.js", import.meta.url), { type: "module" }),
  onLog: (line) => ws.log.log(line),
  onActiveChange: (active) => ws.progress.setCancellable(active),
  workerName: "ANTs",
});

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "ANTs",
  subtitle: "Browser-native SyN registration with ANTs",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn", standalone: "#standaloneBtn" },
});

const ws = createRegistrationWorkspace({
  appId: "ants",
  title: "ANTs",
  mountWorkspace: false,
  examples,
  templateCatalogue,
  createViewer: () => new NiiVueGPU({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] }),
  enums: { SLICE_TYPE, MULTIPLANAR_TYPE, SHOW_RENDER },
  createToolbar: ({ contrast, views }) => createViewerToolbar({
    contrast,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
    views,
  }),
  log: createConsole({ id: "technicalLog" }),
  info: createInfoDialog({ id: "infoDialog" }),
  readyMessage: "Drag and drop files",
  onStandalone: (info) => {
    info.open("Run ANTs in a terminal", $("standaloneContent"));
    info.body.append(renderCommand({
      id: "antsStandaloneCommands",
      command: [
        "antsRegistration --dimensionality 3 --float 1 --random-seed 42 \\",
        "  -r [fixed.nii.gz,moving.nii.gz,1] \\",
        "  --metric mattes[fixed.nii.gz,moving.nii.gz,1,32,regular,0.2] --transform Affine[0.25] \\",
        "  --convergence 2100x1200x1200x0 --smoothing-sigmas 3x2x1x0 --shrink-factors 4x2x2x1 \\",
        "  --metric mattes[fixed.nii.gz,moving.nii.gz,1,32] --transform SyN[0.2,3,0] \\",
        "  --convergence [40x20x0,1e-7,8] --smoothing-sigmas 2x1x0 --shrink-factors 4x2x1 \\",
        "  -u 0 -z 1 --output [result-,registered.nii.gz]",
        "antsApplyTransforms -d 3 -i moving.nii.gz -r fixed.nii.gz -o registered.nii.gz \\",
        "  -t result-1Warp.nii.gz -t result-0GenericAffine.mat",
      ].join("\n"),
    }).root);
  },
  read: async (files) => (await readImageFiles(files)).map((file) => ({ name: file.name, file })),
  open: async (slot, candidate, { signal, viewerGroup, log }) => {
    const desc = await describeNiftiFile(candidate.file);
    signal?.throwIfAborted();
    if (desc.frames > 1) {
      throw new Error(`${candidate.file.name} has ${desc.frames} volumes (4D). Extract a single 3D volume first.`);
    }
    if (desc.dimensionality !== 3) {
      throw new Error(`${candidate.file.name} is ${desc.dimensionality}D. ANTs requires a 3D volume.`);
    }
    const raw = await inflateNifti(await candidate.file.arrayBuffer());
    signal?.throwIfAborted();
    const prep = prepareNiftiForItk(raw, { label: candidate.file.name, allowConstant: false, sanitizeNonFinite: true });
    for (const notice of prep.notices) log.log(notice);
    const displayFile = prep.nonFiniteCount > 0
      ? new File([prep.bytes], candidate.file.name.replace(/\.gz$/i, ""))
      : candidate.file;
    await viewerGroup.loadPane(slot, [{ url: displayFile, name: candidate.file.name }], { signal });
    const brainExtracted = candidate.brainExtracted ?? false;
    return { ...desc, brainExtracted, note: brainExtracted ? "brain extracted" : "not brain extracted" };
  },
  brainExtract: {
    segmenter: segment,
    assetPath: `${import.meta.env.BASE_URL}brainchop/`,
  },
  reuseTransforms: {
    target: "transform-studio",
    getFiles: ({ referenceFile, outputs }) => [referenceFile, outputs.affine, outputs.warp, outputs["inverse-warp"]],
  },
  onCancel: () => {
    ws.status("Cancelling registration…");
    registration.cancel();
  },
  onPageHide: () => registration.terminate(),
  convertDicom: runDcm2niix,
  automationRegister: async ({ inputs, signal, progress }, { pair, setBusy }) => {
    setBusy(true);
    try {
      await pair.useWithin("fixed", { name: inputs.fixed[0].name, file: inputs.fixed[0] }, signal);
      await pair.useWithin("moving", { name: inputs.moving[0].name, file: inputs.moving[0] }, signal);
      const result = await register({ moving: inputs.moving[0], fixed: inputs.fixed[0], signal, progress });
      signal.throwIfAborted();
      if (!result) throw new DOMException("Registration cancelled", "AbortError");
      return result;
    } finally {
      setBusy(false);
    }
  },
});

async function register({
  moving = ws.pair.moving?.candidate.file,
  fixed = ws.pair.fixed?.candidate.file,
  signal,
  progress = () => {},
} = {}) {
  if (!moving || !fixed) throw new Error("Choose both moving and fixed images.");
  signal?.throwIfAborted();
  ws.warnUnextractedInputs();
  const started = performance.now();
  ws.progress.begin("Starting ANTs registration", { cancellable: true });
  try {
    const data = await registration.run(fixed, moving, (next) => {
      ws.status(next);
      progress({ message: next });
    }, signal);
    signal?.throwIfAborted();
    const files = artifactFiles(moving.name, { warped: data.image, transforms: data.transforms });
    const outputs = Object.fromEntries(files.map(({ role, name, bytes }) => [role, new File([bytes], name)]));
    const output = outputs.registered;
    await ws.showOutput({
      file: output,
      outputs,
      referenceFile: fixed,
      rows: { registered: { description: "Registered moving image", file: output }, ...TRANSFORM_ROWS },
    });
    signal?.throwIfAborted();
    const elapsed = ((performance.now() - started) / 1000).toFixed(1);
    const notices = data.notices ?? [];
    ws.showWarning(notices.join(" "));
    ws.complete(notices.length ? `Registration complete in ${elapsed} s · ${notices.join(" ")}` : `Registration complete in ${elapsed} s`);
    return {
      artifacts: Object.entries(outputs).map(([role, file]) => ({ role, file })),
      provenance: {
        algorithm: "ANTs SyN",
        implementation: "@neurodesk/registration",
        seed: 42,
        affineIterations: "2100x1200x1200x0",
        synIterations: "40x20x0",
        elapsedMs: performance.now() - started,
        ...(notices.length ? { notices } : {}),
      },
    };
  } catch (error) {
    ws.progress.end(errorMessage(error), { success: false });
    signal?.throwIfAborted();
    if (error?.name === "AbortError" || errorMessage(error) === "Cancelled") {
      ws.status("Registration cancelled. Your images are unchanged.");
      return;
    }
    throw new Error(`Registration failed: ${errorMessage(error)}`);
  }
}

$("runButton").onclick = () => void ws.runTask("Starting registration…", async () => {
  await ws.clearOutput();
  await register();
});

export default ws.exports;
