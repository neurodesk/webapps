import { analyzeGwasStream } from "@neurodesk/genomics-core/tables";

self.addEventListener("message", async (event) => {
  const { id, file, options } = event.data ?? {};
  try {
    const result = await analyzeGwasStream(file, { maxRows: 1_000_000, ...options });
    self.postMessage(
      { id, type: "done", result },
      [result.xCoords.buffer, result.yCoords.buffer, result.chrIndices.buffer],
    );
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
