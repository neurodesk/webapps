// 2D RGB brightfield microscopy image I/O (TIFF, OME-TIFF, PNG) and 16/32-bit label TIFF export.
// DOM-free so Node tests and Web Workers can both use it.
import {
  readBrightfieldImage as readCoreBrightfieldImage,
  stemName as coreStemName,
  writeLabelsTiff as writeCoreLabelsTiff,
} from '@neurodesk/microscopy-core/image-io';

/** Maximum supported 2D image area in browser memory (16 megapixels = 4096 x 4096). */
export const MAX_PIXELS = 4096 * 4096;
/** Maximum decoded sample bytes across all pages before refusal (512 MiB). */
export const MAX_DECODED_BYTES = 512 * 1024 * 1024;

/** Read a bounded 2D RGB brightfield microscopy image (TIFF, OME-TIFF, or PNG). */
export function readBrightfieldImage(name, buffer) {
  return readCoreBrightfieldImage(name, buffer, {
    appName: 'InstanSeg',
    minSide: 16,
    maxPixels: MAX_PIXELS,
    maxDecodedBytes: MAX_DECODED_BYTES,
  });
}

/** Write a 16-bit (or 32-bit when > 65535 nuclei) label TIFF, preserving physical pixel size when known. */
export function writeLabelsTiff(labels, width, height, pixelSize = null) {
  return writeCoreLabelsTiff(labels, width, height, 1, pixelSize);
}

export function stemName(fileName) {
  return coreStemName(fileName, 'instanseg');
}
