// 2D and 3D microscopy image input (TIFF, OME-TIFF, PNG) and the label/table files StarDist writes.
// DOM-free so the Node tests and the worker can use it.
import {
  interleaveRgb,
  MAX_DECODED_BYTES,
  MAX_PIXELS,
  MAX_PLANES,
  readMicroscopyImage,
  writeLabelsTiff,
} from "@neurodesk/microscopy-core/image-io";
import { nucleiCsv, nucleiCsv3D } from "@neurodesk/microscopy-core/segmentation";

export {
  interleaveRgb,
  MAX_DECODED_BYTES,
  MAX_PIXELS,
  MAX_PLANES,
  nucleiCsv,
  nucleiCsv3D,
  writeLabelsTiff,
};

/**
 * Reads a 2D image or 3D TIFF stack into its planes: TIFF pages and samples, OME-TIFF channels
 * or Z-stacks, ImageJ hyperstacks, or PNG channels (alpha left out).
 */
export function readImage(name, buffer) {
  return readMicroscopyImage(name, buffer, {
    appName: "StarDist",
    minSide: 16,
    maxPixels: MAX_PIXELS,
    maxDecodedBytes: MAX_DECODED_BYTES,
    maxPlanes: MAX_PLANES,
    palette: "index",
    layout: "stack",
  });
}
