// Browser & Node 2D dental radiograph IO:
// - Pre-allocation file-size & header-dimension guards (PNG IHDR, JPEG SOF, DICOM Rows/Cols)
// - PNG via fast-png with CRC checking, colorType===3 palette expansion (ignoring optional
//   PLTE on truecolor), non-interlaced 1/2/4-bit unpacking, and native/explicit handling for
//   Adam7 sub-byte layouts
// - JPEG in browser via createImageBitmap with bounds-checked EXIF orientation parsing
// - Uncompressed single-frame 8/16-bit DICOM (Implicit/Explicit VR LE allowlist, PS3.5 §7.1.2
//   long VRs including OV/SV/UV, structural sequence skipping, explicit BitsStored/HighBit/
//   PixelRepresentation sign extension, MONOCHROME1 normalization, PixelSpacingCalibrationType).

import { convertIndexedToRgb, decode as decodePng, encode as encodePng } from 'fast-png';
import { calibrationFromDicomMeta, uncalibrated } from './calibration.js';

export const MAX_RASTER_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_RASTER_PIXELS = 64_000_000;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ALLOWED_TRANSFER_SYNTAXES = new Set([
  '1.2.840.10008.1.2',   // Implicit VR Little Endian
  '1.2.840.10008.1.2.1', // Explicit VR Little Endian
]);
// DICOM PS3.5 §7.1.2: all Explicit VRs with 2 reserved bytes + 4-byte unsigned length.
const EXPLICIT_LONG_VRS = new Set([
  'OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV',
]);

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

// Compute lowercase hex SHA-256 digest of bytes (works in modern browsers & Node >= 20).
export async function sha256Hex(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', u8);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i++) {
    hex += out[i].toString(16).padStart(2, '0');
  }
  return hex;
}

// Check File.size before reading bytes into memory.
export async function readImageFileChecked(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('Invalid image file input');
  }
  if (Number.isFinite(file.size) && file.size > MAX_RASTER_FILE_BYTES) {
    throw new Error(`Input "${file.name || 'image'}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB)`);
  }
  const buffer = await file.arrayBuffer();
  const u8 = new Uint8Array(buffer);
  if (u8.byteLength > MAX_RASTER_FILE_BYTES) {
    throw new Error(`Input "${file.name || 'image'}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB)`);
  }
  return u8;
}

const PNG_CHANNELS_BY_COLOR_TYPE = {
  0: 1, // Grayscale
  2: 3, // Truecolor
  3: 1, // Indexed
  4: 2, // Grayscale + Alpha
  6: 4, // Truecolor + Alpha
};

// Walk all PNG chunks to verify:
// 1. First chunk is a valid 13-byte IHDR and NO duplicate IHDR exists (preventing
//    decoder dimension override).
// 2. Every chunk length fits strictly within u8.length and ends at IEND.
// 3. Returns IHDR metadata + collected IDAT byte spans for bounded inflation check.
export function readPngIhdr(u8) {
  if (!isPngBytes(u8) || u8.length < 33) {
    throw new Error('Truncated or invalid PNG header');
  }
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const ihdrLen = view.getUint32(8, false);
  const tag = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
  if (tag !== 'IHDR' || ihdrLen !== 13) {
    throw new Error('PNG file is missing a valid IHDR chunk');
  }
  const ihdr = {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
    bitDepth: u8[24],
    colorType: u8[25],
    compressionMethod: u8[26],
    filterMethod: u8[27],
    interlaceMethod: u8[28],
  };

  let pos = 8;
  let ihdrCount = 0;
  let iendSeen = false;
  const idatChunks = [];
  const safeChunkSlices = [u8.subarray(0, 8)];
  let strippedAncillary = false;
  const UNSAFE_COMPRESSED_ANCILLARY = new Set(['iCCP', 'zTXt', 'iTXt']);
  while (pos + 12 <= u8.length) {
    const chunkLen = view.getUint32(pos, false);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    const dataStart = pos + 8;
    const chunkEnd = dataStart + chunkLen + 4; // +4 CRC
    if (chunkLen > 0x7fffffff || chunkEnd > u8.length) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }
    if (type === 'IHDR') {
      ihdrCount++;
      if (ihdrCount > 1) {
        throw new Error('Invalid PNG: duplicate IHDR chunk detected');
      }
    } else if (type === 'IDAT') {
      idatChunks.push(u8.subarray(dataStart, dataStart + chunkLen));
    }
    if (UNSAFE_COMPRESSED_ANCILLARY.has(type)) {
      strippedAncillary = true;
    } else {
      safeChunkSlices.push(u8.subarray(pos, chunkEnd));
    }
    if (type === 'IEND') {
      iendSeen = true;
      break;
    }
    pos = chunkEnd;
  }
  if (!iendSeen) {
    throw new Error('Truncated PNG: missing IEND chunk');
  }
  let sanitized = u8;
  if (strippedAncillary) {
    const totalLen = safeChunkSlices.reduce((s, c) => s + c.length, 0);
    sanitized = new Uint8Array(totalLen);
    let off = 0;
    for (const slice of safeChunkSlices) {
      sanitized.set(slice, off);
      off += slice.length;
    }
  }
  return { ...ihdr, idatChunks, sanitized, strippedAncillary };
}

function maxExpectedPngInflatedBytes(ihdr) {
  const channels = PNG_CHANNELS_BY_COLOR_TYPE[ihdr.colorType];
  if (!channels) return { maxBytes: 0, filterRows: 0 };
  if (ihdr.interlaceMethod === 0) {
    const rowBytes = Math.ceil((ihdr.width * channels * ihdr.bitDepth) / 8);
    return { maxBytes: ihdr.height * (1 + rowBytes), filterRows: ihdr.height };
  }
  const passes = [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
  ];
  let maxBytes = 0;
  let filterRows = 0;
  for (const [x0, y0, xs, ys] of passes) {
    const pw = Math.ceil((ihdr.width - x0) / xs);
    const ph = Math.ceil((ihdr.height - y0) / ys);
    if (pw > 0 && ph > 0) {
      filterRows += ph;
      maxBytes += ph * (1 + Math.ceil((pw * channels * ihdr.bitDepth) / 8));
    }
  }
  return { maxBytes, filterRows };
}

// Verify that decompressing the PNG IDAT stream does not exceed the IHDR-derived byte budget
// (bounding memory before fast-png inflates the entire image).
async function verifyPngInflationBudget(ihdr) {
  if (!ihdr.idatChunks?.length) return;
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('PNG decompression budget enforcement requires DecompressionStream');
  }
  const { maxBytes, filterRows } = maxExpectedPngInflatedBytes(ihdr);
  const absoluteCeiling = MAX_RASTER_PIXELS * 8 + filterRows;
  if (maxBytes <= 0 || maxBytes > absoluteCeiling) {
    throw new Error(`PNG decoded byte budget (${maxBytes} bytes) exceeds supported limit`);
  }
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  let inflated = 0;
  let exceeded = false;

  const writePromise = (async () => {
    try {
      for (const chunk of ihdr.idatChunks) {
        if (exceeded) break;
        await writer.write(chunk);
      }
      if (!exceeded) await writer.close();
    } catch {
      // Expected if reader cancels on decompression-bomb abort.
    }
  })();

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      inflated += value.byteLength;
      if (inflated > maxBytes) {
        exceeded = true;
        await reader.cancel('PNG inflated byte budget exceeded');
        await writer.abort('PNG inflated byte budget exceeded').catch(() => {});
        throw new Error(`PNG inflated data exceeds IHDR byte budget (${maxBytes} bytes)`);
      }
    }
  } finally {
    await writePromise;
  }
}

// Read JPEG frame dimensions from SOF marker before calling createImageBitmap.
export function readJpegDimensions(u8) {
  if (!isJpegBytes(u8)) return null;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let offset = 2;
  while (offset + 4 <= u8.length) {
    if (u8[offset] !== 0xff) break;
    while (offset < u8.length && u8[offset] === 0xff) offset++;
    if (offset >= u8.length) break;
    const marker = u8[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > u8.length) break;
    const length = view.getUint16(offset, false);
    if (length < 2) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= u8.length) {
      return {
        height: view.getUint16(offset + 3, false),
        width: view.getUint16(offset + 5, false),
      };
    }
    offset = Math.min(u8.length, offset + length);
  }
  return null;
}

// Parse EXIF Orientation tag (0x0112) from JPEG APP1 marker; defaults to 1 on malformed/truncated segments.
export function readJpegExifOrientation(u8) {
  if (!isJpegBytes(u8)) return 1;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let offset = 2;
  while (offset + 4 <= u8.length) {
    if (u8[offset] !== 0xff) break;
    const marker = u8[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > u8.length) break;
    const length = view.getUint16(offset, false);
    if (length < 2) break;
    const segEnd = Math.min(u8.length, offset + length);
    if (marker === 0xe1 && offset + 16 <= segEnd) {
      if (
        u8[offset + 2] === 0x45 &&
        u8[offset + 3] === 0x78 &&
        u8[offset + 4] === 0x69 &&
        u8[offset + 5] === 0x66 &&
        u8[offset + 6] === 0x00 &&
        u8[offset + 7] === 0x00
      ) {
        const tiffStart = offset + 8;
        if (tiffStart + 8 > segEnd) return 1;
        const little = u8[tiffStart] === 0x49 && u8[tiffStart + 1] === 0x49;
        const big = u8[tiffStart] === 0x4d && u8[tiffStart + 1] === 0x4d;
        if (!little && !big) return 1;
        const ifdOffset = view.getUint32(tiffStart + 4, little);
        const dirStart = tiffStart + ifdOffset;
        if (dirStart < tiffStart || dirStart + 2 > segEnd) return 1;
        const entries = view.getUint16(dirStart, little);
        for (let i = 0; i < entries; i++) {
          const entry = dirStart + 2 + i * 12;
          if (entry + 12 > segEnd) break;
          if (view.getUint16(entry, little) === 0x0112) {
            const val = view.getUint16(entry + 8, little);
            return val >= 1 && val <= 8 ? val : 1;
          }
        }
      }
    }
    offset = segEnd;
  }
  return 1;
}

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

function skipUndefinedLengthSequence(u8, view, startPos, isImplicit) {
  let pos = startPos;
  while (pos + 8 <= u8.length) {
    const g = view.getUint16(pos, true);
    const e = view.getUint16(pos + 2, true);
    const len = view.getUint32(pos + 4, true);
    pos += 8;
    if (g === 0xfffe && e === 0xe0dd) {
      return pos;
    }
    if (g === 0xfffe && e === 0xe000) {
      if (len === 0xffffffff) {
        pos = skipUndefinedLengthItem(u8, view, pos, isImplicit);
      } else {
        if (pos + len > u8.length) {
          throw new Error('Truncated DICOM sequence item');
        }
        pos += len;
      }
      continue;
    }
    throw new Error(`Malformed DICOM sequence delimiter (0x${g.toString(16)},0x${e.toString(16)})`);
  }
  throw new Error('Unterminated undefined-length DICOM sequence');
}

function skipUndefinedLengthItem(u8, view, startPos, isImplicit) {
  let pos = startPos;
  while (pos + 8 <= u8.length) {
    const g = view.getUint16(pos, true);
    const e = view.getUint16(pos + 2, true);
    if (g === 0xfffe && e === 0xe00d) {
      return pos + 8;
    }
    pos += 4;
    let len = 0;
    if (isImplicit) {
      len = view.getUint32(pos, true);
      pos += 4;
    } else {
      if (pos + 4 > u8.length) throw new Error('Truncated DICOM element inside sequence item');
      const vr = String.fromCharCode(u8[pos], u8[pos + 1]);
      pos += 2;
      if (EXPLICIT_LONG_VRS.has(vr)) {
        if (pos + 6 > u8.length) throw new Error('Truncated DICOM long-VR element inside sequence item');
        pos += 2;
        len = view.getUint32(pos, true);
        pos += 4;
      } else {
        len = view.getUint16(pos, true);
        pos += 2;
      }
    }
    if (len === 0xffffffff) {
      pos = skipUndefinedLengthSequence(u8, view, pos, isImplicit);
    } else {
      if (pos + len > u8.length) throw new Error('Truncated DICOM element value inside sequence item');
      pos += len;
    }
  }
  throw new Error('Unterminated undefined-length DICOM sequence item');
}

// Parse uncompressed single-frame DICOM (Explicit or Implicit VR Little Endian).
export function parseSimpleDicom(u8) {
  if (!isDicomBytes(u8)) {
    throw new Error('Not a valid Part-10 DICOM file (missing DICM preamble)');
  }
  if (u8.byteLength > MAX_RASTER_FILE_BYTES) {
    throw new Error(`DICOM file exceeds maximum supported 2D radiograph size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB)`);
  }
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let pos = 132;
  let transferSyntax = '1.2.840.10008.1.2.1';
  let rows = 0;
  let cols = 0;
  let bitsAllocated = 0;
  let bitsStored = 0;
  let bitsStoredSeen = false;
  let highBit = null;
  let pixelRepresentation = 0;
  let samplesPerPixel = 1;
  let photometric = 'MONOCHROME2';
  let rescaleSlope = 1;
  let rescaleIntercept = 0;
  let windowCenter = null;
  let windowWidth = null;
  let pixelSpacing = null;
  let pixelSpacingCalibrationType = null;
  let imagerPixelSpacing = null;
  let magnificationFactor = null;
  let modality = '';
  let numberOfFrames = 1;
  let pixelDataOffset = -1;
  let pixelDataLength = 0;

  while (pos + 8 <= u8.length) {
    const group = view.getUint16(pos, true);
    const element = view.getUint16(pos + 2, true);
    pos += 4;

    const inMeta = group === 0x0002;
    if (!inMeta && !ALLOWED_TRANSFER_SYNTAXES.has(transferSyntax)) {
      throw new Error(`Unsupported DICOM transfer syntax "${transferSyntax}"; only uncompressed Implicit/Explicit VR Little Endian radiographs are supported.`);
    }
    const isImplicit = !inMeta && transferSyntax === '1.2.840.10008.1.2';
    let vr = '';
    let len = 0;

    if (isImplicit) {
      if (pos + 4 > u8.length) throw new Error('Truncated DICOM implicit-VR element header');
      len = view.getUint32(pos, true);
      pos += 4;
    } else {
      if (pos + 4 > u8.length) throw new Error('Truncated DICOM explicit-VR element header');
      vr = String.fromCharCode(u8[pos], u8[pos + 1]);
      pos += 2;
      if (EXPLICIT_LONG_VRS.has(vr)) {
        if (pos + 6 > u8.length) throw new Error('Truncated DICOM long-VR element header');
        pos += 2;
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
      if (pos + len > u8.length) {
        throw new Error('DICOM PixelData length extends past end of file');
      }
      pixelDataOffset = pos;
      pixelDataLength = len;
      break;
    }

    if (len === 0xffffffff) {
      pos = skipUndefinedLengthSequence(u8, view, pos, isImplicit);
      continue;
    }

    const valStart = pos;
    if (valStart + len > u8.length) {
      throw new Error(`Truncated DICOM element (0x${group.toString(16)},0x${element.toString(16)})`);
    }
    pos = valStart + len;

    if (group === 0x0002 && element === 0x0010) {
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
      if (!Number.isInteger(nf) || nf < 1) {
        throw new Error('Invalid DICOM NumberOfFrames value');
      }
      numberOfFrames = nf;
    } else if (group === 0x0028 && element === 0x0010 && len >= 2) {
      rows = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0011 && len >= 2) {
      cols = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0030) {
      pixelSpacing = parseDicomDecimalPair(readAscii(u8, valStart, len));
    } else if (group === 0x0028 && element === 0x0a02) {
      pixelSpacingCalibrationType = readAscii(u8, valStart, len);
    } else if (group === 0x0028 && element === 0x0100 && len >= 2) {
      bitsAllocated = view.getUint16(valStart, true);
    } else if (group === 0x0028 && element === 0x0101 && len >= 2) {
      bitsStored = view.getUint16(valStart, true);
      bitsStoredSeen = true;
    } else if (group === 0x0028 && element === 0x0102 && len >= 2) {
      highBit = view.getUint16(valStart, true);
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
  }

  if (numberOfFrames > 1) {
    throw new Error(`Multi-frame DICOM (${numberOfFrames} frames) cannot be opened in a 2D radiograph app; use a 3D CBCT app or DICOM View.`);
  }
  if (rows <= 0 || cols <= 0 || pixelDataOffset < 0) {
    throw new Error('DICOM file is missing Rows, Columns, or uncompressed PixelData');
  }
  const pixelCount = rows * cols;
  if (pixelCount > MAX_RASTER_PIXELS) {
    throw new Error(`DICOM dimensions (${cols}×${rows}) exceed maximum supported 2D radiograph budget (${MAX_RASTER_PIXELS} pixels)`);
  }
  if (samplesPerPixel !== 1) {
    throw new Error(`Unsupported DICOM SamplesPerPixel=${samplesPerPixel}; expected single-channel monochrome radiograph`);
  }
  if (bitsAllocated !== 8 && bitsAllocated !== 16) {
    throw new Error(`Unsupported DICOM BitsAllocated=${bitsAllocated}; expected 8 or 16`);
  }
  const effBitsStored = bitsStoredSeen ? bitsStored : bitsAllocated;
  if (effBitsStored < 1 || effBitsStored > bitsAllocated) {
    throw new Error(`Invalid DICOM BitsStored=${effBitsStored} for BitsAllocated=${bitsAllocated}`);
  }
  const effHighBit = highBit === null ? effBitsStored - 1 : highBit;
  if (effHighBit < effBitsStored - 1 || effHighBit >= bitsAllocated) {
    throw new Error(`Invalid DICOM HighBit=${effHighBit} for BitsStored=${effBitsStored}, BitsAllocated=${bitsAllocated}`);
  }
  if (pixelRepresentation !== 0 && pixelRepresentation !== 1) {
    throw new Error(`Invalid DICOM PixelRepresentation=${pixelRepresentation}; expected 0 or 1`);
  }

  const bytesPerSample = bitsAllocated === 16 ? 2 : 1;
  const requiredBytes = pixelCount * bytesPerSample;
  if (pixelDataLength < requiredBytes || pixelDataOffset + requiredBytes > u8.length) {
    throw new Error('DICOM PixelData is shorter than Rows × Columns × BytesPerSample');
  }

  const gray = new Float32Array(pixelCount);
  let min = Infinity;
  let max = -Infinity;
  const shift = effHighBit - (effBitsStored - 1);
  const mask = effBitsStored === 16 ? 0xffff : (1 << effBitsStored) - 1;
  const signBit = 1 << (effBitsStored - 1);
  const signExtendSub = 1 << effBitsStored;

  for (let i = 0; i < pixelCount; i++) {
    const word = bytesPerSample === 2
      ? view.getUint16(pixelDataOffset + i * 2, true)
      : u8[pixelDataOffset + i];
    let sample = (word >>> shift) & mask;
    if (pixelRepresentation === 1 && (sample & signBit) !== 0) {
      sample -= signExtendSub;
    }
    const val = sample * rescaleSlope + rescaleIntercept;
    gray[i] = val;
    if (val < min) min = val;
    if (val > max) max = val;
  }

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
    bitsStored: effBitsStored,
    highBit: effHighBit,
    pixelRepresentation,
    pixelSpacing,
    calibrationType: pixelSpacingCalibrationType,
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
  if (Number.isFinite(windowCenter) && Number.isFinite(windowWidth) && windowWidth > 0) {
    const effCenter = inverted ? lo + hi - windowCenter : windowCenter;
    wLo = effCenter - 0.5 * windowWidth;
    wHi = effCenter + 0.5 * windowWidth;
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

function unpackLowBitGray(data, width, height, depth) {
  const rowBytes = Math.ceil((width * depth) / 8);
  const expected = rowBytes * height;
  if (data.length !== expected) {
    throw new Error(`Invalid packed ${depth}-bit PNG grayscale buffer length (got ${data.length}, expected ${expected})`);
  }
  const maxLevel = (1 << depth) - 1;
  const out = new Uint8Array(width * height);
  const mask = maxLevel;
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const bitIndex = x * depth;
      const byteVal = data[rowOffset + (bitIndex >> 3)];
      const shift = 8 - depth - (bitIndex & 7);
      const sample = (byteVal >>> shift) & mask;
      out[y * width + x] = Math.round((sample * 255) / maxLevel);
    }
  }
  return out;
}

function decodeVerifiedPng(ihdr) {
  if (ihdr.interlaceMethod === 1 && ihdr.bitDepth < 8) {
    throw new Error(`Interlaced (Adam7) ${ihdr.bitDepth}-bit PNGs are not supported by the pure-JS PNG decoder; re-save as 8-bit or non-interlaced PNG.`);
  }

  const img = decodePng(ihdr.sanitized, { checkCrc: true });
  const { width, height } = img;
  const count = width * height;
  const isIndexed = ihdr.colorType === 3;

  let data = img.data;
  let channels = img.channels;
  let depth = img.depth;

  if (isIndexed) {
    if (!img.palette || !img.palette.length) {
      throw new Error('Indexed PNG (colorType 3) is missing a PLTE palette');
    }
    data = convertIndexedToRgb(img);
    channels = img.palette[0].length;
    depth = 8;
  } else if (depth < 8) {
    if (channels !== 1) {
      throw new Error(`Unsupported ${depth}-bit PNG with ${channels} channels`);
    }
    data = unpackLowBitGray(data, width, height, depth);
    depth = 8;
  }

  const expectedSamples = count * channels;
  if (data.length !== expectedSamples) {
    throw new Error(`Decoded PNG sample count mismatch (got ${data.length}, expected ${expectedSamples})`);
  }

  const maxCode = depth === 16 ? 65535 : 255;
  const gray = new Float32Array(count);
  const rgba = new Uint8ClampedArray(count * 4);
  let min = Infinity;
  let max = -Infinity;
  let rgbMin = Infinity;
  let rgbMax = -Infinity;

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

    if (depth === 16) {
      if (r < rgbMin) rgbMin = r;
      if (g < rgbMin) rgbMin = g;
      if (b < rgbMin) rgbMin = b;
      if (r > rgbMax) rgbMax = r;
      if (g > rgbMax) rgbMax = g;
      if (b > rgbMax) rgbMax = b;
    } else {
      const o = i * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = a;
    }
  }

  if (depth === 16) {
    let base = 0;
    let span = 65535;
    if (rgbMax > rgbMin) {
      let lo = rgbMin;
      let hi = rgbMax;
      if (count >= 64) {
        const hist = new Uint32Array(65536);
        let totalSamples = 0;
        if (channels === 1) {
          for (let i = 0; i < count; i++) hist[data[i]]++;
          totalSamples = count;
        } else if (channels === 2) {
          for (let i = 0; i < count; i++) hist[data[i * 2]]++;
          totalSamples = count;
        } else {
          for (let i = 0; i < count; i++) {
            const off = i * channels;
            hist[data[off]]++;
            hist[data[off + 1]]++;
            hist[data[off + 2]]++;
          }
          totalSamples = count * 3;
        }
        const loRank = Math.floor(totalSamples * 0.01);
        const hiRank = Math.floor(totalSamples * 0.985);
        let cum = 0;
        let pLo = rgbMin;
        let pHi = rgbMax;
        let foundLo = false;
        for (let v = rgbMin; v <= rgbMax; v++) {
          cum += hist[v];
          if (!foundLo && cum > loRank) {
            pLo = v;
            foundLo = true;
          }
          if (cum > hiRank) {
            pHi = v;
            break;
          }
        }
        if (pHi > pLo) {
          lo = pLo;
          hi = pHi;
        }
      }
      base = lo;
      span = hi - lo;
    }
    const alphaScale = 255 / 65535;
    for (let i = 0; i < count; i++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 65535;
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
      const o = i * 4;
      rgba[o] = Math.max(0, Math.min(255, Math.round(((r - base) / span) * 255)));
      rgba[o + 1] = Math.max(0, Math.min(255, Math.round(((g - base) / span) * 255)));
      rgba[o + 2] = Math.max(0, Math.min(255, Math.round(((b - base) / span) * 255)));
      rgba[o + 3] = Math.round(a * alphaScale);
    }
  }

  return {
    width,
    height,
    gray,
    rgba,
    min,
    max,
    calibration: uncalibrated('PNG radiograph carries no physical spacing; calibrate with ruler or px/mm.'),
    meta: { format: 'png', depth: ihdr.bitDepth, colorType: ihdr.colorType, channels: img.channels, indexed: isIndexed, min, max },
  };
}

export async function decodePngRadiograph(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength > MAX_RASTER_FILE_BYTES) {
    throw new Error(`PNG file exceeds maximum supported size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB)`);
  }
  const ihdr = readPngIhdr(u8);
  if (ihdr.width <= 0 || ihdr.height <= 0 || ihdr.width * ihdr.height > MAX_RASTER_PIXELS) {
    throw new Error(`PNG dimensions (${ihdr.width}×${ihdr.height}) exceed maximum supported 2D radiograph budget`);
  }
  await verifyPngInflationBudget(ihdr);
  return decodeVerifiedPng(ihdr);
}

async function decodeBrowserImageBytes(u8, mimeType) {
  if (typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') {
    throw new Error(`${mimeType} decoding requires a browser environment`);
  }
  const blob = new Blob([u8], { type: mimeType });
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const width = bitmap.width;
    const height = bitmap.height;
    if (width * height > MAX_RASTER_PIXELS) {
      bitmap.close?.();
      throw new Error(`Image dimensions (${width}×${height}) exceed maximum supported 2D radiograph budget`);
    }
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const imgData = ctx.getImageData(0, 0, width, height);
    return rgbaToRadiograph(imgData.data, width, height, mimeType === 'image/jpeg' ? 'jpeg' : 'png');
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
  if (u8.byteLength > MAX_RASTER_FILE_BYTES) {
    throw new Error(`Input "${filename || 'image'}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB)`);
  }
  if (isDicomBytes(u8)) {
    return parseSimpleDicom(u8);
  }
  if (isPngBytes(u8)) {
    const ihdr = readPngIhdr(u8);
    if (ihdr.width <= 0 || ihdr.height <= 0 || ihdr.width * ihdr.height > MAX_RASTER_PIXELS) {
      throw new Error(`PNG dimensions (${ihdr.width}×${ihdr.height}) exceed maximum supported 2D radiograph budget`);
    }
    await verifyPngInflationBudget(ihdr);
    if (ihdr.interlaceMethod === 1 && ihdr.bitDepth < 8 && typeof createImageBitmap === 'function') {
      return decodeBrowserImageBytes(ihdr.sanitized, 'image/png');
    }
    return decodeVerifiedPng(ihdr);
  }
  if (isJpegBytes(u8)) {
    const dims = readJpegDimensions(u8);
    if (dims && dims.width > 0 && dims.height > 0 && dims.width * dims.height > MAX_RASTER_PIXELS) {
      throw new Error(`JPEG dimensions (${dims.width}×${dims.height}) exceed maximum supported 2D radiograph budget`);
    }
    const orientation = readJpegExifOrientation(u8);
    const decoded = await decodeBrowserImageBytes(u8, 'image/jpeg');
    decoded.meta.exifOrientation = orientation;
    return decoded;
  }
  throw new Error(`Unsupported dental radiograph format for "${filename || 'input'}": expected PNG, JPEG, or uncompressed single-frame DICOM.`);
}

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
