export function zScoreNormalize(data: ArrayLike<number>, options?: { nonzeroOnly?: boolean }): Float32Array;
export function p99Normalize(data: ArrayLike<number>): { data: Float32Array; min: number; p99: number };
export function computeOtsuThreshold(
  data: ArrayLike<number>,
  bins?: number,
): { thresholdValue: number; thresholdPercent: number; minVal: number; maxVal: number; error?: string };
export function createThresholdMask<T extends ArrayBufferView & ArrayLike<number> = Float32Array>(
  data: ArrayLike<number>,
  thresholdPercent: number,
  maxValue?: number | null,
  OutputCtor?: new (length: number) => T,
): T;
