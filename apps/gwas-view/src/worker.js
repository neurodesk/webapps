import { analyzeGwasTable, parseDelimitedTable } from "@neurodesk/genomics-core/tables";

self.addEventListener("message", async (event) => {
  const { id, file, options } = event.data ?? {};
  try {
    const table = await parseDelimitedTable(file, { maxRows: 1000000 });
    const result = analyzeGwasTable(table, options);
    self.postMessage(
      { id, type: "done", result },
      [result.xCoords.buffer, result.yCoords.buffer, result.chrIndices.buffer],
    );
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
