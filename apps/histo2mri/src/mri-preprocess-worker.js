// In-browser MRI preprocessing, histo2mri v0.2.0 `preprocess-mri` (@neurodesk/histo2mri/
// mri-preprocess): N4 in a worker of its own (src/n4-worker.js, terminated once it returns the
// bias field), SynthSeg 2.0 on WebGPU (the pinned synthseg-2.0.onnx, checked against its size and
// SHA-256), then the mask, crop and resampling in the histo2mri WebAssembly module. The page starts
// one of these only when the raw MRI is prepared here, and terminates it when it is done or
// cancelled, which frees every WebAssembly heap and the GPU session. The File is only read.
//
// In:  { type: "run", file (File), app (string) }
// Out: { type: "progress", fraction, message } / { type: "log", line } … then
//      { type: "done", t1w, mask (gzipped NIfTI ArrayBuffers), sidecar, measurements, details }
//      or { type: "error", message }
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { loadSynthseg, runSynthseg } from "@neurodesk/synthseg";
import { browserRuntime, createBrowserSession } from "@neurodesk/synthseg/browser";
import synthsegWasmUrl from "@neurodesk/synthseg/wasm?url";
import { HmmWasm, compileHmmModule } from "@neurodesk/histo2mri";
import { SYNTHSEG_MODEL, SYNTHSEG_OPTIONS, runMriPreprocess } from "@neurodesk/histo2mri/mri-preprocess";

const progress = (fraction, message) => self.postMessage({ type: "progress", fraction, message });
const log = (line) => self.postMessage({ type: "log", line });

/** N4 on its own worker: the bias field of the shifted T1w, fitted inside the Otsu mask. */
function runN4({ image, mask }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./n4-worker.js", import.meta.url), { type: "module" });
    const settle = (then) => {
      worker.terminate();
      then();
    };
    worker.onmessage = ({ data }) => {
      if (data.type === "log") log(`[N4] ${data.line}`);
      else if (data.type === "done") settle(() => resolve({ bias: data.bias }));
      else if (data.type === "error") settle(() => reject(new Error(`N4 failed: ${data.message}`)));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      settle(() => reject(new Error(event.message || "N4 stopped (out of memory?).")));
    };
    // The T1w is copied (the bias is divided into it afterwards); the mask is handed over.
    worker.postMessage({ image, mask }, [mask.buffer]);
  });
}

async function synthsegModel() {
  const bytes = await fetchModel({ url: SYNTHSEG_MODEL.url, integrity: { bytes: SYNTHSEG_MODEL.bytes, sha256: SYNTHSEG_MODEL.sha256 } }, {
    requestFailureMessage: "Could not download the SynthSeg 2.0 model. Check the connection and try again.",
    onProgress: ({ received, fraction }) => progress(0.32 + 0.06 * Math.min(1, fraction ?? 1), `Loading SynthSeg 2.0 · ${(received / 2 ** 20).toFixed(1)} MB`),
  });
  return { bytes, hash: SYNTHSEG_MODEL.sha256 };
}

async function runSynthsegOnGpu(t1w) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("WebGPU is unavailable in this browser; SynthSeg 2.0 cannot run here.");
  const wasm = await loadSynthseg(fetch(synthsegWasmUrl));
  const result = await runSynthseg({
    buffer: t1w.buffer.slice(t1w.byteOffset, t1w.byteOffset + t1w.byteLength),
    options: { ...SYNTHSEG_OPTIONS },
    wasm,
    loadModel: synthsegModel,
    createSession: createBrowserSession,
    // SynthSeg reports 0–1 of its own run; it is 0.3–0.9 of the preparation.
    onProgress: (fraction, message) => progress(0.3 + 0.6 * fraction, `SynthSeg 2.0 · ${message}`),
    runtime: browserRuntime(),
  });
  return { labels: new Uint8Array(result.buffer), provenance: result.provenance };
}

self.onmessage = async ({ data }) => {
  if (data?.type !== "run") return;
  try {
    const raw = new Uint8Array(await data.file.arrayBuffer());
    const wasm = await HmmWasm.instantiate(await compileHmmModule());
    const result = await runMriPreprocess({
      raw,
      source: data.file.name,
      wasm,
      runN4,
      runSynthseg: runSynthsegOnGpu,
      onProgress: progress,
      onLog: log,
      runtime: { app: data.app, n4: "ANTs N4BiasFieldCorrection 2.6 (WebAssembly, @neurodesk/n4)", synthseg: "@neurodesk/synthseg WebGPU" },
    });
    self.postMessage({
      type: "done",
      t1w: result.t1w.buffer,
      mask: result.mask.buffer,
      sidecar: result.sidecar,
      measurements: result.measurements,
      details: result.details,
      memory: { histo2mriWasmBytes: wasm.memoryBytes },
    }, [result.t1w.buffer, result.mask.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message || String(error) });
  }
};
