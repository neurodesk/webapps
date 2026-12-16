// Module worker that runs @neurodesk/pepolar (threaded when cross-origin isolated, single-threaded
// otherwise). The caller stages packages/pepolar/wasm/{threads,single} unbundled and passes both
// glue URLs. Cancelling terminates this worker and any Rayon pool workers it owns.
//   in:  { threadsUrl, singleUrl, threads, image, acqparams, options?, gzip? }
//   out: { log } per progress line, then { result, threads } or { error }
import { loadPepolar, runPepolar } from "./index.js";

let ready = null;

self.onmessage = async ({ data: { threadsUrl, singleUrl, threads, ...args } }) => {
  try {
    ready ??= loadPepolar({ threadsUrl, singleUrl, threads });
    const loaded = await ready;
    const result = runPepolar({
      api: loaded.api,
      ...args,
      onLog: (line) => self.postMessage({ log: line }),
    });
    const transfer = [result.field, result.fieldcoef, result.corrected, result.correctedMean].map((b) => b.buffer);
    self.postMessage({ result, threads: loaded.threads }, transfer);
  } catch (error) {
    self.postMessage({ error: error?.message ?? String(error) });
  }
};
