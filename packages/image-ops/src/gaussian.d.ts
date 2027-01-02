export function gaussianKernel1d(sigmaVoxels: number, options?: { truncate?: number; minSigma?: number }): Float32Array;
export function gaussianSmooth3d(
  data: ArrayLike<number>,
  dims: readonly number[],
  spacingMm?: readonly number[],
  sigmaMm?: number | readonly number[],
  options?: { truncate?: number },
): Float32Array;
export function gaussianSmooth3dReflect(
  data: ArrayLike<number>,
  dims: readonly number[],
  sigmasVoxels: readonly number[],
  options?: { truncate?: number },
): Float32Array;
