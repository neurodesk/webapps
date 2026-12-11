// Browser & Node 2D dental radiograph IO:
// - PNG via fast-png (8-bit and 16-bit grayscale / RGB / RGBA)
// - JPEG in browser via createImageBitmap / HTMLImageElement with EXIF orientation
// - Uncompressed 8/16-bit single-frame DICOM (explicit/implicit VR LE) with
//   PhotometricInterpretation MONOCHROME1 inversion, PixelSpacing,
//   ImagerPixelSpacing, EstimatedRadiographicMagnificationFactor, and WindowCenter/Width.
// - Grayscale bilinear sampling and 1D intensity/gradient profile extraction.

import { decode as decodePng, encode as encodePng } from 'fast-png';
import { calibrationFromDicomMeta, uncalibrated } from './calibration.js';

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPngBytes(u8) {
  if (u8.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (u8[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

function isJpegBytes(u8) {
  return u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff;
}

function isDicomBytes(u8) {
  return (
    u8.length >= 132 &&
    u8[128] === 0x44 &&
    u8[129] === 0x49 &&
    u8[130] === 0x43 &&
    u8[131] === 0x4d
  );
}

// Parse EXIF Orientation tag (0x0112) from JPEG APP1 marker; defaults to 1.
export function readJpegExifOrientation(u8) {
  if (!isJpegBytes(u8)) return 1;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let offset = 2;
  while (offset + 4 < u8.length) {
    if (u8[offset] !== 0xff) break;
    const marker = u8[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    const length = view.getUint16(offset, false);
    if (marker === 0xe1 && offset + 8 < u8.length) {
      // Check "Exif\0\0"
      if (
        u8[offset + 2] === 0x45 &&
        u8[offset + 3] === 0x78 &&
        u8[offset + 4] === 0x69 &&
        u8[offset + 5] === 0x66 &&
        u8[offset + 6] === 0x00 &&
        u8[offset + 7] === 0x00
      ) {
        const tiffStart = offset + 8;
        const little = u8[tiffStart] === 0x49 && u8[tiffStart + 1] === 0x49;
        const ifdOffset = view.getUint32(tiffStart + 4, little);
        const dirStart = tiffStart + ifdOffset;
        if (dirStart + 2 <= u8.length) {
          const entries = view.getUint16(dirStart, little);
          for (let i = 0; i < entries; i++) {
            const entry = dirStart + 2 + i * 12;
            if (entry + 12 > u8.length) break;
            if (view.getUint16(entry, little) === 0x0112) {
              const val = view.getUint16(entry + 8, little);
              return val >= 1 && val <= 8 ? val : 1;
            }
          }
        }
      }
    }
    offset += length;
  }
  return 1;
}

const EXPLICIT_LONG_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OW', 'SQ', 'UC', 'UN', 'UR', 'UT']);

function readAscii(u8, start, len) {
  let out = '';
  const end = Math.min(u8.length, start + len);
  for (let i = start; i < end; i++) {
    const c = u8[i];
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out.trim();
}

function parseDicomDecimalPair(str) {
  const parts = str.split('\\').map((s) => Number.parseFloat(s.trim())).filter(Number.isFinite);
  return parts.length >= 2 ? [parts[0], parts[1]] : null;
}

function parseDicomFirstNumber(str) {
  const first = str.split('\\')[0];
  const n = Number.parseFloat(first);
  return Number.isFinite(n) ? n : null;
}

// Parse uncompressed single-frame DICOM (Explicit or Implicit VR Little Endian).
export function parseSimpleDicom(u8) {
  if (!isDicomBytes(u8)) {
    throw new Error('Not a valid Part-10 DICOM file (missing DICM preamble)');
  }
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let pos = 132;
  let transferSyntax = '1.2.840.10008.1.2.1';
  let rows = 0;
  let cols = 0;
  let bitsAllocated = 8;
  let bitsStored = 8;
  let pixelRepresentation = 0;
  let samplesPerPixel = 1;
  let photometric = 'MONOCHROME2';
  let rescaleSlope = 1;
  let rescaleIntercept = 0;
  let windowCenter = null;
  let windowWidth = null;
  let pixelSpacing = null;
  let imagerPixelSpacing = null;
  let magnificationFactor = null;
  let modality = '';
  let numberOfFrames = 1;
  let pixelDataOffset = -1;
  let pixelDataLength = 0;
  let metaEnd = 0;

  while (pos + 8 <= u8.length) {
    const group = view.getUint16(pos, true);
    const element = view.getUint16(pos + 2, true);
    pos += 4;

    const inMeta = group === 0x0002;
    const isImplicit = !inMeta && transferSyntax === '1.2.840.10008.1.2';
    let vr = '';
    let len = 0;

    if (isImplicit) {
      len = view.getUint32(pos, true);
      pos += 4;
    } else {
      vr = String.fromCharCode(u8[pos], u8[pos + 1]);
      pos += 2;
      if (EXPLICIT_LONG_VRS.has(vr)) {
        pos += 2; // reserved
        len = view.getUint32(pos, true);
        pos += 4;
      } else {
        len = view.getUint16(pos, true);
        pos += 2;
      }
    }

    if (group === 0x7fe0 && element === 0x0010) {
      if (len === 0xffffffff) {
        throw new Error('Encapsulated/compressed DICOM pixel data is not supported by the lightweight 2D reader; convert with dcm2niix or export uncompressed DICOM/PNG.');
      }
      pixelDataOffset = pos;
      pixelDataLength = len;
      break;
    }

    if (len === 0xffffffff) {
      // Skip undefined-length sequence conservatively by scanning for Sequence Delimitation Item (FFFE,E0DD).
      while (pos + 8 <= u8.length) {
        if (view.getUint16(pos, true) === 0xfffe && view.getUint16(pos + 2, true) === 0xe0dd) {
          pos += 8;
          break;
        }
        pos += 2;
      }
      continue;
    }

    const valStart = pos;
    pos += len;
    if (pos > u8.length) break;

    if (group === 0x0002 && element === 0x0000 && len === 4) {
      metaEnd = pos + view.getUint32(valStart, true);
    } else if (group === 0x0002 && element === 0x0010) {
      transferSyntax = readAscii(u8, valStart, len);
    } else if (group === 0x0008 && element === 0x0060) {
      modality = readAscii(u8, valStart, len);
    } else if (group === 0x0018 && element === 0x1114) {
      magnificationFactor = parseDicomFirstNumber(readAscii(u8, valStart, len));
    } else if (group === 0x0018 && element === 0x1164) {
      imagerPixelSpacing = parseDicomDecimalPair(readAscii(u8, valStart, len));
    } else if (group === 0x0028 && element === 0x0002 && len >= 2) {
      samplesPerPixel = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0004) {
      photometric = readAscii(u8, valStart, len).toUpperCase();
    } else if (group === 0x0028 && element === 0x0008) {
      const nf = Number.parseInt(readAscii(u8, valStart, len), 10);
      if (Number.isInteger(nf) && nf > 0) numberOfFrames = nf;
    } else if (group === 0x0028 && element === 0x0010 && len >= 2) {
      rows = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0011 && len >= 2) {
      cols = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0030) {
      pixelSpacing = parseDicomDecimalPair(readAscii(u8, valStart, len));
    } else if (group === 0x0028 && element === 0x0100 && len >= 2) {
      bitsAllocated = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0101 && len >= 2) {
      bitsStored = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0103 && len >= 2) {
      pixelRepresentation = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x1050) {
      windowCenter = parseDicomFirstNumber(readAscii(u8, valStart, len));
    } else if (group === 0x0028 && element === 0x1051) {
      windowWidth = parseDicomFirstNumber(readAscii(u8, valStart, len));
    } else if (group === 0x0028 && element === 0x1052) {
      const v = parseDicomFirstNumber(readAscii(u8, valStart, len));
      if (v !== null) rescaleIntercept = v;
    } else if (group === 0x0028 && element === 0x1053) {
      const v = parseDicomFirstNumber(readAscii(u8, valStart, len));
      if (v !== null) rescaleSlope = v;
    }
    void metaEnd;
  }

  if (numberOfFrames > 1) {
    throw new Error(`Multi-frame DICOM (${numberOfFrames} frames) cannot be opened in a 2D radiograph app; use a 3D CBCT app or DICOM View.`);
  }
  if (rows <= 0 || cols <= 0 || pixelDataOffset < 0) {
    throw new Error('DICOM file is missing Rows, Columns, or uncompressed PixelData');
  }
  if (samplesPerPixel !== 1) {
    throw new Error(`Unsupported DICOM SamplesPerPixel=${samplesPerPixel}; expected single-channel monochrome radiograph`);
  }
  if (transferSyntax === '1.2.840.10008.1.2.2') {
    throw new Error('Big-endian DICOM transfer syntax is not supported');
  }

  const pixelCount = rows * cols;
  const bytesPerSample = bitsAllocated === 16 ? 2 : 1;
  if (pixelDataOffset + pixelCount * bytesPerSample > u8.length || pixelDataLength < pixelCount * bytesPerSample) {
    throw new Error('DICOM PixelData is truncated');
  }

  const gray = new Float32Array(pixelCount);
  let min = Infinity;
  let max = -Infinity;
  const mask = bitsStored < 16 ? (1 << bitsStored) - 1 : 0xffff;

  for (let i = 0; i < pixelCount; i++) {
    let raw = 0;
    if (bytesPerSample === 2) {
      const o = pixelDataOffset + i * 2;
      raw = pixelRepresentation === 1 ? view.getInt16(o, true) : (view.getUint16(o, true) & mask);
    } else {
      raw = u8[pixelDataOffset + i];
    }
    const val = raw * rescaleSlope + rescaleIntercept;
    gray[i] = val;
    if (val < min) min = val;
    if (val > max) max = val;
  }

  // Normalize MONOCHROME1 (high raw = dark) to MONOCHROME2 (high = bright radiopaque)
  // so intensity profiles, thresholds, and display behave uniformly across sensors.
  const invertedFromMonochrome1 = photometric === 'MONOCHROME1';
  if (invertedFromMonochrome1) {
    for (let i = 0; i < pixelCount; i++) {
      gray[i] = max + min - gray[i];
    }
  }

  const rgba = grayFloatToRgba(gray, cols, rows, windowCenter, windowWidth, min, max, invertedFromMonochrome1);
  const meta = {
    format: 'dicom',
    modality,
    photometric,
    invertedFromMonochrome1,
    bitsAllocated,
    bitsStored,
    pixelSpacing,
    imagerPixelSpacing,
    magnificationFactor,
    windowCenter,
    windowWidth,
    min,
    max,
  };

  return {
    width: cols,
    height: rows,
    gray,
    rgba,
    min,
    max,
    calibration: calibrationFromDicomMeta(meta),
    meta,
  };
}

export function grayFloatToRgba(gray, width, height, windowCenter = null, windowWidth = null, minVal = null, maxVal = null, inverted = false) {
  let lo = minVal;
  let hi = maxVal;
  if (lo === null || hi === null) {
    lo = Infinity;
    hi = -Infinity;
    for (let i = 0; i < gray.length; i++) {
      const v = gray[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  let wLo = lo;
  let wHi = hi;
  if (Number.isFinite(windowCenter) && Number.isFinite(windowWidth) && windowWidth > 0 && !inverted) {
    wLo = windowCenter - 0.5 * windowWidth;
    wHi = windowCenter + 0.5 * windowWidth;
  }
  const span = wHi > wLo ? wHi - wLo : 1;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const t = Math.max(0, Math.min(1, (gray[i] - wLo) / span));
    const byte = Math.round(t * 255);
    const o = i * 4;
    rgba[o] = byte;
    rgba[o + 1] = byte;
    rgba[o + 2] = byte;
    rgba[o + 3] = 255;
  }
  return rgba;
}

export function decodePngRadiograph(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const img = decodePng(u8);
  const { width, height, channels, depth, data } = img;
  const count = width * height;
  const maxCode = depth === 16 ? 65535 : 255;
  const gray = new Float32Array(count);
  const rgba = new Uint8ClampedArray(count * 4);
  let min = Infinity;
  let max = -Infinity;

  for (let i = 0; i < count; i++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = maxCode;
    if (channels === 1) {
      r = g = b = data[i];
    } else if (channels === 2) {
      r = g = b = data[i * 2];
      a = data[i * 2 + 1];
    } else if (channels === 3) {
      r = data[i * 3];
      g = data[i * 3 + 1];
      b = data[i * 3 + 2];
    } else {
      r = data[i * 4];
      g = data[i * 4 + 1];
      b = data[i * 4 + 2];
      a = data[i * 4 + 3];
    }
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    gray[i] = lum;
    if (lum < min) min = lum;
    if (lum > max) max = lum;

    const scale = depth === 16 ? 255 / 65535 : 1;
    const o = i * 4;
    rgba[o] = Math.round(r * scale);
    rgba[o + 1] = Math.round(g * scale);
    rgba[o + 2] = Math.round(b * scale);
    rgba[o + 3] = Math.round(a * scale);
  }

  return {
    width,
    height,
    gray,
    rgba,
    min,
    max,
    calibration: uncalibrated('PNG radiograph carries no physical spacing; calibrate with ruler or px/mm.'),
    meta: { format: 'png', depth, channels, min, max },
  };
}

async function decodeBrowserImageBytes(u8, mimeType) {
  if (typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') {
    throw new Error('JPEG decoding requires a browser environment');
  }
  const blob = new Blob([u8], { type: mimeType });
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const width = bitmap.width;
    const height = bitmap.height;
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const imgData = ctx.getImageData(0, 0, width, height);
    return rgbaToRadiograph(imgData.data, width, height, mimeType === 'image/jpeg' ? 'jpeg' : 'image');
  }
  throw new Error('Browser does not support createImageBitmap');
}

export function rgbaToRadiograph(rgba, width, height, format = 'rgba') {
  const count = width * height;
  const gray = new Float32Array(count);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const lum = 0.2126 * rgba[o] + 0.7152 * rgba[o + 1] + 0.0722 * rgba[o + 2];
    gray[i] = lum;
    if (lum < min) min = lum;
    if (lum > max) max = lum;
  }
  return {
    width,
    height,
    gray,
    rgba: new Uint8ClampedArray(rgba),
    min,
    max,
    calibration: uncalibrated(`${format.toUpperCase()} image carries no physical spacing; calibrate with ruler or px/mm.`),
    meta: { format, depth: 8, channels: 4, min, max },
  };
}

export async function decodeRadiographBytes(bytes, filename = '') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (isDicomBytes(u8)) {
    return parseSimpleDicom(u8);
  }
  if (isPngBytes(u8)) {
    return decodePngRadiograph(u8);
  }
  if (isJpegBytes(u8)) {
    const orientation = readJpegExifOrientation(u8);
    const decoded = await decodeBrowserImageBytes(u8, 'image/jpeg');
    decoded.meta.exifOrientation = orientation;
    return decoded;
  }
  throw new Error(`Unsupported dental radiograph format for "${filename || 'input'}": expected PNG, JPEG, or uncompressed single-frame DICOM.`);
}

// Bilinearly sample a grayscale Float32Array image at fractional coordinates (x, y).
export function sampleGrayBilinear(gray, width, height, x, y) {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return null;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const v00 = gray[y0 * width + x0];
  const v10 = gray[y0 * width + x1];
  const v01 = gray[y1 * width + x0];
  const v11 = gray[y1 * width + x1];
  return (
    v00 * (1 - fx) * (1 - fy) +
    v10 * fx * (1 - fy) +
    v01 * (1 - fx) * fy +
    v11 * fx * fy
  );
}

// Sample a 1D intensity profile along a ray starting at origin in unit direction (dx, dy).
export function sampleLineProfile(gray, width, height, origin, dir, tMin, tMax, stepPx = 0.5) {
  const samples = [];
  for (let t = tMin; t <= tMax + 1e-6; t += stepPx) {
    const x = origin.x + dir.x * t;
    const y = origin.y + dir.y * t;
    const value = sampleGrayBilinear(gray, width, height, x, y);
    if (value !== null) {
      samples.push({ t, x, y, value });
    }
  }
  return samples;
}

export function encodeRgbaToPng(rgba, width, height) {
  return encodePng({
    width,
    height,
    data: rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength),
    channels: 4,
    depth: 8,
  });
}

export function encodeGrayToPng(gray, width, height, minVal = 0, maxVal = 255) {
  const rgba = grayFloatToRgba(gray, width, height, null, null, minVal, maxVal, false);
  return encodeRgbaToPng(rgba, width, height);
}
