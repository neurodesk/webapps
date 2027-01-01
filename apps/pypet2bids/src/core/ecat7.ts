/**
 * Pure-TypeScript Siemens ECAT 7 (`.v` / `.v.gz`) binary reader, NIfTI-1 writer,
 * and PET-BIDS JSON sidecar generator.
 *
 * Faithfully ports `pypet2bids/read_ecat.py`, `pypet2bids/ecat2nii.py`,
 * `pypet2bids/ecat.py`, and `nibabel.ecat.EcatSubHeader.get_frame_affine()`
 * for ECAT 7.0, 7.2, and 7.3 Volume 16 (FILE_TYPE === 7) scans.
 */

import { Gunzip, gzipSync } from "fflate";
import {
  PYPET2BIDS_REFERENCE_VERSION,
  SIDECAR_TEMPLATE_SHORT_KEYS,
  checkMetaRadioInputs,
  checkPetBidsSidecar,
  getReconMethod,
  parseClockTimeSeconds,
  scrubPetExportMetadata,
  type SidecarValidationReport,
} from "./pet-metadata.ts";

const ASCII_DECODER = new TextDecoder("utf-8", { fatal: false });

export interface EcatMainHeader {
  MAGIC_NUMBER: string;
  ORIGINAL_FILE_NAME: string;
  SW_VERSION: number;
  SYSTEM_TYPE: number;
  FILE_TYPE: number;
  SERIAL_NUMBER: string;
  SCAN_START_TIME: number;
  ISOTOPE_NAME: string;
  ISOTOPE_HALFLIFE: number;
  RADIOPHARMACEUTICAL: string;
  ECAT_CALIBRATION_FACTOR: number;
  CALIBRATION_UNITS: number;
  CALIBRATION_UNITS_LABEL: number;
  STUDY_TYPE: string;
  PATIENT_ID: string;
  PATIENT_NAME: string;
  STUDY_DESCRIPTION: string;
  ACQUISITION_TYPE: number;
  PATIENT_ORIENTATION: number;
  FACILITY_NAME: string;
  NUM_PLANES: number;
  NUM_FRAMES: number;
  NUM_GATES: number;
  NUM_BED_POS: number;
  PLANE_SEPARATION: number;
  LWR_SCTR_THRES: number;
  LWR_TRUE_THRES: number;
  UPR_TRUE_THRES: number;
  USER_PROCESS_CODE: string;
  ACQUISITION_MODE: number;
  BIN_SIZE: number;
  BRANCHING_FRACTION: number;
  DOSE_START_TIME: number;
  DOSAGE: number;
  WELL_COUNTER_CORR_FACTOR: number;
  DATA_UNITS: string;
  SEPTA_STATE: number;
}

export interface EcatSubHeader {
  DATA_TYPE: number;
  NUM_DIMENSIONS: number;
  X_DIMENSION: number;
  Y_DIMENSION: number;
  Z_DIMENSION: number;
  X_OFFSET: number;
  Y_OFFSET: number;
  Z_OFFSET: number;
  RECON_ZOOM: number;
  SCALE_FACTOR: number;
  IMAGE_MIN: number;
  IMAGE_MAX: number;
  X_PIXEL_SIZE: number;
  Y_PIXEL_SIZE: number;
  Z_PIXEL_SIZE: number;
  /** Seconds (converted from msec in ECAT header, matching pypet2bids). */
  FRAME_DURATION: number;
  /** Seconds (converted from msec in ECAT header, matching pypet2bids). */
  FRAME_START_TIME: number;
  FILTER_CODE: number;
  X_RESOLUTION: number;
  Y_RESOLUTION: number;
  Z_RESOLUTION: number;
  Z_ROTATION_ANGLE: number;
  DECAY_CORR_FCTR: number;
  PROCESSING_CODE: number;
  ANNOTATION: string;
  SCATTER_TYPE: number;
  RECON_TYPE: number;
  RECON_VIEWS: number;
  PROMPT_RATE?: number;
  RANDOM_RATE?: number;
  SINGLES_RATE?: number;
  SCATTER_FRACTION?: number;
}

export interface Ecat7Data {
  mainHeader: EcatMainHeader;
  subheaders: EcatSubHeader[];
  /**
   * 4D raw voxel buffer in Fortran (column-major) order per frame:
   * index = x + nx * (y + ny * (z + nz * t)).
   */
  frames: Array<Int16Array | Float32Array>;
  shape: [number, number, number, number];
  /** 4x4 affine matrix (row-major) matching `nibabel.ecat.load().affine`. */
  affine: number[][];
}

function readCleanString(bytes: Uint8Array, offset: number, length: number): string {
  const slice = bytes.subarray(offset, offset + length);
  const nonZero: number[] = [];
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] !== 0) nonZero.push(slice[i]);
  }
  return ASCII_DECODER.decode(new Uint8Array(nonZero));
}

export const MAX_ECAT_EXPANDED_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Streaming bounded gzip decompressor that enforces `maxBytes` BEFORE inflating
 * an entire archive into memory.
 */
export function boundedGunzip(
  bytes: Uint8Array,
  maxBytes = MAX_ECAT_EXPANDED_BYTES,
): Uint8Array {
  if (!isGzipBytes(bytes)) {
    if (bytes.length > maxBytes) {
      throw new Error(
        `ECAT 7 volume size (${Math.round(bytes.length / (1024 * 1024))} MiB) exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB browser limit.`,
      );
    }
    return bytes;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const STOP_OVERFLOW = Symbol("stop-gzip-overflow");
  const gunzip = new Gunzip((chunk) => {
    total += chunk.length;
    if (total > maxBytes) {
      throw STOP_OVERFLOW;
    }
    chunks.push(chunk);
  });

  // Cap compressed input slice size relative to maxBytes (accounting for deflate's
  // theoretical ~1032x max ratio) so inflation aborts promptly even on gzip bombs.
  const step = Math.min(16 * 1024, Math.max(16, Math.floor(maxBytes / 1024)));
  try {
    for (let off = 0; off < bytes.length; off += step) {
      const end = Math.min(off + step, bytes.length);
      gunzip.push(bytes.subarray(off, end), end === bytes.length);
    }
  } catch (err) {
    if (err === STOP_OVERFLOW) {
      throw new Error(
        `Expanded ECAT 7 volume exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB browser limit.`,
      );
    }
    throw err;
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * Decompress only the first `prefixBytes` of a gzipped file and abort inflation
 * immediately once enough header bytes are collected, so magic sniffing never
 * expands a large or highly compressible gzip payload on the main thread.
 */
function readGzipPrefix(bytes: Uint8Array, prefixBytes = 512): Uint8Array {
  if (!isGzipBytes(bytes)) {
    return bytes.subarray(0, Math.min(bytes.length, prefixBytes));
  }
  const out = new Uint8Array(prefixBytes);
  let written = 0;
  let inflated = 0;
  const maxProbeInflation = Math.max(prefixBytes * 64, 32768);
  const STOP_PROBE = Symbol("stop-gzip-probe");

  const gunzip = new Gunzip((chunk) => {
    inflated += chunk.length;
    if (written < prefixBytes) {
      const take = Math.min(chunk.length, prefixBytes - written);
      out.set(chunk.subarray(0, take), written);
      written += take;
    }
    if (written >= prefixBytes || inflated > maxProbeInflation) {
      throw STOP_PROBE;
    }
  });

  // Push tiny 16-byte compressed slices so even a 1000:1 gzip bomb inflates <= ~16 KiB
  const step = 16;
  try {
    for (let off = 0; off < bytes.length && written < prefixBytes; off += step) {
      const end = Math.min(off + step, bytes.length);
      gunzip.push(bytes.subarray(off, end), end === bytes.length);
    }
  } catch (err) {
    if (err !== STOP_PROBE) throw err;
  }
  return out.subarray(0, written);
}

/** Quick check whether raw or gzipped bytes start with an ECAT 7 MATRIX7 header (reads at most 512 bytes). */
export function isEcat7Bytes(bytes: Uint8Array): boolean {
  try {
    const prefix = readGzipPrefix(bytes, 512);
    if (prefix.length < 512) return false;
    const magic = readCleanString(prefix, 0, 14);
    if (!magic.startsWith("MATRIX7")) return false;
    const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
    const swVersion = view.getUint16(46, false);
    return swVersion === 70 || swVersion === 72 || swVersion === 73;
  } catch {
    return false;
  }
}

export interface Ecat7Inspection {
  swVersion: number;
  isotopeName: string;
  shape: [number, number, number, number];
}

/**
 * Validate ECAT 7 main header, directory chain, and frame subheaders with bounded
 * gzip expansion without allocating/decoding all voxel buffers.
 */
export function inspectEcat7Header(
  bytes: Uint8Array,
  maxExpandedBytes = MAX_ECAT_EXPANDED_BYTES,
): Ecat7Inspection {
  const raw = boundedGunzip(bytes, maxExpandedBytes);
  if (raw.length < 1024) {
    throw new Error("File is too small to be a valid ECAT 7 image.");
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const mainHeader = parseMainHeader(raw, view);
  if (!mainHeader.MAGIC_NUMBER.startsWith("MATRIX7")) {
    throw new Error(`Invalid ECAT 7 magic header: "${mainHeader.MAGIC_NUMBER}"`);
  }
  if (![70, 72, 73].includes(mainHeader.SW_VERSION)) {
    throw new Error(`Unsupported ECAT software version ${mainHeader.SW_VERSION} (expected 70, 72, or 73).`);
  }
  if (mainHeader.FILE_TYPE !== 7) {
    throw new Error(`Unsupported ECAT FILE_TYPE ${mainHeader.FILE_TYPE}; only Volume 16 (7) is supported.`);
  }
  const directory = parseDirectory(view, raw.length);
  if (directory.length === 0) {
    throw new Error("ECAT 7 directory contains no image frames.");
  }
  if (mainHeader.NUM_FRAMES > 0 && directory.length !== mainHeader.NUM_FRAMES) {
    throw new Error(
      `ECAT 7 header declares NUM_FRAMES=${mainHeader.NUM_FRAMES}, but directory contains ${directory.length} frame(s).`,
    );
  }
  const entry0 = directory[0];
  const sh0Off = 512 * (entry0.startBlock - 1);
  if (entry0.startBlock < 2 || entry0.endBlock < entry0.startBlock || sh0Off + 512 > raw.length) {
    throw new Error(`ECAT frame 1 block range [${entry0.startBlock}, ${entry0.endBlock}] is invalid.`);
  }
  const sh0 = parseSubHeader7(raw, view, sh0Off, mainHeader.SW_VERSION);
  if (sh0.X_DIMENSION <= 0 || sh0.Y_DIMENSION <= 0 || sh0.Z_DIMENSION <= 0) {
    throw new Error(
      `ECAT frame 1 has invalid dimensions (${sh0.X_DIMENSION}x${sh0.Y_DIMENSION}x${sh0.Z_DIMENSION}).`,
    );
  }
  return {
    swVersion: mainHeader.SW_VERSION,
    isotopeName: mainHeader.ISOTOPE_NAME || "PET",
    shape: [sh0.X_DIMENSION, sh0.Y_DIMENSION, sh0.Z_DIMENSION, directory.length],
  };
}

function parseMainHeader(raw: Uint8Array, view: DataView): EcatMainHeader {
  return {
    MAGIC_NUMBER: readCleanString(raw, 0, 14),
    ORIGINAL_FILE_NAME: readCleanString(raw, 14, 32),
    SW_VERSION: view.getUint16(46, false),
    SYSTEM_TYPE: view.getUint16(48, false),
    FILE_TYPE: view.getUint16(50, false),
    SERIAL_NUMBER: readCleanString(raw, 52, 10),
    SCAN_START_TIME: view.getInt32(62, false),
    ISOTOPE_NAME: readCleanString(raw, 66, 8),
    ISOTOPE_HALFLIFE: view.getFloat32(74, false),
    RADIOPHARMACEUTICAL: readCleanString(raw, 78, 32),
    ECAT_CALIBRATION_FACTOR: view.getFloat32(144, false),
    CALIBRATION_UNITS: view.getUint16(148, false),
    CALIBRATION_UNITS_LABEL: view.getUint16(150, false),
    STUDY_TYPE: readCleanString(raw, 154, 12),
    PATIENT_ID: readCleanString(raw, 166, 16),
    PATIENT_NAME: readCleanString(raw, 182, 32),
    STUDY_DESCRIPTION: readCleanString(raw, 296, 32),
    ACQUISITION_TYPE: view.getUint16(328, false),
    PATIENT_ORIENTATION: view.getUint16(330, false),
    FACILITY_NAME: readCleanString(raw, 332, 20),
    NUM_PLANES: view.getUint16(352, false),
    NUM_FRAMES: view.getUint16(354, false),
    NUM_GATES: view.getUint16(356, false),
    NUM_BED_POS: view.getUint16(358, false),
    PLANE_SEPARATION: view.getFloat32(424, false),
    LWR_SCTR_THRES: view.getUint16(428, false),
    LWR_TRUE_THRES: view.getUint16(430, false),
    UPR_TRUE_THRES: view.getUint16(432, false),
    USER_PROCESS_CODE: readCleanString(raw, 434, 10),
    ACQUISITION_MODE: view.getUint16(444, false),
    BIN_SIZE: view.getFloat32(446, false),
    BRANCHING_FRACTION: view.getFloat32(450, false),
    DOSE_START_TIME: view.getInt32(454, false),
    DOSAGE: view.getFloat32(458, false),
    WELL_COUNTER_CORR_FACTOR: view.getFloat32(462, false),
    DATA_UNITS: readCleanString(raw, 466, 32),
    SEPTA_STATE: view.getUint16(498, false),
  };
}

function parseSubHeader7(
  raw: Uint8Array,
  view: DataView,
  offset: number,
  swVersion: number,
): EcatSubHeader {
  const sh: EcatSubHeader = {
    DATA_TYPE: view.getUint16(offset + 0, false),
    NUM_DIMENSIONS: view.getUint16(offset + 2, false),
    X_DIMENSION: view.getUint16(offset + 4, false),
    Y_DIMENSION: view.getUint16(offset + 6, false),
    Z_DIMENSION: view.getUint16(offset + 8, false),
    X_OFFSET: view.getFloat32(offset + 10, false),
    Y_OFFSET: view.getFloat32(offset + 14, false),
    Z_OFFSET: view.getFloat32(offset + 18, false),
    RECON_ZOOM: view.getFloat32(offset + 22, false),
    SCALE_FACTOR: view.getFloat32(offset + 26, false),
    IMAGE_MIN: view.getInt16(offset + 30, false),
    IMAGE_MAX: view.getUint16(offset + 32, false),
    X_PIXEL_SIZE: view.getFloat32(offset + 34, false),
    Y_PIXEL_SIZE: view.getFloat32(offset + 38, false),
    Z_PIXEL_SIZE: view.getFloat32(offset + 42, false),
    FRAME_DURATION: view.getInt32(offset + 46, false) / 1000,
    FRAME_START_TIME: view.getInt32(offset + 50, false) / 1000,
    FILTER_CODE: view.getUint16(offset + 54, false),
    X_RESOLUTION: view.getFloat32(offset + 56, false),
    Y_RESOLUTION: view.getFloat32(offset + 60, false),
    Z_RESOLUTION: view.getFloat32(offset + 64, false),
    Z_ROTATION_ANGLE: view.getFloat32(offset + 76, false),
    DECAY_CORR_FCTR: view.getFloat32(offset + 80, false),
    PROCESSING_CODE: view.getInt32(offset + 84, false),
    ANNOTATION: readCleanString(raw, offset + 122, 40),
    SCATTER_TYPE: view.getUint16(offset + 234, false),
    RECON_TYPE: view.getUint16(offset + 236, false),
    RECON_VIEWS: view.getUint16(offset + 238, false),
  };

  if (swVersion >= 73) {
    sh.PROMPT_RATE = view.getFloat32(offset + 240, false);
    sh.RANDOM_RATE = view.getFloat32(offset + 244, false);
    sh.SINGLES_RATE = view.getFloat32(offset + 248, false);
    sh.SCATTER_FRACTION = view.getFloat32(offset + 252, false);
  }
  return sh;
}

interface DirectoryEntry {
  matId: number;
  startBlock: number;
  endBlock: number;
  status: number;
}

/**
 * Parse and validate chained 512-byte ECAT directory blocks starting at byte 512,
 * sorted ascending by `matId` (matches `read_ecat.get_directory_data`).
 */
function parseDirectory(view: DataView, byteLength: number): DirectoryEntry[] {
  const entries: DirectoryEntry[] = [];
  let blockOffset = 512;
  const visited = new Set<number>();

  while (true) {
    if (blockOffset < 512 || blockOffset + 512 > byteLength) {
      throw new Error(`ECAT directory block at offset ${blockOffset} is out of file bounds.`);
    }
    if (visited.has(blockOffset)) {
      throw new Error(`ECAT directory chain contains a cycle at offset ${blockOffset}.`);
    }
    visited.add(blockOffset);

    const nextDirBlock = view.getInt32(blockOffset + 4, false);
    const numEntries = view.getInt32(blockOffset + 12, false);
    if (numEntries < 0 || numEntries > 31) {
      throw new Error(`Invalid ECAT directory entry count: ${numEntries} (expected 0..31).`);
    }
    if (numEntries === 0) break;

    for (let i = 1; i <= numEntries; i += 1) {
      const rowOff = blockOffset + i * 16;
      entries.push({
        matId: view.getInt32(rowOff + 0, false),
        startBlock: view.getInt32(rowOff + 4, false),
        endBlock: view.getInt32(rowOff + 8, false),
        status: view.getInt32(rowOff + 12, false),
      });
    }

    if (nextDirBlock === 2) break;
    if (nextDirBlock <= 0) {
      throw new Error(`Invalid next ECAT directory block pointer: ${nextDirBlock}.`);
    }
    blockOffset = (nextDirBlock - 1) * 512;
  }

  entries.sort((a, b) => a.matId - b.matId);
  return entries;
}

/**
 * Compute affine matrix matching `nibabel.ecat.EcatSubHeader.get_frame_affine()`.
 */
function computeEcatAffine(sh: EcatSubHeader): number[][] {
  const xZoom = sh.X_PIXEL_SIZE * 10;
  const yZoom = sh.Y_PIXEL_SIZE * 10;
  const zZoom = sh.Z_PIXEL_SIZE * 10;
  const tx = -((sh.X_DIMENSION - 1) / 2) * xZoom + sh.X_OFFSET;
  const ty = -((sh.Y_DIMENSION - 1) / 2) * yZoom + sh.Y_OFFSET;
  const tz = -((sh.Z_DIMENSION - 1) / 2) * zZoom + sh.Z_OFFSET;
  return [
    [xZoom, 0, 0, tx],
    [0, yZoom, 0, ty],
    [0, 0, zZoom, tz],
    [0, 0, 0, 1],
  ];
}

/**
 * Read an ECAT 7.x `.v` or `.v.gz` binary buffer into headers, frames, and affine,
 * validating directory integrity, block boundaries, frame count, and geometry consistency.
 */
export function readEcat7(
  inputBytes: Uint8Array,
  maxExpandedBytes = MAX_ECAT_EXPANDED_BYTES,
): Ecat7Data {
  const raw = boundedGunzip(inputBytes, maxExpandedBytes);
  if (raw.length < 1024) {
    throw new Error("ECAT file is too small (expected at least 1024 bytes).");
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const mainHeader = parseMainHeader(raw, view);

  if (![70, 72, 73].includes(mainHeader.SW_VERSION)) {
    throw new Error(
      `Unsupported ECAT software version ${mainHeader.SW_VERSION}; expected 70, 72, or 73.`,
    );
  }
  if (mainHeader.FILE_TYPE !== 7) {
    throw new Error(
      `Unsupported ECAT FILE_TYPE ${mainHeader.FILE_TYPE}; expected Volume 16 (FILE_TYPE = 7).`,
    );
  }

  const directory = parseDirectory(view, raw.length);
  if (directory.length === 0) {
    throw new Error("ECAT directory table contains no frames.");
  }
  if (mainHeader.NUM_FRAMES > 0 && directory.length !== mainHeader.NUM_FRAMES) {
    throw new Error(
      `ECAT directory lists ${directory.length} frame(s), but main header declares NUM_FRAMES=${mainHeader.NUM_FRAMES}.`,
    );
  }

  const subheaders: EcatSubHeader[] = [];
  const frames: Array<Int16Array | Float32Array> = [];

  for (let frameIdx = 0; frameIdx < directory.length; frameIdx += 1) {
    const entry = directory[frameIdx];
    if (entry.startBlock < 2 || entry.endBlock < entry.startBlock) {
      throw new Error(
        `ECAT frame ${frameIdx + 1} has invalid block range [${entry.startBlock}, ${entry.endBlock}].`,
      );
    }
    const subheaderOffset = 512 * (entry.startBlock - 1);
    const frameEndByte = 512 * entry.endBlock;
    if (subheaderOffset < 0 || subheaderOffset + 512 > raw.length || frameEndByte > raw.length) {
      throw new Error(
        `ECAT frame ${frameIdx + 1} block range [${entry.startBlock}, ${entry.endBlock}] exceeds file size (${raw.length} bytes).`,
      );
    }

    const sh = parseSubHeader7(raw, view, subheaderOffset, mainHeader.SW_VERSION);
    if (sh.X_DIMENSION <= 0 || sh.Y_DIMENSION <= 0 || sh.Z_DIMENSION <= 0) {
      throw new Error(
        `ECAT frame ${frameIdx + 1} has invalid dimensions (${sh.X_DIMENSION}x${sh.Y_DIMENSION}x${sh.Z_DIMENSION}).`,
      );
    }
    if (frameIdx > 0) {
      const sh0 = subheaders[0];
      if (
        sh.X_DIMENSION !== sh0.X_DIMENSION ||
        sh.Y_DIMENSION !== sh0.Y_DIMENSION ||
        sh.Z_DIMENSION !== sh0.Z_DIMENSION
      ) {
        throw new Error(
          `ECAT frame ${frameIdx + 1} dimensions (${sh.X_DIMENSION}x${sh.Y_DIMENSION}x${sh.Z_DIMENSION}) do not match frame 1 (${sh0.X_DIMENSION}x${sh0.Y_DIMENSION}x${sh0.Z_DIMENSION}).`,
        );
      }
    }
    subheaders.push(sh);

    const nVoxels = sh.X_DIMENSION * sh.Y_DIMENSION * sh.Z_DIMENSION;
    const pixelOffset = 512 * entry.startBlock;
    const bytesPerVoxel = sh.DATA_TYPE === 6 ? 2 : sh.DATA_TYPE === 5 ? 4 : 0;
    if (bytesPerVoxel === 0) {
      throw new Error(
        `Unsupported ECAT pixel DATA_TYPE ${sh.DATA_TYPE}; expected 5 (float32) or 6 (int16).`,
      );
    }
    const requiredBytes = nVoxels * bytesPerVoxel;
    const allocatedFrameBytes = frameEndByte - pixelOffset;
    if (requiredBytes > allocatedFrameBytes || pixelOffset + requiredBytes > raw.length) {
      throw new Error(
        `ECAT frame ${frameIdx + 1} pixel payload requires ${requiredBytes} bytes, but block range provides ${allocatedFrameBytes} bytes.`,
      );
    }

    if (sh.DATA_TYPE === 6) {
      const frame = new Int16Array(nVoxels);
      for (let i = 0; i < nVoxels; i += 1) {
        frame[i] = view.getInt16(pixelOffset + i * 2, false);
      }
      frames.push(frame);
    } else {
      const frame = new Float32Array(nVoxels);
      for (let i = 0; i < nVoxels; i += 1) {
        frame[i] = view.getFloat32(pixelOffset + i * 4, false);
      }
      frames.push(frame);
    }
  }

  const sh0 = subheaders[0];
  const shape: [number, number, number, number] = [
    sh0.X_DIMENSION,
    sh0.Y_DIMENSION,
    sh0.Z_DIMENSION,
    frames.length,
  ];
  const affine = computeEcatAffine(sh0);

  return { mainHeader, subheaders, frames, shape, affine };
}

/**
 * Convert parsed ECAT 7 data into NIfTI-1 float32 bytes (bit-exact port of
 * `pypet2bids/ecat2nii.py` lines 199-335 using identical float32 intermediate rounding).
 */
export function ecat7ToNiftiBytes(
  ecat: Ecat7Data,
  options: { compress?: boolean } = {},
): {
  bytes: Uint8Array;
  calMin: number;
  calMax: number;
  shape: [number, number, number, number];
  affine: number[][];
} {
  const [nx, ny, nz, nt] = ecat.shape;
  const volSize = nx * ny * nz;
  const totalVoxels = volSize * nt;

  // Step 1: Flip all 3 spatial axes (x, y, z) and multiply by per-frame SCALE_FACTOR
  const imgTemp = new Float32Array(totalVoxels);
  let maxVal = -Infinity;
  let minVal = Infinity;

  for (let t = 0; t < nt; t += 1) {
    const src = ecat.frames[t];
    const scaleFactor = ecat.subheaders[t].SCALE_FACTOR;
    const tOffset = t * volSize;
    for (let z = 0; z < nz; z += 1) {
      const fz = nz - 1 - z;
      for (let y = 0; y < ny; y += 1) {
        const fy = ny - 1 - y;
        const srcRow = nx * (y + ny * z);
        const dstRow = tOffset + nx * (fy + ny * fz);
        for (let x = 0; x < nx; x += 1) {
          const v = Math.fround(src[srcRow + x] * scaleFactor);
          imgTemp[dstRow + (nx - 1 - x)] = v;
          if (v > maxVal) maxVal = v;
          if (v < minVal) minVal = v;
        }
      }
    }
  }

  // Step 2: Rescale to 16-bit integer dynamic range with exact numpy float32 intermediate rounding
  let sca = Math.fround(1.0);
  const rg = Math.fround(maxVal - minVal);
  if (rg !== 32767 && maxVal !== 0) {
    const maxF32 = Math.fround(maxVal);
    sca = Math.fround(maxF32 / 32767);
    let rescaledMin = Infinity;
    for (let i = 0; i < totalVoxels; i += 1) {
      const v = Math.fround(Math.fround(imgTemp[i] / maxF32) * 32767);
      imgTemp[i] = v;
      if (v < rescaledMin) rescaledMin = v;
    }
    if (rescaledMin < -32768) {
      const minF32 = Math.fround(rescaledMin);
      sca = Math.fround(Math.fround(sca * minF32) / -32768);
      for (let i = 0; i < totalVoxels; i += 1) {
        imgTemp[i] = Math.fround(Math.fround(imgTemp[i] / minF32) * -32768);
      }
    }
  }

  // Step 3: Round to nearest even and multiply in numpy float32 left-to-right order:
  // (np.round(final_image) * ECAT_CALIBRATION_FACTOR) * sca
  let calMin = Infinity;
  let calMax = -Infinity;
  const applyCal = ecat.mainHeader.CALIBRATION_UNITS === 1;
  const ecatCal = Math.fround(ecat.mainHeader.ECAT_CALIBRATION_FACTOR);
  for (let i = 0; i < totalVoxels; i += 1) {
    const rounded = roundHalfToEven(imgTemp[i]);
    const finalVal = applyCal
      ? Math.fround(Math.fround(rounded * ecatCal) * sca)
      : Math.fround(rounded * sca);
    imgTemp[i] = finalVal;
    if (finalVal < calMin) calMin = finalVal;
    if (finalVal > calMax) calMax = finalVal;
  }

  const nii = encodeNifti1Float32(imgTemp, ecat.shape, ecat.affine, {
    calMin,
    calMax,
    descrip: "OpenNeuroPET ecat2nii.py conversion",
  });

  const bytes = options.compress === false ? nii : gzipSync(nii, { level: 6 });
  return { bytes, calMin, calMax, shape: ecat.shape, affine: ecat.affine };
}

function roundHalfToEven(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/**
 * Encode a 3D/4D Float32Array (Fortran/column-major order) into a standard
 * little-endian NIfTI-1 (`.nii`) buffer with matching qform + sform codes = 1.
 */
export function encodeNifti1Float32(
  data: Float32Array,
  shape: [number, number, number] | [number, number, number, number],
  affine: number[][],
  opts: { calMin?: number; calMax?: number; descrip?: string } = {},
): Uint8Array {
  const headerSize = 352;
  const payloadBytes = data.length * 4;
  const out = new Uint8Array(headerSize + payloadBytes);
  const view = new DataView(out.buffer);

  const is4D = shape.length === 4;
  const nx = shape[0];
  const ny = shape[1];
  const nz = shape[2];
  const nt = is4D ? shape[3] : 1;

  view.setInt32(0, 348, true);
  view.setInt16(40, is4D ? 4 : 3, true);
  view.setInt16(42, nx, true);
  view.setInt16(44, ny, true);
  view.setInt16(46, nz, true);
  view.setInt16(48, nt, true);
  view.setInt16(50, 1, true);
  view.setInt16(52, 1, true);
  view.setInt16(54, 1, true);

  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);

  const sx = Math.hypot(affine[0][0], affine[1][0], affine[2][0]);
  const sy = Math.hypot(affine[0][1], affine[1][1], affine[2][1]);
  const sz = Math.hypot(affine[0][2], affine[1][2], affine[2][2]);

  const r00 = sx > 0 ? affine[0][0] / sx : 1;
  const r10 = sx > 0 ? affine[1][0] / sx : 0;
  const r20 = sx > 0 ? affine[2][0] / sx : 0;
  const r01 = sy > 0 ? affine[0][1] / sy : 0;
  const r11 = sy > 0 ? affine[1][1] / sy : 1;
  const r21 = sy > 0 ? affine[2][1] / sy : 0;
  let r02 = sz > 0 ? affine[0][2] / sz : 0;
  let r12 = sz > 0 ? affine[1][2] / sz : 0;
  let r22 = sz > 0 ? affine[2][2] / sz : 1;

  const det =
    r00 * (r11 * r22 - r12 * r21) -
    r01 * (r10 * r22 - r12 * r20) +
    r02 * (r10 * r21 - r11 * r20);
  const qfac = det < 0 ? -1 : 1;
  if (qfac < 0) {
    r02 = -r02;
    r12 = -r12;
    r22 = -r22;
  }

  const [qb, qc, qd] = rotMatToQuaternion(r00, r01, r02, r10, r11, r12, r20, r21, r22);

  view.setFloat32(76, qfac, true);
  view.setFloat32(80, sx, true);
  view.setFloat32(84, sy, true);
  view.setFloat32(88, sz, true);
  view.setFloat32(92, 1.0, true);

  view.setFloat32(108, 352.0, true);
  view.setFloat32(112, 1.0, true);
  view.setFloat32(116, 0.0, true);
  out[123] = 10;

  view.setFloat32(124, opts.calMax ?? 0, true);
  view.setFloat32(128, opts.calMin ?? 0, true);

  const descrip = (opts.descrip ?? "").slice(0, 79);
  for (let i = 0; i < descrip.length; i += 1) {
    out[148 + i] = descrip.charCodeAt(i);
  }

  view.setInt16(252, 1, true);
  view.setInt16(254, 1, true);

  view.setFloat32(256, qb, true);
  view.setFloat32(260, qc, true);
  view.setFloat32(264, qd, true);
  view.setFloat32(268, affine[0][3], true);
  view.setFloat32(272, affine[1][3], true);
  view.setFloat32(276, affine[2][3], true);

  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      view.setFloat32(280 + (r * 4 + c) * 4, affine[r][c], true);
    }
  }

  out[344] = 0x6e;
  out[345] = 0x2b;
  out[346] = 0x31;
  out[347] = 0x00;

  for (let i = 0; i < data.length; i += 1) {
    view.setFloat32(headerSize + i * 4, data[i], true);
  }

  return out;
}

function rotMatToQuaternion(
  r00: number,
  r01: number,
  r02: number,
  r10: number,
  r11: number,
  r12: number,
  r20: number,
  r21: number,
  r22: number,
): [number, number, number] {
  const trace = r00 + r11 + r22 + 1.0;
  let a: number;
  let b: number;
  let c: number;
  let d: number;
  if (trace > 0.5) {
    a = 0.5 * Math.sqrt(trace);
    const s = 0.25 / a;
    b = (r21 - r12) * s;
    c = (r02 - r20) * s;
    d = (r10 - r01) * s;
  } else if (r00 >= r11 && r00 >= r22) {
    b = 0.5 * Math.sqrt(Math.max(0, 1 + r00 - r11 - r22));
    const s = 0.25 / b;
    a = (r21 - r12) * s;
    c = (r01 + r10) * s;
    d = (r02 + r20) * s;
  } else if (r11 >= r22) {
    c = 0.5 * Math.sqrt(Math.max(0, 1 + r11 - r00 - r22));
    const s = 0.25 / c;
    a = (r02 - r20) * s;
    b = (r01 + r10) * s;
    d = (r12 + r21) * s;
  } else {
    d = 0.5 * Math.sqrt(Math.max(0, 1 + r22 - r00 - r11));
    const s = 0.25 / d;
    a = (r10 - r01) * s;
    b = (r02 + r20) * s;
    c = (r12 + r21) * s;
  }
  if (a < 0) {
    b = -b;
    c = -c;
    d = -d;
  }
  return [b, c, d];
}

function unixSecondsToHms(unixSeconds: number, useUtc: boolean): string {
  const d = new Date(unixSeconds * 1000);
  const hh = String(useUtc ? d.getUTCHours() : d.getHours()).padStart(2, "0");
  const mm = String(useUtc ? d.getUTCMinutes() : d.getMinutes()).padStart(2, "0");
  const ss = String(useUtc ? d.getUTCSeconds() : d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function signedClockDiff(targetHms: string, originHms: string): number | null {
  const t = parseClockTimeSeconds(targetHms);
  const o = parseClockTimeSeconds(originHms);
  if (t === null || o === null) return null;
  let diff = t - o;
  if (diff > 43200) diff -= 86400;
  if (diff < -43200) diff += 86400;
  return diff;
}

export interface EcatSidecarOptions {
  niftiFilename: string;
  overrides?: Record<string, unknown>;
  /**
   * Format Unix timestamps in UTC (default `true`) for deterministic,
   * timezone-independent BIDS timing.
   */
  utcTimestamps?: boolean;
  /** Remove scanner serial, filename, and identifying metadata. */
  omitIdentifiers?: boolean;
}

/**
 * Populate and prune a PET-BIDS JSON sidecar from parsed ECAT 7 headers,
 * matching `pypet2bids/ecat.py` with deterministic UTC timestamps and
 * full-timestamp midnight-safe relative offsets.
 */
export function buildEcat7Sidecar(
  ecat: Ecat7Data,
  options: EcatSidecarOptions,
): {
  sidecar: Record<string, unknown>;
  validation: SidecarValidationReport;
  warnings: string[];
} {
  const { mainHeader, subheaders, frames } = ecat;
  const sh0 = subheaders[0];
  const warnings: string[] = [];
  const overrides: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(options.overrides ?? {})) {
    if (v !== undefined && v !== null && v !== "") overrides[k] = v;
  }

  const sidecar: Record<string, unknown> = {};
  for (const key of SIDECAR_TEMPLATE_SHORT_KEYS) {
    sidecar[key] =
      key === "FrameTimesStart" ||
      key === "FrameDuration" ||
      key === "ReconMethodParameterLabels" ||
      key === "ReconMethodParameterUnits" ||
      key === "ReconMethodParameterValues" ||
      key === "ReconFilterType" ||
      key === "ReconFilterSize"
        ? []
        : "";
  }

  sidecar.Manufacturer = "Siemens";
  sidecar.ManufacturersModelName = mainHeader.SERIAL_NUMBER || "";
  sidecar.TracerRadionuclide = mainHeader.ISOTOPE_NAME || "";
  if (mainHeader.RADIOPHARMACEUTICAL) {
    sidecar.PharmaceuticalName = mainHeader.RADIOPHARMACEUTICAL;
  }

  const decayFactors: number[] = [];
  const frameStarts: number[] = [];
  const frameDurations: number[] = [];
  const scaleFactors: number[] = [];

  for (const sh of subheaders) {
    decayFactors.push(sh.DECAY_CORR_FCTR);
    frameStarts.push(sh.FRAME_START_TIME);
    frameDurations.push(sh.FRAME_DURATION);
    scaleFactors.push(sh.SCALE_FACTOR);
  }

  sidecar.DecayCorrectionFactor = decayFactors;
  sidecar.FrameTimesStart = frameStarts;
  sidecar.FrameDuration = frameDurations;
  sidecar.ScaleFactor = scaleFactors;

  // Preserve full per-frame alignment (including legitimate zeros) when any frame has a non-zero value
  const optionalFrameSeries: Array<[string, (sh: EcatSubHeader) => number | undefined]> = [
    ["ScatterFraction", (sh) => sh.SCATTER_FRACTION],
    ["PromptRate", (sh) => sh.PROMPT_RATE],
    ["RandomRate", (sh) => sh.RANDOM_RATE],
    ["SinglesRate", (sh) => sh.SINGLES_RATE],
  ];
  for (const [key, getter] of optionalFrameSeries) {
    const vals = subheaders.map(getter);
    if (
      vals.every((v): v is number => typeof v === "number" && Number.isFinite(v)) &&
      vals.some((v) => v !== 0)
    ) {
      sidecar[key] = vals;
    }
  }

  if (sh0.ANNOTATION) {
    Object.assign(sidecar, getReconMethod(sh0.ANNOTATION));
  }

  const useUtc = options.utcTimestamps ?? true;
  const scanUnix = mainHeader.SCAN_START_TIME || 0;
  const doseUnix = mainHeader.DOSE_START_TIME || 0;
  const defaultTimeZeroHms = scanUnix ? unixSecondsToHms(scanUnix, useUtc) : "";

  if (scanUnix) {
    sidecar.AcquisitionTime = defaultTimeZeroHms;
    sidecar.ScanStart = 0;
  }

  // Compute dose/injection offset directly from full Unix timestamps (midnight-safe!)
  if (doseUnix !== 0 && scanUnix !== 0) {
    const doseOffset = doseUnix - scanUnix;
    sidecar.PharmaceuticalDoseTime = doseOffset;
    sidecar.InjectionStart = doseOffset;
  } else {
    sidecar.PharmaceuticalDoseTime = 0;
    sidecar.InjectionStart = 0;
  }

  let rawMax = -Infinity;
  for (const f of frames) {
    for (let i = 0; i < f.length; i += 1) {
      if (f[i] > rawMax) rawMax = f[i];
    }
  }
  const sca = rawMax / 32767;
  sidecar.DoseCalibrationFactor = sca * mainHeader.ECAT_CALIBRATION_FACTOR;

  sidecar.Filename = options.niftiFilename;
  sidecar.ImageSize = [
    sh0.X_DIMENSION,
    sh0.Y_DIMENSION,
    sh0.Z_DIMENSION,
    mainHeader.NUM_FRAMES,
  ];
  sidecar.PixelDimensions = [
    sh0.X_PIXEL_SIZE * 10,
    sh0.Y_PIXEL_SIZE * 10,
    sh0.Z_PIXEL_SIZE * 10,
  ];
  sidecar.ConversionSoftware = "pypet2bids";
  sidecar.ConversionSoftwareVersion = PYPET2BIDS_REFERENCE_VERSION;

  // Apply user overrides
  const userProvidedTimeZero = typeof overrides.TimeZero === "string" && overrides.TimeZero !== "";
  Object.assign(sidecar, overrides);

  if (!sidecar.TimeZero && defaultTimeZeroHms) {
    sidecar.TimeZero = defaultTimeZeroHms;
  }

  // If user shifted TimeZero away from AcquisitionTime, adjust ScanStart, InjectionStart,
  // PharmaceuticalDoseTime, and FrameTimesStart unless explicitly overridden.
  if (userProvidedTimeZero && defaultTimeZeroHms && typeof sidecar.TimeZero === "string") {
    const shift = signedClockDiff(defaultTimeZeroHms, sidecar.TimeZero);
    if (shift !== null && shift !== 0) {
      if (!("ScanStart" in overrides)) {
        sidecar.ScanStart = shift;
      }
      if (!("InjectionStart" in overrides) && typeof sidecar.InjectionStart === "number") {
        sidecar.InjectionStart = sidecar.InjectionStart + shift;
      }
      if (
        !("PharmaceuticalDoseTime" in overrides) &&
        typeof sidecar.PharmaceuticalDoseTime === "number"
      ) {
        sidecar.PharmaceuticalDoseTime = sidecar.PharmaceuticalDoseTime + shift;
      }
      if (!("FrameTimesStart" in overrides)) {
        sidecar.FrameTimesStart = frameStarts.map((t) => t + shift);
      }
    }
  }

  // Convert any clock-string overrides for ScanStart/InjectionStart/PharmaceuticalDoseTime
  // into signed seconds relative to TimeZero (handling fractional seconds & midnight rollover).
  if (typeof sidecar.TimeZero === "string" && sidecar.TimeZero) {
    for (const field of ["ScanStart", "PharmaceuticalDoseTime", "InjectionStart"] as const) {
      const val = sidecar[field];
      if (typeof val === "number") continue;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
          sidecar[field] = Number(trimmed);
        } else {
          const diff = signedClockDiff(trimmed, sidecar.TimeZero);
          if (diff !== null) sidecar[field] = diff;
        }
      }
    }
  }

  const recordingDelay = sh0.FRAME_START_TIME || 0;
  if (recordingDelay > 0 && typeof sidecar.ScanStart === "number") {
    sidecar.RecordingStart = sidecar.ScanStart + recordingDelay;
  }

  const radioResult = checkMetaRadioInputs(sidecar);
  Object.assign(sidecar, radioResult.updates);
  warnings.push(...radioResult.warnings);
  delete sidecar.MolecularWeight;
  delete sidecar.MolecularWeightUnits;

  if (typeof sidecar.ModeOfAdministration === "string" && sidecar.ModeOfAdministration) {
    sidecar.ModeOfAdministration = sidecar.ModeOfAdministration.toLowerCase();
  }

  if (options.omitIdentifiers) {
    scrubPetExportMetadata(sidecar, "ecat7");
  }

  const validation = checkPetBidsSidecar(sidecar, frames.length);
  return { sidecar, validation, warnings };
}
