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
    if (options?.topology === "circular" || options?.topology === "linear") {
      record.topology = options.topology;
    }
    const gcPercent = computeGcPercent(record.sequence);
    const circular = record.topology === "circular";
    const orfs = findOrfs(record.sequence, {
      minAminoAcids: options.minOrfAa ?? 100,
      geneticCode: options.geneticCode ?? 11,
      circular,
    });
    const restrictionSites = findRestrictionSites(record.sequence, {
      circular,
      uniqueOnly: Boolean(options.uniqueCuttersOnly),
    });

    // Compute complete virtual digest tables per cutting enzyme (and combined unique-cutter digest).
    const byEnzyme = new Map();
    for (const hit of restrictionSites) {
      const list = byEnzyme.get(hit.enzyme) ?? [];
      list.push(hit.cutPos);
      byEnzyme.set(hit.enzyme, list);
    }
    const enzymeDigests = [...byEnzyme.entries()]
      .map(([enzyme, cuts]) => ({
        enzyme,
        cutCount: cuts.length,
        fragments: simulateDigest(record.length, cuts, circular),
      }))
      .sort((a, b) => a.cutCount - b.cutCount || a.enzyme.localeCompare(b.enzyme));

    const uniqueCuts = restrictionSites.filter((hit) => hit.cutCount === 1).map((hit) => hit.cutPos);
    const digestFragments = simulateDigest(
      record.length,
      uniqueCuts.length ? uniqueCuts : restrictionSites.map((hit) => hit.cutPos),
      circular,
    );

    self.postMessage({
      id,
      type: "done",
      result: { record, gcPercent, orfs, restrictionSites, enzymeDigests, digestFragments },
    });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
