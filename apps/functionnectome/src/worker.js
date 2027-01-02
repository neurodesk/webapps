// Dedicated Web Worker for Functionnectome prior loading and frame-by-frame projection.
// Terminated immediately via WorkerSession.terminate() when the user cancels.

import { fetchModel } from "@neurodesk/webapp-components/worker";
import { inflateGzip } from "@neurodesk/webapp-components/file-io";
import { BUILTIN_PRIOR_ASSETS } from "./config.js";
import { buildSchaeferEnigmaPrior, parseSchaeferLabelsCsv } from "./tvx-prior.js";
import { loadCustomH5Prior } from "./h5-prior.js";
import { runFunctionnectomePipeline } from "./pipeline.js";

let cachedBuiltinPriorPromise = null;

async function getBuiltinPrior(progress) {
  if (!cachedBuiltinPriorPromise) {
    cachedBuiltinPriorPromise = (async () => {
      const { enigmaTvx, schaeferAtlas, schaeferLabels } = BUILTIN_PRIOR_ASSETS;
      progress(0.05, "Fetching ENIGMA Symmetric tractography atlas…");
      const [tvxGzBuf, schBuf, lblBuf] = await Promise.all([
        fetchModel(
          { url: enigmaTvx.url, integrity: { bytes: enigmaTvx.bytes, sha256: enigmaTvx.sha256 } },
          {
            onProgress: ({ fraction }) =>
              progress(
                0.05 + 0.45 * (fraction ?? 0),
                `Fetching ENIGMA Symmetric atlas · ${Math.round((fraction ?? 0) * 100)}%`,
              ),
          },
        ),
        fetchModel({
          url: schaeferAtlas.url,
          integrity: { bytes: schaeferAtlas.bytes, sha256: schaeferAtlas.sha256 },
        }),
        fetchModel({
          url: schaeferLabels.url,
          integrity: { bytes: schaeferLabels.bytes, sha256: schaeferLabels.sha256 },
        }),
      ]);

      progress(0.55, "Building Schaefer-100 × ENIGMA Symmetric regionwise priors…");
      const tvxBytes = await inflateGzip(new Uint8Array(tvxGzBuf));
      const labelMap = parseSchaeferLabelsCsv(new TextDecoder().decode(lblBuf));
      return buildSchaeferEnigmaPrior({
        tvxBytes,
        schaeferNiiBytes: schBuf,
        labelMap,
      });
    })().catch((err) => {
      cachedBuiltinPriorPromise = null;
      throw err;
    });
  }
  return cachedBuiltinPriorPromise;
}

self.onmessage = async (event) => {
  const { type, id, payload } = event.data || {};
  if (type !== "run") return;

  const progress = (fraction, message) => {
    self.postMessage({ type: "progress", id, fraction, message });
  };

  try {
    let prior;
    if (payload.priorMode === "custom-h5") {
      if (!payload.customH5File) {
        throw new Error("Select a Functionnectome regionwise HDF5 (.h5) prior file.");
      }
      progress(0.05, `Opening custom HDF5 prior (${payload.customH5File.name})…`);
      const h5wasmModule = await import("h5wasm");
      const h5wasm = h5wasmModule.default || h5wasmModule;
      prior = await loadCustomH5Prior(payload.customH5File, {
        h5wasm,
        onProgress: (frac, msg) => progress(0.05 + 0.5 * frac, msg),
      });
    } else {
      prior = await getBuiltinPrior(progress);
    }

    progress(0.65, "Projecting grey-matter signal onto white-matter circuits…");
    const result = await runFunctionnectomePipeline({
      boldBytes: payload.boldBytes,
      boldName: payload.boldName,
      prior,
      wmMaskBytes: payload.wmMaskBytes || null,
      maskOutput: payload.maskOutput !== false,
      allowResample: payload.allowResample === true,
      onProgress: (frac, done, total) => {
        const msg =
          total > 1
            ? `Projecting frame ${done}/${total}…`
            : "Projecting white-matter circuit map…";
        progress(0.65 + 0.33 * frac, msg);
      },
    });

    const transfers = [
      result.files.functionnectome.buffer,
      result.files.sumPmap.buffer,
    ];
    self.postMessage({ type: "done", id, result }, transfers);
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
