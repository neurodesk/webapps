export function dice(a: ArrayLike<number>, b: ArrayLike<number>, label?: number | null): number;
export function jaccard(a: ArrayLike<number>, b: ArrayLike<number>, label?: number | null): number;
export function psnr(a: ArrayLike<number>, b: ArrayLike<number>, dataRange?: number | null): number;
export function hausdorffDistance95(
  maskA: ArrayLike<number>,
  maskB: ArrayLike<number>,
  dims: readonly number[],
  spacing?: readonly number[],
  percentile?: number,
): number;
