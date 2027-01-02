import type { Affine4x4, QformInputs } from './affine.js';

export {
  affineDeterminant3,
  computeFallbackAffine,
  computeQformAffine,
  NIFTI1_QUATERNION_THRESHOLD,
  NIFTI2_QUATERNION_THRESHOLD,
} from './affine.js';

export type NiftiVolumeBytes = ArrayBuffer | ArrayBufferView;

export interface NiftiTransforms {
  qformCode: number;
  sformCode: number;
  pixdim0: number;
  pixDims: [number, number, number];
  quaternB: number;
  quaternC: number;
  quaternD: number;
  qoffsetX: number;
  qoffsetY: number;
  qoffsetZ: number;
  srowX: number[];
  srowY: number[];
  srowZ: number[];
  xyztUnits: number;
}

export interface NiftiVolumeHeader {
  version: 1 | 2;
  littleEndian: boolean;
  dims: number[];
  pixDims: number[];
  datatype: number;
  bitpix: number;
  voxOffset: number;
  sclSlope: number;
  sclInter: number;
  xyztUnits: number;
  qformCode: number;
  sformCode: number;
  affine: Affine4x4;
  affineSource: 'sform' | 'qform' | 'fallback';
  transforms: NiftiTransforms;
}

export interface ReadNiftiVolumeOptions {
  decompress?: ((bytes: Uint8Array, options?: { maxOutputLength?: number }) => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer>) | null;
  maxVoxels?: number;
  maxDecompressedBytes?: number;
  allowSingleSlice?: boolean;
  allowNaN?: boolean;
}

export interface NiftiVolumeResult {
  data: Float32Array;
  dims: [number, number, number];
  affine: Affine4x4;
  version: 1 | 2;
  affineSource: 'sform' | 'qform' | 'fallback';
  xyztUnits: number;
  transforms: NiftiTransforms;
  nanCount?: number;
}

export function parseNiftiVolumeHeader(bufferLike: NiftiVolumeBytes): NiftiVolumeHeader;
export function readNiftiVolume(bufferLike: NiftiVolumeBytes, options?: ReadNiftiVolumeOptions): NiftiVolumeResult;
export function readNiftiVolumeAsync(bufferLike: NiftiVolumeBytes, options?: ReadNiftiVolumeOptions): Promise<NiftiVolumeResult>;
export function writeNiftiVolume(
  volume: {
    data: Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array | Float32Array | Float64Array;
    dims: readonly number[];
    affine: readonly (readonly number[] | Float64Array)[];
    transforms?: NiftiTransforms | null;
    version?: 1 | 2 | null;
  },
  description?: string,
): ArrayBuffer;
export type { QformInputs };
