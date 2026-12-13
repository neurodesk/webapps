import { verifyPlasmidReads } from "@neurodesk/genomics-core/mapper";

self.onmessage = async (event) => {
  const { id, readFiles, referenceFile, options } = event.data;
  try {
    if (!readFiles?.length) throw new Error("Load at least one FASTQ, FASTA, or AB1 read file.");
    if (!referenceFile) throw new Error("Load a GenBank or FASTA plasmid reference file.");

    const result = await verifyPlasmidReads(referenceFile, readFiles, {
      minDepth: Number(options?.minDepth) || 3,
      minAltFraction: Number(options?.minAltFraction) || 0.25,
      circular: options?.circular !== undefined ? Boolean(options.circular) : true,
      onProgress: (fraction, message) => self.postMessage({ type: "progress", id, fraction, message }),
    });
    self.postMessage({ type: "done", id, result });
  } catch (error) {
    self.postMessage({ type: "error", id, message: error?.message || String(error) });
  }
};
