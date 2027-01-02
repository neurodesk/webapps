export const EDT_INF: number;
export type SpacingInput = readonly number[] | { dx: number; dy: number; dz: number };

export function edt1dSquared(
  f: Float64Array,
  n: number,
  stepSq: number,
  out: Float64Array,
  vBuf?: Int32Array | null,
  zBuf?: Float64Array | null,
  inf?: number,
): void;
export function computeSquaredEdt3D(
  mask: ArrayLike<number>,
  dims: readonly number[],
  spacing?: SpacingInput,
  options?: { seedIsZero?: boolean; float32?: boolean; inf?: number },
): Float64Array | Float32Array;
export function euclideanDistanceTransform3D(
  mask: ArrayLike<number>,
  dims: readonly number[],
  spacing?: SpacingInput,
  options?: { float32?: boolean; seedIsZero?: boolean },
): Float64Array | Float32Array;
export function edt3dSquaredMm(
  fg: ArrayLike<number>,
  dims: readonly number[],
  spacingMm: SpacingInput,
): { distSq: Float64Array | null; hasBackground: boolean };
export function interiorDistanceTransformMm(
  mask: ArrayLike<number>,
  dims: readonly number[],
  spacingMm?: SpacingInput,
): Float32Array;
