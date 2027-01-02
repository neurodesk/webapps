// Runs one fastprep session off the main thread. The Rust core (WASM) plans every step; each step runs on its
// browser runtime here: niimath (Emscripten), MindGrab (WebGPU/WebGL2/CPU), Greedy (threaded WASM), SynthSR (ONNX
// Runtime Web), glm (WASM) and meica (WASM; ME-ICA of multi-echo runs). Steps run one at a time to bound peak memory.
import { loadSdc } from "@neurodesk/sdc";
import sdcWasm from "@neurodesk/sdc/wasm?url";
import { runFastprep } from "@neurodesk/fastprep";
import { createOrtWorkerRuntime, fetchModel } from "@neurodesk/webapp-components/worker";
import { loadGreedy } from "@neurodesk/greedy";
import { loadMeica } from "@niivue/meica";
import { runSynthsr } from "@neurodesk/synthsr";
import { chooseBrowserBackend, createBrowserSession } from "@neurodesk/synthsr/browser";
import * as mindgrab from "@brainchop/core";
import { withBackendChoice } from "@neurodesk/runtime-support/mindgrab/backend";
import * as ort from "onnxruntime-web/webgpu";
import ortWasm from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjs from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import synthsrManifest from "../../../models/synthsr.manifest.json";
import fastprepManifest from "../../../models/fastprep.manifest.json";

const threads = Math.min(8, navigator.hardwareConcurrency || 1);
// the MNI template images the core reads, pinned by checksum
const TEMPLATES = fastprepManifest.assets.filter((a) => /^templates\/.*\.nii\.gz$/.test(a.filename));
const post = (message, transfer) => self.postMessage(message, transfer);

const ortRuntime = createOrtWorkerRuntime(ort, {
  wasmPaths: { wasm: ortWasm, mjs: ortMjs },
  maxThreads: 4,
  onLog: (line) => post({ log: line }),
});

// pinned by size and checksum; the Cache API keeps the model and templates for later sessions
const fetchAsset = (manifest, a) =>
  fetchModel({ url: manifest.base_url + a.filename, integrity: { bytes: a.bytes, sha256: a.sha256 } }, { cache: "neurodesk-fastprep-v1" });

let model;
async function synthsr(bytes) {
  await ortRuntime.configure();
  const asset = synthsrManifest.assets.find((a) => a.filename === "synthsr-v2.onnx");
  model ??= fetchAsset(synthsrManifest, asset).then((b) => ({ bytes: b, hash: asset.sha256 }));
  const { buffer } = await runSynthsr({
    buffer: bytes.slice().buffer,
    Tensor: ort.Tensor,
    loadModel: () => model,
    createSession: async (b, _requested, shape) => {
      const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
      const backend = chooseBrowserBackend(adapter, shape);
      post({ log: `SynthSR on ${backend}` });
      return createBrowserSession(ort, b, backend, shape);
    },
  });
  return buffer;
}

self.onmessage = async ({ data }) => {
  const { base, dataset, options } = data;
  try {
    post({ log: `Loading tools (${threads} threads)…` });
    const niimath = (await import(/* @vite-ignore */ `${base}niimath/niimath.js`)).default;
    const greedy = await loadGreedy(`${base}greedy-wasm/greedy_rs_wasm.js`, threads);
    const tpl = await Promise.all(TEMPLATES.map(async (a) => [
      a.filename.slice("templates/".length),
      new Uint8Array(await fetchAsset(fastprepManifest, a)),
    ]));
    const files = await runFastprep({
      dataset,
      templates: tpl,
      runtimes: {
        niimath,
        mindgrab: withBackendChoice(mindgrab),
        mindgrabOptions: { backend: "auto", worker: false, assetPath: `${base}mindgrab/`, timeoutMs: 900_000, onLog: (line) => post({ log: line }) },
        greedy,
        synthsr,
        sdc: () => loadSdc(fetch(sdcWasm)),
        meica: () => loadMeica({ threads: 1, baseUrl: `${base}meica/` }), // loaded on the first multi-echo run
      },
      options: { omp: threads, nprocs: threads, ...options },
      onLog: (line) => post({ log: line }),
      onStep: (argv) => post({ step: argv[0] }),
    });
    const out = [];
    for (const rel of files.list("/out")) out.push([rel, await files.bytes(`/out/${rel}`)]);
    out.push(["work/commands.sh", await files.bytes("/work/commands.sh")]); // where the report says it is
    post({ done: out }, [...new Set(out.map(([, b]) => b.buffer))]); // files may share one buffer
  } catch (error) {
    post({ error: error?.message ?? String(error) });
  }
};
