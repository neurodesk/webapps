// Shared NIfTI-1/NIfTI-2 Float64 reader and compressed NIfTI-1/NIfTI-2 writer for Shimming Toolbox.
import {
  affineDeterminant3,
  parseNiftiVolumeHeader,
  writeNiftiVolume,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";

const MAX_VOXELS = 32 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;

const SCALAR_TYPES = Object.freeze({
  2: { method: "getUint8", bytes: 1, bigint: false },
  4: { method: "getInt16", bytes: 2, bigint: false },
  8: { method: "getInt32", bytes: 4, bigint: false },
  16: { method: "getFloat32", bytes: 4, bigint: false },
  64: { method: "getFloat64", bytes: 8, bigint: false },
  256: { method: "getInt8", bytes: 1, bigint: false },
  512: { method: "getUint16", bytes: 2, bigint: false },
  768: { method: "getUint32", bytes: 4, bigint: false },
  1024: { method: "getBigInt64", bytes: 8, bigint: true },
  1280: { method: "getBigUint64", bytes: 8, bigint: true },
});

/**
 * Decode a NIfTI-1 or NIfTI-2 ArrayBuffer (raw or gzipped) into Float64Array frames
 * preserving NaN/non-finite validity markers, spatial grid, affine, transforms, and NIfTI version.
 */
export async function readNiftiVolume(buffer, name = "") {
  const prefix = name ? `${name}: ` : "";
  const decoded = await decodeNiftiBuffer(buffer, { maxOutputBytes: MAX_DECOMPRESSED_BYTES });
  const raw = decoded instanceof Uint8Array ? decoded : new Uint8Array(decoded);
  const hdr = parseNiftiVolumeHeader(raw);

  const unit = hdr.xyztUnits & 7;
  if (unit > 3 || hdr.affineSource === "fallback") {
    throw new Error(
      `${prefix}Physical shimming coordinates require a coded NIfTI affine (sform or qform) and valid spatial units.`
    );
  }
  if (hdr.affine.flat().some((x) => !Number.isFinite(x)) || Math.abs(affineDeterminant3(hdr.affine)) < 1e-12) {
    throw new Error(`${prefix}Invalid or singular spatial affine transform.`);
  }

  const minOffset = hdr.version === 2 ? 540 : 348;
  const dataOffset = Math.trunc(hdr.voxOffset);
  if (!Number.isFinite(hdr.voxOffset) || hdr.voxOffset !== dataOffset || dataOffset < minOffset || dataOffset >= raw.byteLength) {
    throw new Error(`${prefix}Invalid NIfTI vox_offset (${hdr.voxOffset}).`);
  }

  const ndim = hdr.dims[0];
  if (!Number.isInteger(ndim) || ndim < 2 || ndim > 4) {
    throw new Error(`${prefix}Unsupported NIfTI dimensionality dim[0]=${ndim}; expected 2D, 3D, or 4D.`);
  }
  const nx = hdr.dims[1];
  const ny = hdr.dims[2];
  const nz = ndim >= 3 ? hdr.dims[3] : 1;
  const frames = ndim >= 4 ? hdr.dims[4] : 1;
  if (nx < 1 || ny < 1 || nz < 1 || frames < 1) {
    throw new Error(`${prefix}Invalid NIfTI dimensions [${nx}, ${ny}, ${nz}, ${frames}].`);
  }

  const volSize = nx * ny * nz;
  const totalVoxels = volSize * frames;
  if (!Number.isSafeInteger(totalVoxels) || totalVoxels > MAX_VOXELS) {
    throw new Error(`${prefix}Volume (${nx}x${ny}x${nz}x${frames}) exceeds the 32M-voxel browser limit.`);
  }

  const type = SCALAR_TYPES[hdr.datatype];
  if (!type) {
    throw new Error(`${prefix}Unsupported NIfTI scalar datatype code ${hdr.datatype}.`);
  }
  if (dataOffset + totalVoxels * type.bytes > raw.byteLength) {
    throw new Error(`${prefix}Truncated NIfTI voxel payload.`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const useScale = Number.isFinite(hdr.sclSlope) && hdr.sclSlope !== 0;
  const slope = useScale ? hdr.sclSlope : 1;
  const inter = useScale && Number.isFinite(hdr.sclInter) ? hdr.sclInter : 0;

  const data = new Float64Array(totalVoxels);
  let nonFiniteCount = 0;
  for (let i = 0; i < totalVoxels; i += 1) {
    const sample = view[type.method](dataOffset + i * type.bytes, hdr.littleEndian);
    const val = (type.bigint ? Number(sample) : sample) * slope + inter;
    if (Number.isFinite(val)) {
      data[i] = val;
    } else {
      data[i] = Number.NaN;
      nonFiniteCount += 1;
    }
  }

  const frameList = [];
  for (let t = 0; t < frames; t += 1) {
    frameList.push(data.subarray(t * volSize, (t + 1) * volSize));
  }

  return {
    name,
    dims: [nx, ny, nz],
    frameCount: frames,
    frames: frameList,
    affine: hdr.affine,
    transforms: hdr.transforms,
    version: hdr.version,
    xyztUnits: hdr.xyztUnits,
    affineSource: hdr.affineSource,
    nonFiniteCount,
  };
}

export function toFloat32Finite(arr) {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i += 1) {
    const v = arr[i];
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

/**
 * Serialize a 3D Float32Array or Uint8Array with full NIfTI-1/NIfTI-2 header transforms
 * as a gzipped .nii.gz byte array.
 */
export async function encodeNiftiGzBytes({
  data,
  dims,
  affine,
  transforms = null,
  version = null,
  description = "Shimming Toolbox",
  fileName,
}) {
  const uncompressed = writeNiftiVolume({ data, dims, affine, transforms, version }, description);
  const gzFile = await gzipFile(uncompressed, fileName);
  return new Uint8Array(await gzFile.arrayBuffer());
}
