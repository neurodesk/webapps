import type { Affine4x4 } from './affine.js';
export {
  assertAlignedCompanion,
  assertAlignedInPlaneCompanion,
  parseStrictDecimal,
  validateIntegerLabels,
} from './companion.js';
export type { AlignedCompanionOptions, AlignedVolumeLike } from './companion.js';

export interface ReadNifti4dOptions {
  asFloat64?: boolean;
  allowUnitless?: boolean;
  warnUnitless?: boolean;
  requireCodedUnits?: boolean;
  requireCodedTransform?: boolean;
  strictMagic?: boolean;
  strictBitpix?: boolean;
  strictVoxOffset?: boolean;
  allowUncodedTr?: boolean;
}

export interface Nifti4dResult<T extends Float32Array | Float64Array = Float32Array> {
  dims: [number, number, number];
  frames: number;
  pixDims: [number, number, number];
  xyztUnits: number;
  assumedMillimetres: boolean;
  headerTrSec: number | null;
  voxelVolumeMm3: number;
  affine: Affine4x4;
  data: T;
  headerTemplate: Buffer;
}

export function inflateIfGzip(bytes: ArrayBuffer | ArrayBufferView): Uint8Array;
export function gunzipBytesSync(bytes: ArrayBuffer | ArrayBufferView, options?: Record<string, unknown>): Uint8Array;
export function gzipBytesSync(bytes: ArrayBuffer | ArrayBufferView, options?: Record<string, unknown>): Buffer;
export function readNifti4d(rawBytes: ArrayBuffer | ArrayBufferView, options?: ReadNifti4dOptions & { asFloat64: true }): Nifti4dResult<Float64Array>;
export function readNifti4d(rawBytes: ArrayBuffer | ArrayBufferView, options?: ReadNifti4dOptions): Nifti4dResult<Float32Array>;
export function assertSafeReportPath(
  reportPath: string | null | undefined,
  inputPaths: readonly (string | null | undefined)[],
  plannedOutputPaths: readonly (string | null | undefined)[],
): Promise<void>;
export function writeNifti3dFloat32Gz(values: ArrayLike<number>, dims: readonly number[], headerTemplate: Buffer, description?: string): Buffer;
export function writeNifti3dUint8Gz(values: ArrayLike<number>, dims: readonly number[], headerTemplate: Buffer, description?: string): Buffer;
export function writeNifti3dLabelGz(values: ArrayLike<number>, dims: readonly number[], headerTemplate: Buffer, description?: string): Buffer;
