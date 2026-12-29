// Module Web Worker for CBCT Panorama:
// Decodes NIfTI-1 CBCT volumes and executes curved panoramic MPR + perpendicular
// cross-section reslicing off the main thread so Cancel terminates immediately.
import { canonicalizeVolumeToRas, decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { sha256Hex } from "@neurodesk/dental-core/raster";
import {
  encodePanoramaNiftiGz,
  reconstructCbctPanorama,
} from "./core/panorama.js";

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
      const volume = canonicalizeVolumeToRas(await decodeNiftiVolume(bytes));

      self.postMessage({
        type: "progress",
        id,
        value: 0.95,
        message: "Preparing axial viewer…",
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

    if (action === "reconstruct") {
      const { volume, controlPointsMm, options } = data;
      const reconstruction = reconstructCbctPanorama(volume, controlPointsMm, {
        ...options,
        onProgress: (value, message) => {
          self.postMessage({ type: "progress", id, value, message });
        },
      });

      self.postMessage({
        type: "progress",
        id,
        value: 0.92,
        message: "Encoding curved panoramic NIfTI-1 (.nii.gz)…",
      });
      const panoramaNiftiGz = await encodePanoramaNiftiGz(reconstruction);

      const transferables = [
        reconstruction.panorama.data.buffer,
        panoramaNiftiGz.buffer,
        ...reconstruction.crossSections.map((sec) => sec.data.buffer),
      ];

      self.postMessage(
        {
          type: "result",
          id,
          result: {
            reconstruction,
            panoramaNiftiGz,
          },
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
