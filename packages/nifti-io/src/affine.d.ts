export const SPATIAL_UNIT_MM: Readonly<Record<number, number>>;
export function spatialUnitScaleMm(xyztUnits?: number): number;
export const NIFTI1_QUATERNION_THRESHOLD: number;
export const NIFTI2_QUATERNION_THRESHOLD: number;

export type AffineMatrix = readonly (readonly number[] | Float64Array)[] | readonly number[] | Float32Array | Float64Array;
export type Affine4x4 = number[][];

export function affineDeterminant3(affine: AffineMatrix): number;
export function spacingFromAffine(affine: AffineMatrix): [number, number, number];
export function computeVoxelVolumeMm3(affine: AffineMatrix, xyztUnits?: number): number;
export function invertAffine4x4(m: readonly (readonly number[] | Float64Array)[], options?: { throwOnSingular?: boolean; eps?: number }): Affine4x4 | null;
export function invertFlatAffine4x4(m: ArrayLike<number>, options?: { throwOnSingular?: boolean; eps?: number }): number[] | null;
export function multiplyAffine4x4(a: readonly (readonly number[] | Float64Array)[], b: readonly (readonly number[] | Float64Array)[]): Affine4x4;
export function multiplyFlatAffine4x4(a: ArrayLike<number>, b: ArrayLike<number>): number[];
export function applyAffinePoint(affine: readonly (readonly number[] | Float64Array)[], x: number, y: number, z: number): [number, number, number];
export function isOrthonormalAffine(affine: AffineMatrix, tol?: number): boolean;
export function maxAffineShearCosine(affine: AffineMatrix): number;

export interface QformInputs {
  pixdim0: number;
  pixDims: readonly number[];
  quaternB: number;
  quaternC: number;
  quaternD: number;
  qoffsetX: number;
  qoffsetY: number;
  qoffsetZ: number;
  version?: 1 | 2;
}

export interface QuaternionDecomposition {
  qfac: 1 | -1;
  pixdim: [number, number, number];
  zooms: [number, number, number];
  quatern: [number, number, number];
  qoffset: [number, number, number];
}

export function computeQformAffine(inputs: QformInputs): Affine4x4;
export function quaternionToAffine(quatern: readonly number[], qoffset: readonly number[], pixdim: readonly number[], version?: 1 | 2): Affine4x4;
export function affineToQuaternion(affine: AffineMatrix, options?: { reorthogonalize?: boolean }): QuaternionDecomposition;
export function computeFallbackAffine(dims: readonly number[], pixDims: readonly number[]): Affine4x4;
export function maxCornerDiscrepancyMm(affineA: readonly (readonly number[] | Float64Array)[], affineB: readonly (readonly number[] | Float64Array)[], dims: readonly number[]): number;
export function orientationCode(affine: AffineMatrix): string;

export interface CanonicalOrientation {
  invPerm: [number, number, number];
  flip: [boolean, boolean, boolean];
  identity: boolean;
}

export function canonicalOrientation(affine: AffineMatrix): CanonicalOrientation;
export function asClosestCanonical<T extends ArrayBufferView & { length: number }>(volume: { data: T; dims: readonly number[]; affine: readonly (readonly number[] | Float64Array)[] }): {
  volume: { data: T; dims: [number, number, number]; affine: Affine4x4 };
  orientation: CanonicalOrientation;
};
export function undoCanonical<T extends ArrayBufferView & { length: number }>(
  canonicalData: T,
  canonicalDims: readonly number[],
  origDims: readonly number[],
  orientation: CanonicalOrientation,
): T;

export function getOrientationTransform(affine: AffineMatrix): { perm: [number, number, number]; flip: [boolean, boolean, boolean] };
export function orientToRAS<T extends ArrayLike<number> & { constructor: new (len: number) => T }>(
  data: T,
  dims: readonly number[],
  perm: readonly number[],
  flip: readonly boolean[],
  OutputCtor?: new (len: number) => T,
): { data: T; dims: [number, number, number] };
export function inverseOrient<T extends ArrayLike<number> & { constructor: new (len: number) => T }>(
  data: T,
  dims: readonly number[],
  perm: readonly number[],
  flip: readonly boolean[],
  originalDims: readonly number[],
  OutputCtor?: new (len: number) => T,
): T;

export interface AxisReorientationMatch {
  identity: boolean;
  perm: [number, number, number];
  sign: [number, number, number];
  description: string;
}

export function matchAxisReorientation(
  srcDims: readonly number[],
  srcAffine: readonly (readonly number[] | Float64Array)[],
  dstDims: readonly number[],
  dstAffine: readonly (readonly number[] | Float64Array)[],
): AxisReorientationMatch | null;
