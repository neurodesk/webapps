import { runShimPipeline } from "./pipeline.js";

self.onmessage = async ({ data }) => {
  try {
    const result = await runShimPipeline(data, (fraction, message) => {
      self.postMessage({ type: "progress", fraction, message });
    });
    const transfers = [];
    for (const art of Object.values(result.artifacts)) {
      if (art.bytes?.buffer) transfers.push(art.bytes.buffer);
    }
    self.postMessage({ type: "result", result }, transfers);
  } catch (error) {
    self.postMessage({
      type: "error",
      error: error?.message || String(error),
    });
  }
};
