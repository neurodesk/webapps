import { analyzeDifferentialExpression } from "@neurodesk/genomics-core/de";

self.onmessage = async (event) => {
  const { id, countsFile, designFile, options } = event.data;
  try {
    if (!countsFile) throw new Error("Load a gene count matrix TSV or CSV file first.");
    if (!designFile) throw new Error("Load a sample design TSV or CSV file first.");

    self.postMessage({ type: "progress", id, fraction: 0.2, message: "Normalizing counts and moderating variance…" });
    const result = await analyzeDifferentialExpression(countsFile, designFile, {
      normalization: options?.normalization || "median-of-ratios",
      fdrThreshold: options?.fdrThreshold !== undefined ? Number(options.fdrThreshold) : 0.05,
      lfcThreshold: options?.lfcThreshold !== undefined ? Number(options.lfcThreshold) : 1.0,
      minTotalCount: options?.minTotalCount !== undefined ? Number(options.minTotalCount) : 10,
      groupColumn: options?.groupColumn || "",
      controlGroup: options?.controlGroup || "",
      treatedGroup: options?.treatedGroup || "",
    });
    self.postMessage({ type: "done", id, result });
  } catch (error) {
    self.postMessage({ type: "error", id, message: error?.message || String(error) });
  }
};
