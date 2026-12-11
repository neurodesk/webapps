// Dedicated Web Worker for bounded NIfTI-1 CBCT decoding, perpendicular cross-sectioning,
// alveolar ridge / clearance evaluation, and binary STL mesh generation.
// Terminating the worker on Cancel (×) aborts execution immediately.
import { sha256Hex } from "@neurodesk/dental-core/raster";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { evaluateImplantPlan } from "./core/implantPlanner.js";

self.onmessage = async ({ data }) => {
  const { id, action } = data;
  try {
    if (action === "decode") {
      self.postMessage({ id, type: "progress", value: 0.15, message: "Checking CBCT volume digest…" });
      const rawBytes = new Uint8Array(data.buffer);
      const sha256 = await sha256Hex(rawBytes);

      self.postMessage({ id, type: "progress", value: 0.45, message: "Decoding NIfTI-1 CBCT volume…" });
      const volume = await decodeNiftiVolume(rawBytes);

      self.postMessage({ id, type: "progress", value: 0.95, message: "Preparing multiplanar workspace…" });
      const transfer = [volume.data.buffer];
      self.postMessage(
        {
          id,
          type: "result",
          result: {
            sha256,
            volume,
          },
        },
        transfer,
      );
      return;
    }

    if (action === "evaluate") {
      self.postMessage({ id, type: "progress", value: 0.15, message: "Decoding CBCT volume in worker…" });
      const rawBytes = new Uint8Array(data.buffer);
      const volume = await decodeNiftiVolume(rawBytes);

      self.postMessage({
        id,
        type: "progress",
        value: 0.45,
        message: "Extracting buccal-lingual cross-section & ridge geometry…",
      });
      const plan = evaluateImplantPlan(volume, data.params);

      self.postMessage({
        id,
        type: "progress",
        value: 0.9,
        message: "Encoding virtual implant binary STL…",
      });

      const transfer = [
        plan.slices.axial.data.buffer,
        plan.slices.crossSection.data.buffer,
        plan.stl.stlBytes.buffer,
      ];
      self.postMessage({ id, type: "result", result: plan }, transfer);
      return;
    }

    throw new Error(`Unsupported implant planner worker action: ${action}`);
  } catch (error) {
    self.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
