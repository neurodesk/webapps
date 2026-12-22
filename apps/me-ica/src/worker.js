// Runs @niivue/meica's single-threaded WebAssembly off the page thread (copy-runtime.mjs stages
// only dist/single). When motion correction is enabled, prepareMoco runs niimath (Emscripten)
// and brainchop-mindgrab (@brainchop/core) first through @neurodesk/pipeline-drivers. One job
// per worker: the page terminates the worker to cancel.
import { loadMeica, prepareMoco, runMeica } from "@niivue/meica";
import { mindgrabDriver, niimathDriver } from "@neurodesk/pipeline-drivers/drivers";
import { withBackendChoice } from "@neurodesk/runtime-support/mindgrab/backend";
import * as mindgrab from "@brainchop/core";

const encode = (text) => new TextEncoder().encode(text);

self.onmessage = async ({ data }) => {
  try {
    const base = data.base ?? new URL("../", self.location.href).href;
    self.postMessage({ phase: "Starting single-threaded" });
    const api = await loadMeica({ threads: 1, baseUrl: `${base}meica-wasm/` });
    let echoes = data.echoes.map((e) => ({ name: e.name, bytes: new Uint8Array(e.buffer) }));
    let mask = data.mask ? new Uint8Array(data.mask) : undefined;
    let options = { ...data.options };
    const extraFiles = [];

    if (data.moco) {
      self.postMessage({ phase: "Loading niimath and MindGrab" });
      const niimath = (await import(/* @vite-ignore */ `${base}niimath/niimath.js`)).default;
      const runNiimath = niimathDriver(niimath);
      const runMindgrab = mindgrabDriver(withBackendChoice(mindgrab), {
        backend: "auto",
        worker: false,
        assetPath: `${base}mindgrab/`,
        timeoutMs: 900_000,
        onLog: (line) => self.postMessage({ phase: line }),
      });
      let resampled = 0;
      const run = async (argv, ctx) => {
        if (argv[0] === "niimath") {
          if (argv.includes("-boldref")) self.postMessage({ phase: "Estimating BOLD reference and head motion (niimath)" });
          else if (argv.includes("-resample")) self.postMessage({ phase: `Resampling echo ${++resampled} of ${echoes.length} (niimath)` });
          return runNiimath(argv, ctx);
        }
        if (argv[0] === "brainchop-mindgrab") {
          self.postMessage({ phase: "Extracting brain mask (MindGrab)" });
          return runMindgrab(argv, ctx);
        }
        throw new Error(`Unexpected moco tool: ${argv[0]}`);
      };
      const prepared = await prepareMoco({ api, echoes, run, mask, options });
      echoes = prepared.echoes;
      mask = prepared.mask;
      options = prepared.options;
      extraFiles.push({ name: "desc-mocoConfounds_timeseries.tsv", bytes: encode(prepared.confounds) });
      if (!data.mask && prepared.mask) {
        extraFiles.push({ name: "desc-brain_mask.nii.gz", bytes: new Uint8Array(prepared.mask) });
      }
    }

    const { summary, files } = runMeica({
      api,
      echoes,
      tes: data.tes,
      options,
      mask,
      onProgress: (phase) => self.postMessage({ phase }),
    });
    const allFiles = [...files, ...extraFiles];
    const buffers = [...new Set(allFiles.map((f) => f.bytes.buffer))];
    const report = {
      ...summary,
      ...(options.dummy_scans ? { dummy_scans: options.dummy_scans } : {}),
    };
    self.postMessage({
      summary: report,
      files: allFiles.map((f) => ({ name: f.name, buffer: f.bytes.buffer })),
    }, buffers);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
