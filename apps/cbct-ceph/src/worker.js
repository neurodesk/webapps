// Module Web Worker for CBCT-to-Ceph:
// Decodes NIfTI-1 CBCT volumes and executes Siddon (1985) exact ray-sum DRR
// projection off the main thread so Cancel terminates immediately.
import { decodeNiftiVolume, sha256Hex } from "@neurodesk/dental-core";
import { synthesizeCephFromVolume } from "./core/cbctCeph.js";

self.onmessage = async ({ data }) => {
  const { id, action } = data;
  try {
    if (action === "decode") {
      self.postMessage({
        type: "progress",
        id,
        value: 0.15,
        message: "Verifying volume checksum…",
      });
      const bytes = data.bytes instanceof Uint8Array ? data.bytes : new Uint8Array(data.bytes);
      const digest = await sha256Hex(bytes);

      self.postMessage({
        type: "progress",
        id,
        value: 0.45,
        message: "Decoding NIfTI-1 CBCT volume…",
      });
      const volume = await decodeNiftiVolume(bytes);

      self.postMessage({
        type: "progress",
        id,
        value: 0.95,
        message: "Preparing CBCT preview…",
      });

      self.postMessage(
        {
          type: "result",
          id,
          result: {
            volume,
            sha256: digest,
          },
        },
        [volume.data.buffer],
      );
      return;
    }

    if (action === "synthesize") {
      const { volume, options } = data;
      self.postMessage({
        type: "progress",
        id,
        value: 0.2,
        message: `Casting Siddon rays (${options.view}, ${options.geometry}, ${options.mode})…`,
      });

      const synthesis = synthesizeCephFromVolume(volume, options);

      self.postMessage({
        type: "progress",
        id,
        value: 0.92,
        message: "Encoding synthesized cephalogram PNG…",
      });

      const transferables = [
        synthesis.rawIntegral.buffer,
        synthesis.gray.buffer,
        synthesis.rgba.buffer,
        synthesis.pngBytes.buffer,
      ];

      self.postMessage(
        {
          type: "result",
          id,
          result: { synthesis },
        },
        transferables,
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
