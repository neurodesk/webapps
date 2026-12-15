// A module worker that runs the threaded topup build. Serve the build (packages/topup/wasm/, made
// by build:wasm) unbundled, with its snippets/ folder, and pass its glue URL.
//   in:  { moduleUrl, threads, image, acqparams, config?, overrides?, gzip? }
//   out: { log } for each --verbose line, then { result } or { error }
//        result: { fieldcoef, field, corrected, correctedMean, movpar }
// The page cancels a run by terminating the worker.
import { loadTopup, runTopup } from "./index.js";

let ready = null;

self.onmessage = async ({ data: { moduleUrl, threads, ...args } }) => {
  try {
    ready ??= loadTopup(moduleUrl, threads);
    const api = await ready;
    const result = runTopup({ api, ...args, onLog: (line) => self.postMessage({ log: line }) });
    const transfer = [result.fieldcoef, result.field, result.corrected, result.correctedMean].map((b) => b.buffer);
    self.postMessage({ result }, transfer);
  } catch (error) {
    self.postMessage({ error: error?.message ?? String(error) });
  }
};
