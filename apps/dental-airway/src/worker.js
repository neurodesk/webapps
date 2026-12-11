// Module Web Worker executing CBCT NIfTI decoding, leak-guarded 3D region growing,
// axial area profiling, virtual sinus-floor graft fill calculation, STL meshing,
// and NIfTI mask compression off the main thread so Cancel (×) terminates immediately.
import {
  decodeNiftiVolume,
  encodeNiftiGz,
  maskToBinaryStl,
} from "@neurodesk/dental-core/volume3d";
import { sha256Hex } from "@neurodesk/dental-core/raster";
import { segmentAirwayOrSinus } from "./core/airwaySinus.js";

self.onmessage = async ({ data }) => {
  const { id, task } = data;
  try {
    if (task === "decode") {
      self.postMessage({
        type: "progress",
        id,
        value: 0.2,
        message: "Computing checksum and decompressing NIfTI volume…",
      });
      const bytes = new Uint8Array(data.buffer);
      const [sha256, vol] = await Promise.all([
        sha256Hex(bytes),
        decodeNiftiVolume(bytes),
      ]);
      self.postMessage({
        type: "progress",
        id,
        value: 0.9,
        message: "Preparing multiplanar slices…",
      });
      self.postMessage(
        {
          type: "result",
          id,
          result: { vol, sha256 },
        },
        [vol.data.buffer],
      );
      return;
    }

    if (task === "segment") {
      const { vol, settings } = data;
      self.postMessage({
        type: "progress",
        id,
        value: 0.2,
        message: "Running leak-guarded 3D region growing…",
      });

      const { analysis, mask, graftMask } = segmentAirwayOrSinus(vol, settings);

      self.postMessage({
        type: "progress",
        id,
        value: 0.55,
        message: "Extracting watertight binary STL mesh…",
      });

      const headerLabel =
        analysis.mode === "airway"
          ? "Neurodesk Dental Pharyngeal Airway STL (RAS mm)"
          : "Neurodesk Dental Maxillary Sinus STL (RAS mm)";
      const { stlBytes, triangleCount } = maskToBinaryStl(mask, vol, {
        headerText: headerLabel,
      });

      self.postMessage({
        type: "progress",
        id,
        value: 0.8,
        message: "Encoding binary segmentation mask NIfTI (.nii.gz)…",
      });

      const maskNiftiGz = await encodeNiftiGz({
        dims: vol.dims,
        affine: vol.affine,
        data: mask,
        datatype: "UINT8",
        descrip: `Neurodesk dental-airway ${analysis.mode} mask`,
      });

      analysis.mesh = {
        triangleCount,
        byteLength: stlBytes.byteLength,
      };

      const transfers = [mask.buffer, stlBytes.buffer, maskNiftiGz.buffer];
      if (graftMask.byteLength > 0) {
        transfers.push(graftMask.buffer);
      }

      self.postMessage(
        {
          type: "result",
          id,
          result: {
            analysis,
            mask,
            graftMask,
            stlBytes,
            triangleCount,
            maskNiftiGz,
          },
        },
        transfers,
      );
      return;
    }

    throw new Error(`Unknown worker task: ${task}`);
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
