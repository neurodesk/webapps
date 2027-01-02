export function roundHalfEven(value: number): number;
export function quantileSorted(sorted: ArrayLike<number>, q: number): number;
export function quantile(values: ArrayLike<number>, q: number): number;
export function median(values: ArrayLike<number>): number;
export function percentileFinite(values: ArrayLike<number>, p: number): number;

export interface ValueSummary {
  count: number;
  median: number;
  iqr: number;
  p25: number;
  p75: number;
  p5: number;
  p95: number;
  mean: number;
  sd: number;
}

export function summarizeValues(values: ArrayLike<number> | null | undefined): ValueSummary;
export function buildHistogram(
  values: ArrayLike<number> | null | undefined,
  numBins?: number,
  options?: { upperQuantile?: number; decimals?: number },
): { labels: string[]; counts: number[] };
