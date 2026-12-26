// Dedicated Web Worker for Third Molar Risk:
// 1. Bounded 3D CBCT NIfTI-1 decoding (decodeNiftiVolume)
// 2. 3D impaction & canal clearance computation + oblique slice extraction (extractObliqueSlice)
// Terminated immediately when the user clicks Cancel (×).
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import {
  computeThirdMolarAnalysis,
  extractThirdMolarObliqueSlices,
} from "./core/thirdMolar.js";

self.onmessage = async (event) => {
  const msg = event.data;
  const { id, type } = msg;

  try {
    if (type === "decode") {
      self.postMessage({ id, type: "progress", value: 0.2, message: "Decoding CBCT NIfTI volume…" });
      const volume = await decodeNiftiVolume(msg.bytes);
      self.postMessage({ id, type: "progress", value: 0.9, message: "Preparing 3D MPR volume…" });
      self.postMessage(
        {
          id,
          type: "result",
          result: volume,
        },
        [volume.data.buffer],
      );
      return;
    }

    if (type === "analyze") {
      self.postMessage({
        id,
        type: "progress",
        value: 0.2,
        message: "Computing Winter, Pell & Gregory, Ganss, and 3D canal clearance…",
      });

      const analysis = computeThirdMolarAnalysis({
        landmarks: msg.landmarks,
        toothFdi: msg.toothFdi,
        canalRadiusMm: msg.canalRadiusMm,
        roodSignIds: msg.roodSignIds,
        volumeWarnings: msg.volume?.warnings || [],
      });

      self.postMessage({
        id,
        type: "progress",
        value: 0.55,
        message: "Extracting oblique sagittal M2/M3 and cross-sectional M3/IAN slices…",
      });

      const obliqueSlices = extractThirdMolarObliqueSlices(
        msg.volume,
        analysis.landmarks,
        analysis,
      );

      self.postMessage({
        id,
        type: "progress",
        value: 0.95,
        message: "Finalizing anatomical proximity and impaction assessment report…",
      });

      const transferables = [
        obliqueSlices.sagittal.data.buffer,
        obliqueSlices.crossSection.data.buffer,
        obliqueSlices.axial.data.buffer,
      ];

      self.postMessage(
        {
          id,
          type: "result",
          result: {
            analysis,
            obliqueSlices,
          },
        },
        transferables,
      );
      return;
    }

    throw new Error(`Unsupported worker command "${type}".`);
  } catch (error) {
    self.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
