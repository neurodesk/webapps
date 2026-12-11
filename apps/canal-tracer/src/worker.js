// Module Web Worker executing bounded NIfTI-1 CBCT volume decoding,
// 3D mandibular canal centerline tracing, radial diameter profiling,
// optional root-apex clearance, watertight STL generation, and NIfTI mask encoding.
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { traceMandibularCanal } from "./core/canalTracer.js";

self.onmessage = async ({ data }) => {
  const { id, action } = data;
  try {
    if (action === "decode") {
      self.postMessage({
        type: "progress",
        id,
        value: 0.25,
        message: "Decoding 3D CBCT NIfTI volume…",
      });
      const bytes = new Uint8Array(data.bytes);
      const volume = await decodeNiftiVolume(bytes);
      self.postMessage({
        type: "progress",
        id,
        value: 0.95,
        message: "Preparing multiplanar views…",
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

    if (action === "trace") {
      let volume = data.volume;
      if (!volume && data.bytes) {
        self.postMessage({
          type: "progress",
          id,
          value: 0.08,
          message: "Decoding 3D CBCT NIfTI volume…",
        });
        volume = await decodeNiftiVolume(new Uint8Array(data.bytes));
      }

      const result = await traceMandibularCanal(volume, {
        side: data.side,
        startMm: data.startMm,
        endMm: data.endMm,
        rootApexMm: data.rootApexMm ?? null,
        targetIntensity: data.targetIntensity,
        stepMm: data.stepMm,
        onProgress: (value, message) => {
          self.postMessage({ type: "progress", id, value, message });
        },
      });

      const transfer = [];
      if (result.mask?.buffer) transfer.push(result.mask.buffer);
      if (result.stlBytes?.buffer) transfer.push(result.stlBytes.buffer);
      if (result.maskNiftiGzBytes?.buffer) transfer.push(result.maskNiftiGzBytes.buffer);

      self.postMessage(
        {
          type: "result",
          id,
          result,
        },
        transfer,
      );
      return;
    }

    throw new Error(`Unsupported worker action: ${String(action)}`);
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
