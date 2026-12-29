import {
  alignMovingCenterIfNeeded,
  computeRegistrationOverlap,
  prepareEdgeregImage,
  selectBetterRegistration,
} from "@neurodesk/edgereg";

self.onmessage = async ({ data }) => {
  const { id, op } = data;
  try {
    if (op === "prepare") {
      const result = await prepareEdgeregImage(data.buffer, data.label);
      const transfer = [];
      let sanitizedBytes = null;
      if (result.sanitized) {
        sanitizedBytes = result.decoded.buffer.slice(
          result.decoded.byteOffset,
          result.decoded.byteOffset + result.decoded.byteLength,
        );
        transfer.push(sanitizedBytes);
      }
      self.postMessage(
        { id, sanitized: result.sanitized, sanitizedBytes, nonFiniteCount: result.nonFiniteCount, notice: result.notice },
        transfer,
      );
      return;
    }
    if (op === "center") {
      const result = await alignMovingCenterIfNeeded(data.moving, data.fixed);
      const transfer = [];
      let centeredBytes = null;
      if (result.shifted && result.bytes) {
        centeredBytes = result.bytes.buffer.slice(
          result.bytes.byteOffset,
          result.bytes.byteOffset + result.bytes.byteLength,
        );
        transfer.push(centeredBytes);
      }
      self.postMessage(
        { id, shifted: result.shifted, boxOverlap: result.boxOverlap, shiftMm: result.shiftMm, centeredBytes },
        transfer,
      );
      return;
    }
    if (op === "select") {
      const pick = await selectBetterRegistration(data.fixed, data.original, data.centered, data.moving);
      self.postMessage({
        id,
        winner: pick.winner,
        originalScore: pick.originalScore,
        centeredScore: pick.centeredScore,
        poorAlignment: pick.poorAlignment,
        warning: pick.warning,
      });
      return;
    }
    if (op === "overlap") {
      const overlap = await computeRegistrationOverlap(data.fixed, data.resliced, data.moving);
      self.postMessage({ id, overlap });
      return;
    }
    throw new Error(`Unknown worker op: ${op}`);
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
