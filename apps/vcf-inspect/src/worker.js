import { analyzeVcf } from "@neurodesk/genomics-core/vcf";

self.addEventListener("message", async (event) => {
  const { id, file, options } = event.data ?? {};
  try {
    const result = await analyzeVcf(file, options);
    self.postMessage({ id, type: "done", result });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
