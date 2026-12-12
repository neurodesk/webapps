import { analyzeFastq } from "@neurodesk/genomics-core/fastq";

self.addEventListener("message", async (event) => {
  const { id, file, options } = event.data ?? {};
  try {
    const totalBytes = typeof file?.size === "number" ? file.size : 0;
    let lastProgressAt = 0;
    const result = await analyzeFastq(file, {
      ...options,
      onRawBytes(rawBytes) {
        const now = performance.now();
        if (totalBytes > 0 && now - lastProgressAt >= 120) {
          lastProgressAt = now;
          self.postMessage({ id, type: "progress", rawBytes, totalBytes });
        }
      },
      onProgress(update) {
        self.postMessage({ id, type: "progress", ...update, totalBytes });
      },
    });
    self.postMessage({ id, type: "done", result });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
