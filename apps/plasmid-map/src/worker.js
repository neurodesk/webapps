import {
  computeGcPercent,
  findOrfs,
  findRestrictionSites,
  parseSequenceRecord,
  simulateDigest,
} from "@neurodesk/genomics-core/genbank";
import { readBoundedText } from "@neurodesk/genomics-core/io";

self.addEventListener("message", async (event) => {
  const { id, file, options } = event.data ?? {};
  try {
    const text = await readBoundedText(file, { maxDecompressedBytes: 5 * 1024 * 1024 });
    const record = parseSequenceRecord(text);
    const gcPercent = computeGcPercent(record.sequence);
    const orfs = findOrfs(record.sequence, {
      minAminoAcids: options.minOrfAa ?? 100,
      geneticCode: options.geneticCode ?? 11,
    });
    const circular = record.topology === "circular";
    const restrictionSites = findRestrictionSites(record.sequence, {
      circular,
      uniqueOnly: Boolean(options.uniqueCuttersOnly),
    });
    const digestFragments = simulateDigest(
      record.length,
      restrictionSites.slice(0, 8).map((s) => s.cutPos),
      circular,
    );
    self.postMessage({
      id,
      type: "done",
      result: { record, gcPercent, orfs, restrictionSites, digestFragments },
    });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
