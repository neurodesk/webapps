// Module Web Worker executing bounded NIfTI-1 CBCT volume decoding,
// corrected oblique condylar reslicing, and Ikeda-Kawamura / Pullinger-Hollender analysis.
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { analyzeTmjSpace } from "./core/tmjSpace.js";

self.onmessage = async ({ data }) => {
  const { id, action } = data;
  try {
    if (action === "decode") {
      self.postMessage({
        type: "progress",
        id,
        value: 0.2,
        message: "Decoding NIfTI-1 CBCT volume…",
      });

      const volume = await decodeNiftiVolume(data.bytes);

      self.postMessage({
        type: "progress",
        id,
        value: 0.9,
        message: "Preparing axial & oblique TMJ viewer…",
      });

      self.postMessage(
        {
          type: "result",
          id,
          result: volume,
        },
        [volume.data.buffer],
      );
      return;
    }

    if (action === "measure") {
      self.postMessage({
        type: "progress",
        id,
        value: 0.12,
        message: "Extracting corrected oblique condylar planes…",
      });

      const analysis = analyzeTmjSpace(data.volume, data.settings, {
        onProgress: (value, message) => {
          self.postMessage({
            type: "progress",
            id,
            value,
            message,
          });
        },
      });

      const transferables = [];
      if (analysis.right?.sagittal?.data?.buffer) {
        transferables.push(analysis.right.sagittal.data.buffer);
      }
      if (analysis.right?.coronal?.data?.buffer) {
        transferables.push(analysis.right.coronal.data.buffer);
      }
      if (analysis.left?.sagittal?.data?.buffer) {
        transferables.push(analysis.left.sagittal.data.buffer);
      }
      if (analysis.left?.coronal?.data?.buffer) {
        transferables.push(analysis.left.coronal.data.buffer);
      }

      self.postMessage(
        {
          type: "result",
          id,
          result: analysis,
        },
        transferables,
      );
      return;
    }

    throw new Error(`Unknown TMJ worker action: ${String(action)}`);
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
