// 2D images and 3D Z-stacks (TIFF, OME-TIFF, ImageJ TIFF, PNG) and the channels the model sees.
// DOM-free so Node tests can use it.
import {
  channelChoices,
  describedLayout,
  MAX_DECODED_BYTES,
  readMicroscopyImage,
  writeLabelsTiff as writeCoreLabelsTiff,
} from "@neurodesk/microscopy-core/image-io";

/**
 * The largest 2D plane the app segments: 4096 × 4096 pixels (16 megapixels) per plane. The display
 * keeps two canvases of that size, inside Safari's canvas area limit, and the planes, labels and
 * overlays stay within a tab's memory.
 */
export const MAX_SIDE = 4096;
export const MAX_PIXELS = MAX_SIDE * MAX_SIDE;
/** The most 3D voxels a Z-stack may hold, checked before decoding so label buffers stay bounded. */
export const MAX_VOXELS = 128 * 1024 * 1024;
/** The most decoded sample bytes a file may hold across the planes it keeps, checked before decoding. */
export { MAX_DECODED_BYTES, describedLayout, channelChoices };

const MIN_SIZE = 8;
const MAX_PLANES = 512;

/**
 * Reads a 2D image or 3D Z-stack into its planes: TIFF pages and samples, OME-TIFF or ImageJ
 * channels/slices, or PNG channels (alpha left out). Every plane is width × height values of the
 * file's type. `depth` is 1 for 2D images and `sizeZ` for 3D Z-stacks; `slices[z]` holds slice `z`.
 */
export function readImage(name, buffer) {
  return readMicroscopyImage(name, buffer, {
    layout: "slices",
    minSide: MIN_SIZE,
    maxPixels: MAX_PIXELS,
    maxVoxels: MAX_VOXELS,
    maxDecodedBytes: MAX_DECODED_BYTES,
    maxPlanes: MAX_PLANES,
    palette: "rgb",
    undersizeMessage: (n, w, h, min) => `${n} is ${w} × ${h}; segment images of at least ${min} × ${min} pixels.`,
    oversizeMessage: (n, w, h, max) => `${n} is ${w} × ${h}; split images over ${max / 2 ** 20} megapixels (${MAX_SIDE} × ${MAX_SIDE}) into tiles first.`,
  });
}

/** Writes a 2D or 3D label array as an uncompressed 16-bit (or 32-bit) TIFF, preserving pixel size when known. */
export function writeLabelsTiff(labels, width, height, depth = 1, pixelSize = null) {
  return writeCoreLabelsTiff(labels, width, height, depth, pixelSize, { autoNm: true });
}
