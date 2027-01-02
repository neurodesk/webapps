/** Shared numerical and distribution helpers for OMOP analytics modules. */

/**
 * Linear-interpolated quantile on an already-sorted ascending array.
 * `empty` controls the return value for empty arrays (default `NaN`);
 * `clamp` clamps `p` to `[0, 1]` when true.
 */
export function quantile(sorted, p, { empty = NaN, clamp = false } = {}) {
  if (!sorted.length) return empty;
  if (sorted.length === 1) return sorted[0];
  const prob = clamp ? Math.min(1, Math.max(0, p)) : p;
  const idx = prob * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/** Alias returning `null` for empty arrays (used by sketch/synthetic/dose modules). */
export function quantileSorted(sorted, q, { empty = null, clamp = false } = {}) {
  return quantile(sorted, q, { empty, clamp });
}

export function mean(values) {
  if (!values.length) return NaN;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
  }
  return sum / values.length;
}

/** Complementary error function erfc(ax) for ax >= 0 via Abramowitz & Stegun 7.1.26 (max error < 1.5e-7). */
function erfcNonNegative(ax) {
  const t = 1 / (1 + 0.3275911 * ax);
  const poly = t * (
    0.254829592
    + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))
  );
  return poly * Math.exp(-ax * ax);
}

export function erf(x) {
  const sign = x < 0 ? -1 : 1;
  return sign * (1 - erfcNonNegative(Math.abs(x)));
}

export function normalCdf(x) {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

export function normalTwoSidedP(z) {
  if (!Number.isFinite(z)) return NaN;
  return Math.min(1, Math.max(0, erfcNonNegative(Math.abs(z) / Math.SQRT2)));
}
