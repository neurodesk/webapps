// PNG and JPEG images (histology sections, slide photographs): their size from the file header,
// so a caller can refuse an image before the browser decodes it, and the decoded RGBA pixels.
import { InputTooLargeError, MAX_INPUT_BYTES } from './input-limits.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// JPEG start-of-frame markers: every SOFn except DHT (C4), JPG (C8) and DAC (CC).
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function pngSize(bytes) {
  if (bytes.length < 33) throw new Error('This PNG file is truncated.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(12) !== 0x49484452) throw new Error('This PNG file does not start with its IHDR chunk.');
  return { format: 'png', width: view.getUint32(16), height: view.getUint32(20), bitDepth: bytes[24], colourType: bytes[25] };
}

function jpegSize(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) throw new Error('This JPEG file has a malformed segment.');
    const marker = bytes[at + 1];
    // Fill bytes, and markers without a length: TEM and RSTn.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const length = view.getUint16(at + 2);
    if (length < 2) throw new Error('This JPEG file has a malformed segment.');
    if (SOF_MARKERS.has(marker)) {
      if (at + 9 > bytes.length) break;
      return { format: 'jpeg', width: view.getUint16(at + 7), height: view.getUint16(at + 5), bitDepth: bytes[at + 4], components: bytes[at + 9] };
    }
    at += 2 + length;
  }
  throw new Error('This JPEG file has no frame header before its image data.');
}

/**
 * The format and pixel size of a PNG or JPEG from its header: the PNG IHDR chunk, or the JPEG
 * start-of-frame segment found by walking the segments (APPn metadata can be any length).
 * Returns null for any other format.
 * @param {Uint8Array} bytes the start of the file (a JPEG's frame header can follow large metadata)
 */
export function probeRasterImage(bytes) {
  if (PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return pngSize(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
  return null;
}

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];

function tiffOrientation(view, start, end) {
  if (start + 8 > end) return 1;
  const order = view.getUint16(start);
  const little = order === 0x4949;
  if ((!little && order !== 0x4d4d) || view.getUint16(start + 2, little) !== 42) return 1;
  const ifd = start + view.getUint32(start + 4, little);
  if (ifd + 2 > end) return 1;
  const entries = view.getUint16(ifd, little);
  for (let i = 0; i < entries; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) break;
    if (view.getUint16(entry, little) === 0x0112) {
      const value = view.getUint16(entry + 8, little);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function pngExif(view) {
  // PNG eXIf starts directly with the TIFF header, without JPEG's Exif prefix.
  let at = PNG_SIGNATURE.length;
  while (at + 12 <= view.byteLength) {
    const end = at + 8 + view.getUint32(at);
    if (end + 4 > view.byteLength) break;
    const type = view.getUint32(at + 4);
    if (type === 0x65584966) return { orientation: tiffOrientation(view, at + 8, end), start: at, end: end + 4 }; // eXIf
    if (type === 0x49454e44) break; // IEND
    at = end + 4;
  }
  return null;
}

/**
 * The EXIF Orientation tag (1-8) from JPEG APP1 or PNG eXIf, or 1 when absent or unreadable.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function readExifOrientation(bytes) {
  if (!bytes || bytes.length < 4) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
    return pngExif(view)?.orientation ?? 1;
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return 1;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const length = view.getUint16(at + 2);
    if (length < 2) return 1;
    const segmentEnd = Math.min(bytes.length, at + 2 + length);
    if (marker === 0xe1 && segmentEnd >= at + 18 && EXIF_HEADER.every((v, i) => bytes[at + 4 + i] === v)) {
      return tiffOrientation(view, at + 10, segmentEnd);
    }
    at += 2 + length;
  }
  return 1;
}

/**
 * Display width and height after applying PNG or JPEG EXIF Orientation (orientations 5-8 swap axes).
 * @param {{ format: 'png' | 'jpeg', width: number, height: number }} header
 * @param {Uint8Array} bytes
 * @returns {{ width: number, height: number, orientation: number }}
 */
export function orientedRasterDimensions(header, bytes) {
  return displaySize(header, readExifOrientation(bytes));
}

function displaySize(header, orientation) {
  const swapped = orientation >= 5 && orientation <= 8;
  return {
    width: swapped ? header.height : header.width,
    height: swapped ? header.width : header.height,
    orientation,
  };
}

// PNG eXIf support varies by engine. Decode without that chunk and orient once on
// the canvas, including flips and square images where the dimensions cannot tell us.
function orientPng(context, orientation, w, h) {
  switch (orientation) {
    case 2: context.setTransform(-1, 0, 0, 1, w, 0); break;
    case 3: context.setTransform(-1, 0, 0, -1, w, h); break;
    case 4: context.setTransform(1, 0, 0, -1, 0, h); break;
    case 5: context.setTransform(0, 1, 1, 0, 0, 0); break;
    case 6: context.setTransform(0, 1, -1, 0, h, 0); break;
    case 7: context.setTransform(0, -1, -1, 0, h, w); break;
    case 8: context.setTransform(0, -1, 1, 0, 0, w); break;
  }
}

/**
 * Decodes a PNG or JPEG to RGBA (row, column, channel), refusing it from its header when the
 * decoded pixels would exceed `maxBytes`. EXIF orientation is applied by the browser for JPEG
 * and on the canvas for PNG. The decoder must return the expected bitmap dimensions.
 * Needs createImageBitmap and a 2D canvas (OffscreenCanvas in workers).
 * @param {Blob} file
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ width: number, height: number, format: 'png' | 'jpeg', data: Uint8ClampedArray }>}
 */
export async function decodeRasterImage(file, { maxBytes = MAX_INPUT_BYTES, signal } = {}) {
  signal?.throwIfAborted();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const header = probeRasterImage(bytes);
  if (!header) throw new Error(`${file.name ?? 'This file'} is not a PNG or JPEG image.`);
  if (!header.width || !header.height) throw new Error(`${file.name ?? 'This image'} has no pixels.`);
  const decodedBytes = header.width * header.height * 4;
  if (decodedBytes > maxBytes) throw new InputTooLargeError(decodedBytes, maxBytes, { subject: 'Decoded image' });
  const exif = header.format === 'png' ? pngExif(new DataView(bytes.buffer)) : null;
  const source = exif ? [bytes.subarray(0, exif.start), bytes.subarray(exif.end)] : [bytes];
  const expected = header.format === 'png' ? header : orientedRasterDimensions(header, bytes);
  const { width, height } = exif ? displaySize(header, exif.orientation) : expected;
  signal?.throwIfAborted();
  const bitmap = await createImageBitmap(new Blob(source), { imageOrientation: 'from-image', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  try {
    if (bitmap.width !== expected.width || bitmap.height !== expected.height) {
      throw new Error(`The decoded image is ${bitmap.width} × ${bitmap.height}, not ${expected.width} × ${expected.height} as its header says.`);
    }
    let canvas;
    if (typeof OffscreenCanvas === 'function') {
      canvas = new OffscreenCanvas(width, height);
    } else if (typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
    } else {
      throw new Error('Image decoding in this worker requires OffscreenCanvas. Try a browser that supports it.');
    }
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (exif) orientPng(context, exif.orientation, header.width, header.height);
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);
    return { width, height, format: header.format, data };
  } finally {
    bitmap.close();
  }
}
