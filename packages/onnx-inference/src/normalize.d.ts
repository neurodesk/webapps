export function zScoreNormalize(
  data: ArrayLike<number>,
  options?: { nonzeroOnly?: boolean; minStd?: number; float32?: boolean },
): Float32Array;

export function normalizeInMask(
  image: ArrayLike<number>,
  inside: ArrayLike<number>,
  options?: { float32?: boolean; minStd?: number },
): Float32Array;

export function normalizeCT(
  data: ArrayLike<number>,
  intensityProperties: {
    percentile_00_5: number;
    percentile_99_5: number;
    mean: number;
    std: number;
  },
): Float32Array;

export function p99Normalize(data: ArrayLike<number>): { data: Float32Array; min: number; p99: number };
