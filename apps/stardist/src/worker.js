// One StarDist run: download (or reuse) the checksummed ONNX model, predict on the WebAssembly
// backend tile by tile, then NMS, labels and measurements in src/stardist.js (2D) or
// src/stardist3d.js (3D). The page starts a new worker per run and terminates it to cancel.
import * as ort from "onnxruntime-web/webgpu";
import wasmURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmModuleURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { resolveModel } from "./config.js";
import { segment } from "./stardist.js";
import { segment3D } from "./stardist3d.js";

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;
// Suppress benign ORT opset-13 UpsampleBase deprecation warnings printed to stderr/console.error.
ort.env.logLevel = "error";

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message) => self.postMessage({ type: "log", message });

self.onmessage = async ({ data: job }) => {
  try {
    const spec = resolveModel(job.model);
    progress(0, `Downloading StarDist ${spec.name}…`);
    const fetched = performance.now();
    const model = await fetchModel({ url: spec.url, integrity: { bytes: spec.bytes, sha256: spec.sha256 } }, {
      onProgress: ({ fraction }) => progress(0.1 * (fraction || 0), `Downloading StarDist ${spec.name} · ${Math.floor(100 * (fraction || 0))} %`),
    });
    log(`Model ${spec.name} ready in ${((performance.now() - fetched) / 1000).toFixed(1)} s`);
    const session = await ort.InferenceSession.create(model, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
      logSeverityLevel: 3,
    });
    log(`ONNX Runtime ${ort.env.versions?.web ?? ""} on WebAssembly, ${ort.env.wasm.numThreads} threads`);
    const started = performance.now();
    let result;
    try {
      if (spec.ndim === 3) {
        const run = async (tile, depth, height, width) => {
          const output = await session.run({ [spec.input]: new ort.Tensor("float32", tile, [1, depth, height, width, spec.channels]) });
          return { prob: output.prob.data, dist: output.dist.data };
        };
        result = await segment3D(job.image, job.depth, job.height, job.width, spec, {
          pmin: spec.normalization.pmin,
          pmax: spec.normalization.pmax,
          probThresh: job.probThresh,
          nmsThresh: job.nmsThresh,
          nTiles: job.nTiles,
          run,
          onTile: (done, total) => progress(0.1 + 0.8 * done / total, total > 1 ? `Predicting 3D · tile ${done} of ${total}` : "Predicting 3D"),
          onStage: (stage, count) => {
            if (stage === "nms") {
              log(`${count} candidate polyhedra above probability ${job.probThresh}`);
              progress(0.9, "Suppressing overlapping polyhedra…");
            } else {
              progress(0.97, `Drawing ${count} 3D nuclei…`);
            }
          },
        });
      } else {
        const run = async (tile, height, width) => {
          const output = await session.run({ [spec.input]: new ort.Tensor("float32", tile, [1, height, width, spec.channels]) });
          return { prob: output.prob.data, dist: output.dist.data };
        };
        result = await segment(job.image, job.height, job.width, spec, {
          pmin: spec.normalization.pmin,
          pmax: spec.normalization.pmax,
          probThresh: job.probThresh,
          nmsThresh: job.nmsThresh,
          nTiles: job.nTiles,
          run,
          onTile: (done, total) => progress(0.1 + 0.8 * done / total, total > 1 ? `Predicting · tile ${done} of ${total}` : "Predicting"),
          onStage: (stage, count) => {
            if (stage === "nms") {
              log(`${count} candidate polygons above probability ${job.probThresh}`);
              progress(0.9, "Suppressing overlapping polygons…");
            } else {
              progress(0.97, `Drawing ${count} nuclei…`);
            }
          },
        });
      }
    } finally {
      await session.release();
    }
    const seconds = (performance.now() - started) / 1000;
    self.postMessage({ type: "result", seconds, ...result }, [result.labels.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", message: error.message || String(error) });
  }
};
