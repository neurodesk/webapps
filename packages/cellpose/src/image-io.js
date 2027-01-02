// 2D and 3D microscopy image input (TIFF, OME-TIFF, PNG) and label/table output for Cellpose.
// DOM-free so the Node tests and the worker can use it.
import {
  MAX_DECODED_BYTES,
  MAX_PIXELS,
  MAX_PLANES,
  readMicroscopyImage,
  writeLabelsTiff,
} from "@neurodesk/microscopy-core/image-io";
import { cellsCsv, cellsCsv3D } from "@neurodesk/microscopy-core/segmentation";

export {
  cellsCsv,
  cellsCsv3D,
  MAX_DECODED_BYTES,
  MAX_PIXELS,
  MAX_PLANES,
  writeLabelsTiff,
};

/** Reads a 2D image or 3D TIFF/OME-TIFF stack into its channels and optional 3D stack. */
export function readImage(name, buffer) {
  return readMicroscopyImage(name, buffer, {
    appName: "Cellpose",
    minSide: 16,
    maxPixels: MAX_PIXELS,
    maxDecodedBytes: MAX_DECODED_BYTES,
    maxPlanes: MAX_PLANES,
    palette: "index",
    layout: "stack",
  });
}
