import * as ort from "onnxruntime-web/webgpu";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { createN4 } from "@neurodesk/n4";
import n4ModuleUrl from "@neurodesk/n4/module?url";
import n4WasmUrl from "@neurodesk/n4/wasm?url";
import { createNiftyRegRunner } from "@neurodesk/niftyreg";
import niftyregModuleUrl from "@neurodesk/niftyreg/module?url";
import niftyregWasmUrl from "@neurodesk/niftyreg/wasm?url";
import { createHmcRegistration } from "@neurodesk/hmc-registration";
import hmcModuleUrl from "@neurodesk/hmc-registration/module?url";
import hmcWasmUrl from "@neurodesk/hmc-registration/wasm?url";
import { createLayniiRunner } from "@neurodesk/laynii";
import layniiModuleUrl from "@neurodesk/laynii/module?url";
import layniiWasmUrl from "@neurodesk/laynii/wasm?url";
import {
  createAnts2D,
  indexManifestAssets,
  runHippUnfold,
  upstreamN4BuildArguments,
} from "@neurodesk/hippunfold";
import initHippWasm, * as hippWasm from "@neurodesk/hippunfold/module";
import hippWasmUrl from "@neurodesk/hippunfold/wasm?url";
import ants2dModuleUrl from "@neurodesk/hippunfold/ants2d-module?url";
import ants2dWasmUrl from "@neurodesk/hippunfold/ants2d-wasm?url";
import manifestJson from "../../../models/hippunfold.manifest.json";

ort.env.wasm.wasmPaths = { wasm: ortWasmUrl, mjs: ortMjsUrl };
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(8, navigator.hardwareConcurrency || 1)
  : 1;

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message) => self.postMessage({ type: "log", message });

const manifestMap = indexManifestAssets(manifestJson);
let kernelsPromise = null;

async function fetchBinary(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to load WASM binary ${url} (${resp.status})`);
  return new Uint8Array(await resp.arrayBuffer());
}

async function importEmscripten(url) {
  const resolved = new URL(url, self.location.href).href;
  const mod = await import(/* @vite-ignore */ resolved);
  return mod.default;
}

async function getKernels() {
  if (!kernelsPromise) {
    kernelsPromise = (async () => {
      progress(0.01, "Initializing WebAssembly kernels…");
      const [
        n4Bin, nrBin, hmcBin, lnBin, ants2dBin, hippBin,
        createN4Module, createNiftyRegModule, createHmcModule, createLayNiiModule, createAnts2DModule,
      ] = await Promise.all([
        fetchBinary(n4WasmUrl),
        fetchBinary(niftyregWasmUrl),
        fetchBinary(hmcWasmUrl),
        fetchBinary(layniiWasmUrl),
        fetchBinary(ants2dWasmUrl),
        fetchBinary(hippWasmUrl),
        importEmscripten(n4ModuleUrl),
        importEmscripten(niftyregModuleUrl),
        importEmscripten(hmcModuleUrl),
        importEmscripten(layniiModuleUrl),
        importEmscripten(ants2dModuleUrl),
      ]);
      await initHippWasm({ module_or_path: hippBin });
      const [n4, niftyreg, ants3d, laynii] = await Promise.all([
        createN4({
          createModule: createN4Module,
          wasmBinary: n4Bin,
          buildArguments: upstreamN4BuildArguments,
          onLog: log,
        }),
        createNiftyRegRunner({
          createModule: createNiftyRegModule,
          wasmBinary: nrBin,
          onLog: log,
        }),
        createHmcRegistration({
          createModule: createHmcModule,
          wasmBinary: hmcBin,
          onLog: log,
        }),
        createLayniiRunner({
          createModule: createLayNiiModule,
          wasmBinary: lnBin,
          onLog: log,
        }),
      ]);
      const ants2d = createAnts2D({
        createModule: createAnts2DModule,
        wasmBinary: ants2dBin,
        onLog: log,
      });
      return { n4, niftyreg, ants3d, ants2d, laynii, wasm: hippWasm, ort };
    })();
  }
  return kernelsPromise;
}

function createWorkerAssets() {
  const cache = new Map();
  let fetchQueue = Promise.resolve();

  async function fetchWithBackoff(url, entry, key, signal) {
    const maxAttempts = 5;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal?.throwIfAborted();
      try {
        return await fetchModel(
          {
            url,
            integrity: entry.sha256 ? { bytes: entry.bytes, sha256: entry.sha256 } : undefined,
          },
          {
            signal,
            retries: 3,
            onProgress: ({ fraction }) => {
              if (key.startsWith("model:")) {
                log(`Downloading ${entry.filename}: ${Math.round((fraction || 0) * 100)}%`);
              }
            },
          },
        );
      } catch (err) {
        if (err?.name === "AbortError" || signal?.aborted) throw err;
        lastError = err;
        if (attempt < maxAttempts) {
          const delayMs = 1000 * 2 ** (attempt - 1);
          log(`Fetch retry ${attempt}/${maxAttempts - 1} for ${entry.filename || key} in ${delayMs}ms (${err?.message || err})`);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }
    throw lastError;
  }

  async function loadAsset(key, { signal } = {}) {
    if (cache.has(key)) return cache.get(key);
    const entry = manifestMap[key];
    if (!entry) throw new Error(`Unknown HippUnfold asset: ${key}`);
    const url = entry.url || `${manifestJson.base_url}${entry.filename}`;
    // Serialize uncached network fetches to avoid triggering Hugging Face burst rate limits (HTTP 429).
    const run = async () => {
      if (cache.has(key)) return cache.get(key);
      log(`Fetching ${entry.filename || key}…`);
      const bytes = await fetchWithBackoff(url, entry, key, signal);
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (!key.startsWith("model:")) {
        cache.set(key, u8);
      }
      return u8;
    };
    const p = fetchQueue.then(run, run);
    fetchQueue = p.catch(() => {});
    return p;
  }
  async function loadText(key, opts) {
    let bytes = await loadAsset(key, opts);
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return new TextDecoder().decode(bytes);
  }
  return { loadAsset, loadText };
}

self.onmessage = async ({ data: job }) => {
  try {
    const kernels = await getKernels();
    const assets = createWorkerAssets();
    const imageBytes = new Uint8Array(await job.file.arrayBuffer());
    const executionProviders =
      job.backend === "wasm"
        ? ["wasm"]
        : job.backend === "webgpu"
          ? ["webgpu"]
          : ["webgpu", "wasm"];
    const hemispheres =
      job.hemispheres === "L" ? ["L"] : job.hemispheres === "R" ? ["R"] : ["L", "R"];

    const result = await runHippUnfold({
      imageBytes,
      subjectId: job.subjectId,
      model: job.model,
      templateContrast: job.model === "synthseg" ? job.templateContrast : null,
      hemispheres,
      density: job.density,
      runN4: job.runN4,
      shapeInjection: job.shapeInjection,
      unfoldReg: job.unfoldReg,
      includeDentate: job.includeDentate,
      ensemble: Number(job.folds) === 5,
      executionProviders,
      kernels,
      assets,
      onProgress: ({ fraction, message }) => progress(fraction, message),
      onLog: log,
    });

    self.postMessage({ type: "done", result });
  } catch (error) {
    self.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
