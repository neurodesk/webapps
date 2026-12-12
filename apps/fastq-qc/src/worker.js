import { analyzeFastq } from "@neurodesk/genomics-core/fastq";

self.addEventListener("message", async (event) => {
  const { id, file, options } = event.data ?? {};
  try {
    const result = await analyzeFastq(file, {
      ...options,
      onProgress(update) {
        self.postMessage({ id, type: "progress", ...update });
      },
    });
    self.postMessage({ id, type: "done", result });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
