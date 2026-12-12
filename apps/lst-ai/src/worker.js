import * as ort from "onnxruntime-web/webgpu";
import wasmURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmModuleURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { runSynthstrip } from "@neurodesk/synthstrip";
import { createBrowserSession as createStripSession } from "@neurodesk/synthstrip/browser";
import { loadSynthseg, runSynthseg } from "@neurodesk/synthseg";
import { createBrowserSession as createSynthsegSession } from "@neurodesk/synthseg/browser";
import synthsegWasmURL from "@neurodesk/synthseg/wasm?url";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { runLstAi } from "@neurodesk/lst-ai";
import { LST_ATLAS, modelsForMode, SYNTHSEG, SYNTHSTRIP } from "@neurodesk/lst-ai/assets";
import { runModelInBrowser } from "@neurodesk/lst-ai/browser";
import { buildLstResults } from "@neurodesk/lst-ai/results";

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message, channel = "technical") => self.postMessage({ type: "log", message, channel });

async function download(asset, label, from, to) {
  progress(from, `Downloading ${label}…`);
  return fetchModel({ url: asset.url, integrity: { bytes: asset.bytes, sha256: asset.sha256 } }, {
    onProgress: ({ fraction }) => progress(from + (to - from) * (fraction || 0), `Downloading ${label}…`),
  });
}

function createGreedyWorkerClient(baseUrl) {
  const workerUrl = new URL("lst-ai-runtime/greedy/src/worker.js", baseUrl);
  const wasmUrl = new URL("lst-ai-runtime/greedy/wasm-single/greedy_rs_wasm_bg.wasm", baseUrl).href;
  const sub = new Worker(workerUrl, { type: "module" });
  let nextId = 1;
  const pending = new Map();
  sub.onmessage = ({ data }) => {
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.error) entry.reject(new Error(data.error));
    else entry.resolve(data.result);
  };
  sub.onerror = (event) => {
    const err = new Error(event.message || "Greedy worker failed");
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };
  const call = (method, args) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    sub.postMessage({ id, method, wasm: wasmUrl, ...args });
  });
  return {
    rigid: (args) => call("rigid", args),
    resliceAffine: (args) => call("resliceAffine", args),
    resliceChain: (args) => call("resliceChain", args),
    dispose: () => sub.terminate(),
  };
}

self.onmessage = async ({ data: job }) => {
  try {
    const [t1Buffer, flairBuffer] = await Promise.all([
      job.t1File.arrayBuffer(),
      job.flairFile.arrayBuffer(),
    ]);
    const models = modelsForMode(job.mode);
    log(`LST-AI ${job.mode} (${models.map((m) => m.variant).join(", ")}), regions=${job.annotate}, backend=${job.backend}`);

    const drivers = {
      loadAtlas: async (key) => new Uint8Array(await download(LST_ATLAS[key], `MNI152 ${key} atlas`, 0.05, 0.09)),
      createGreedy: async () => createGreedyWorkerClient(job.baseUrl),
      stripBrain: async (mniT1Vol, prog) => {
        const res = await runSynthstrip({
          volume: mniT1Vol,
          loadModel: async () => ({
            bytes: await download(SYNTHSTRIP, "SynthStrip brain extraction model", 0.27, 0.30),
            hash: SYNTHSTRIP.sha256,
          }),
          createSession: (bytes, dims) => createStripSession(bytes, dims, ort),
          Tensor: ort.Tensor,
          onProgress: prog,
        });
        return res.mask.data;
      },
      segmentModel: async (modelSpec, inputTensor, dims, prog) => {
        const bytes = await download(modelSpec, `LST-AI ${modelSpec.variant}`, 0.42, 0.45);
        return runModelInBrowser({
          bytes,
          graph: modelSpec.graph,
          inputData: inputTensor,
          dims,
          backend: job.backend,
          ort,
          onProgress: prog,
          onLog: (msg) => log(msg, "technical"),
        });
      },
      runSynthseg: async (mniT1Bytes, prog) => {
        const wasm = await loadSynthseg(fetch(synthsegWasmURL));
        const res = await runSynthseg({
          buffer: mniT1Bytes.buffer.slice(mniT1Bytes.byteOffset, mniT1Bytes.byteOffset + mniT1Bytes.byteLength),
          options: { fast: true, ct: false },
          wasm,
          loadModel: async () => ({
            bytes: await download(SYNTHSEG, "SynthSeg 2.0 model", 0.84, 0.86),
            hash: SYNTHSEG.sha256,
          }),
          createSession: createSynthsegSession,
          onProgress: prog,
        });
        return new Uint8Array(res.buffer);
      },
    };

    const run = await runLstAi({
      t1Buffer,
      flairBuffer,
      models,
      options: {
        skullStripped: Boolean(job.skullStripped),
        threshold: job.threshold,
        lesionThresholdMm3: job.lesionThresholdMm3,
        annotation: job.annotate,
      },
      drivers,
      onProgress: progress,
      onLog: (msg) => log(msg, "technical"),
    });

    const outputs = buildLstResults(run);
    const transfer = [outputs.mask, outputs.probability];
    if (outputs.annotated) transfer.push(outputs.annotated);
    for (const item of outputs.modelProbabilities) transfer.push(item.buffer);

    self.postMessage({
      type: "result",
      ...outputs,
      provenance: run.provenance,
    }, transfer);
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message || String(error) });
  }
};
