import { alignSangerToReference, callSecondaryPeaks, mottQualityTrim, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { readBoundedBytes, readBoundedText } from "@neurodesk/genomics-core/io";

self.addEventListener("message", async (event) => {
  const { id, ab1File, refFile, options } = event.data ?? {};
  try {
    const bytes = await readBoundedBytes(ab1File, { maxBytes: 8 * 1024 * 1024 });
    const ab1 = parseAb1(bytes);
    const trim = mottQualityTrim(ab1.qualities, options.trimCutoff ?? 0.05);
    const secondaryCalls = callSecondaryPeaks(ab1, { ratioThreshold: options.secondaryRatio ?? 0.33 });
    const trimmedSequence = trim.trimmedLength > 0 ? ab1.sequence.slice(trim.start, trim.end) : ab1.sequence;
    let alignment = null;
    let referenceName = null;
    if (refFile) {
      const refText = await readBoundedText(refFile, { maxDecompressedBytes: 2 * 1024 * 1024 });
      const refRec = parseSequenceRecord(refText);
      referenceName = refRec.name;
      alignment = alignSangerToReference(trimmedSequence, refRec.sequence);
    }
    self.postMessage({
      id,
      type: "done",
      result: { ab1, trim, secondaryCalls, trimmedSequence, alignment, referenceName },
    });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
