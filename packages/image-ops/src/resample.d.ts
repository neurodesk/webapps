export function computeResampledDims(
  dims: readonly number[],
  srcSpacing: readonly number[],
  targetSpacing: readonly number[],
): [number, number, number];
export function resampleVolume(
  data: ArrayLike<number>,
  dims: readonly number[],
  srcSpacing: readonly number[],
  targetSpacing: readonly number[],
): { data: Float32Array; dims: [number, number, number]; spacing: number[] };
export function resampleLabelsNearest<T extends ArrayBufferView & ArrayLike<number> = Uint8Array>(
  data: ArrayLike<number>,
  dims: readonly number[],
  targetDims: readonly number[],
  OutputCtor?: new (length: number) => T,
): T;
export function resampleAffineVolume<T extends ArrayBufferView & ArrayLike<number> = Float64Array>(
  srcData: ArrayLike<number>,
  srcDims: readonly number[],
  srcAffine: readonly (readonly number[] | Float64Array)[],
  dstDims: readonly number[],
  dstAffine: readonly (readonly number[] | Float64Array)[],
  options?: { order?: 0 | 1; mode?: 'grid-constant' | 'nearest'; cval?: number; OutputCtor?: new (length: number) => T },
): T;
export function resampleZoomAxis(
  data: ArrayLike<number>,
  shape: readonly number[],
  axis: 0 | 1 | 2,
  newSize: number,
  order?: 0 | 1,
): { data: Float32Array | ArrayLike<number>; shape: [number, number, number] };
export function resampleZoom(
  data: ArrayLike<number>,
  shape: readonly number[],
  newShape: readonly number[],
  order?: 0 | 1,
): Float32Array | ArrayLike<number>;
export function splineCoefficients(line: ArrayLike<number>): Float64Array;
export function resampleAxis(
  data: ArrayLike<number>,
  shape: readonly number[],
  axis: 0 | 1 | 2,
  size: number,
  modeOrKernel: 'cubic' | 'linear' | 'nearest' | ((line: Float64Array, out: Float64Array) => void),
): { data: Float32Array; shape: [number, number, number] };
export function anisotropicAxis(spacing: readonly number[], anisotropyThreshold?: number): number | null;
export function resampleAnisotropic(
  data: ArrayLike<number>,
  shape: readonly number[],
  newShape: readonly number[],
  spacing: readonly number[],
  newSpacing: readonly number[],
  order?: 0 | 1 | 3,
): Float32Array;
