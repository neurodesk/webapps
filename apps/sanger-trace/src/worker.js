import { alignSangerToReference, callSecondaryPeaks, mottQualityTrim, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { readBoundedBytes, readBoundedText } from "@neurodesk/genomics-core/io";

self.addEventListener("message", async (event) => {
  const { id, ab1File, refFile, options } = event.data ?? {};
  try {
    const bytes = await readBoundedBytes(ab1File, { maxBytes: 8 * 1024 * 1024 });
    const ab1 = parseAb1(bytes);
    const trim = mottQualityTrim(ab1.qualities, options.trimCutoff ?? 0.05, { hasQualities: ab1.hasQualities });
    const secondaryCalls = callSecondaryPeaks(ab1, { ratioThreshold: options.secondaryRatio ?? 0.33 });
    const trimmedSequence = trim.trimmedLength > 0 ? ab1.sequence.slice(trim.start, trim.end) : "";
    let alignment = null;
    let alignmentSkippedReason = null;
    let referenceName = null;
    if (refFile) {
      const refText = await readBoundedText(refFile, { maxDecompressedBytes: 5 * 1024 * 1024 });
      const refRec = parseSequenceRecord(refText);
      referenceName = refRec.name;
      if (!trimmedSequence.length) {
        alignmentSkippedReason = trim.status === "unavailable"
          ? "Alignment skipped: AB1 file has no PCON quality scores for trimming."
          : "Alignment skipped: Mott trimming retained 0 bases at the selected cutoff.";
      } else {
        try {
          alignment = alignSangerToReference(trimmedSequence, refRec.sequence, {
            circular: refRec.topology === "circular" ? true : "auto",
          });
        } catch (alnErr) {
          alignmentSkippedReason = alnErr?.message || "Reference alignment exceeded dynamic-programming budget.";
        }
      }
    }
    self.postMessage({
      id,
      type: "done",
      result: { ab1, trim, secondaryCalls, trimmedSequence, alignment, alignmentSkippedReason, referenceName },
    });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || String(error) });
  }
});
