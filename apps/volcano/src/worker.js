import { analyzeVolcanoTable, parseDelimitedTable } from "@neurodesk/genomics-core/tables";

self.addEventListener("message", async (event) => {
  const { id, file, options } = event.data ?? {};
  try {
    const table = await parseDelimitedTable(file, { maxRows: 250000 });
    const result = analyzeVolcanoTable(table, options);
    self.postMessage({ id, type: "done", result });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
