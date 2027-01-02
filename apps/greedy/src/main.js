import examples from "../examples.json";
import templateCatalogue from "../../../registry/templates.json";
import * as mindgrab from "@brainchop/core";
import NiiVueGPU, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog, createViewerToolbar, errorMessage, renderCommand } from "@neurodesk/webapp-components/ui";
import { describeNiftiFile } from "@neurodesk/webapp-components/file-io";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { withBackendChoice } from "@neurodesk/runtime-support/mindgrab/backend";
import { gunzip, MIN_REGISTRATION_OVERLAP, prepareNiftiForGreedy } from "@neurodesk/greedy";
import { createRegistrationRunner, createRegistrationWorkspace } from "@neurodesk/registration/workspace";

const $ = (id) => document.getElementById(id);
const { segment } = withBackendChoice(mindgrab);

const registration = createRegistrationRunner({
  createWorker: () => new Worker(new URL("./registration-worker.js", import.meta.url), { type: "module" }),
  onActiveChange: (active) => ws.progress.setCancellable(active),
  workerName: "Greedy",
});

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: "Greedy",
  subtitle: "Browser-native affine and deformable MRI registration",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn", standalone: "#standaloneBtn" },
});

const ws = createRegistrationWorkspace({
  appId: "greedy",
  title: "Greedy",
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
    info.open("Run Greedy in a terminal", $("standaloneContent"));
    info.body.append(renderCommand({
      id: "greedyStandaloneCommands",
      command: [
        "git clone https://github.com/neurodesk/webapps",
        "cd webapps/exes/greedy",
        "cargo build --release -p greedy-rs",
        "./target/release/greedy-rs -d 3 -a -m NMI -i fixed.nii.gz moving.nii.gz -o affine.mat -ia-image-centers -n 100x50x10",
        "./target/release/greedy-rs -d 3 -rf fixed.nii.gz -rm moving.nii.gz registered.nii.gz -r affine.mat",
      ].join("\n"),
    }).root);
  },
  onBusyChange: ({ disabled }) => {
    $("method").disabled = disabled;
  },
  read: async (files) => (await readImageFiles(files)).map((file) => ({ name: file.name, file })),
  open: async (slot, candidate, { signal, viewerGroup, log }) => {
    const desc = await describeNiftiFile(candidate.file);
    signal?.throwIfAborted();
    if (desc.frames > 1) {
      throw new Error(`${candidate.file.name} has ${desc.frames} volumes (4D). Extract a single 3D volume first.`);
    }
    if (desc.dimensionality !== 3) {
      throw new Error(`${candidate.file.name} is ${desc.dimensionality}D. Greedy requires a 3D volume.`);
    }
    const raw = await gunzip(new Uint8Array(await candidate.file.arrayBuffer()));
    signal?.throwIfAborted();
    const prep = prepareNiftiForGreedy(raw, { label: candidate.file.name, allowConstant: false, sanitizeNonFinite: true });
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
  onCancel: () => {
    ws.status("Cancelling registration…");
    registration.cancel();
  },
  onPageHide: () => registration.terminate(),
  convertDicom: runDcm2niix,
  automationRegister: async ({ inputs, parameters, signal, progress }, { pair, setBusy }) => {
    setBusy(true);
    try {
      await pair.useWithin("fixed", { name: inputs.fixed[0].name, file: inputs.fixed[0] }, signal);
      await pair.useWithin("moving", { name: inputs.moving[0].name, file: inputs.moving[0] }, signal);
      $("method").value = parameters.method;
      const result = await register({ moving: inputs.moving[0], fixed: inputs.fixed[0], method: parameters.method, signal, progress });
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
  method = $("method").value,
  signal,
  progress = () => {},
} = {}) {
  if (!moving || !fixed) throw new Error("Choose both moving and fixed images.");
  signal?.throwIfAborted();
  ws.warnUnextractedInputs();
  const started = performance.now();
  ws.progress.begin("Starting Greedy registration", { cancellable: true });
  try {
    const data = await registration.run(fixed, moving, method, (next) => {
      ws.status(next);
      progress({ message: next });
    }, signal);
    signal?.throwIfAborted();
    const stem = moving.name.replace(/\.nii(\.gz)?$/i, "");
    const output = new File([data.image], `${stem}_registered.nii.gz`);
    await ws.showOutput({ file: output });
    signal?.throwIfAborted();
    const elapsed = ((performance.now() - started) / 1000).toFixed(1);
    const overlap = data.overlap;
    const notices = data.notices ?? [];
    const lowOverlap = overlap && (overlap.outputConstant || overlap.overlapFraction < MIN_REGISTRATION_OVERLAP);
    let warning = null;
    if (lowOverlap) {
      const pct = Math.round(overlap.overlapFraction * 100);
      warning = overlap.outputConstant
        ? "Warning: registration diverged — the resliced output has no foreground signal (0% overlap)."
        : `Warning: registration may have diverged — only ${pct}% foreground overlap.`;
    }
    const banner = [warning, ...notices].filter(Boolean).join(" ");
    ws.showWarning(banner);
    ws.complete(banner
      ? (warning ? `${banner} (${elapsed} s)` : `Registration complete in ${elapsed} s · ${notices.join(" ")}`)
      : `Registration complete in ${elapsed} s`);
    return {
      artifacts: [
        { role: "registered", file: output },
        { role: "affine", file: new File([data.matrix], `${stem}_affine.mat`, { type: "text/plain" }) },
        ...(data.warp ? [{ role: "warp", file: new File([data.warp], `${stem}_warp.nii.gz`) }] : []),
      ],
      provenance: {
        algorithm: "Greedy",
        implementation: "greedy-rs-wasm",
        method,
        metric: "NMI",
        iterations: "100x50x10",
        elapsedMs: performance.now() - started,
        ...(overlap ? { overlapFraction: Number(overlap.overlapFraction.toFixed(4)) } : {}),
        ...(notices.length ? { notices } : {}),
        ...(warning ? { warning } : {}),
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
$("method").onchange = () => void ws.runTask("Changing registration method…", ws.clearOutput);

export default ws.exports;
