/**
 * Circular phasor-ROI cursor back-projection and exact R-7 quantile summary statistics.
 *
 * Bitmask encoding for exported uint8 cursor_mask TIFF:
 *   0 = unselected / below threshold
 *   1 = Cursor 1 only
 *   2 = Cursor 2 only
 *   3 = overlap (both Cursor 1 and Cursor 2)
 */

export function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

export function summarizeValues(values, mask) {
  const buf = [];
  for (let i = 0; i < values.length; i++) {
    if (mask && !mask[i]) continue;
    const v = values[i];
    if (Number.isFinite(v)) buf.push(v);
  }
  const count = buf.length;
  if (count === 0) {
    return { count: 0, mean: null, median: null, q25: null, q75: null, iqr: null, min: null, max: null };
  }
  buf.sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < count; i++) sum += buf[i];
  const q25 = quantileSorted(buf, 0.25);
  const median = quantileSorted(buf, 0.5);
  const q75 = quantileSorted(buf, 0.75);
  return {
    count,
    mean: sum / count,
    median,
    q25,
    q75,
    iqr: q75 - q25,
    min: buf[0],
    max: buf[count - 1],
  };
}

function parseStrictFinite(val, label) {
  if (val == null || (typeof val === "string" && val.trim() === "")) {
    throw new Error(`${label} is required and must be a finite number.`);
  }
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw new Error(`${label} must be a finite number (got ${val}).`);
  }
  return num;
}

export function evaluateCursors(g, s, validMask, lifetimes, fretMap, cursors) {
  const n = g.length;
  const mask = new Uint8Array(n);
  let validTotal = 0;
  for (let i = 0; i < n; i++) {
    if (validMask[i]) validTotal++;
  }

  const summaries = [];
  for (let ci = 0; ci < cursors.length; ci++) {
    const c = cursors[ci];
    const cg = parseStrictFinite(c.g, `Cursor ${ci + 1} g`);
    const cs = parseStrictFinite(c.s, `Cursor ${ci + 1} s`);
    const r = parseStrictFinite(c.radius, `Cursor ${ci + 1} radius`);
    if (r <= 0) {
      throw new Error(`Cursor ${ci + 1} radius must be positive (got ${r}).`);
    }
    const rSq = r * r;
    const bit = 1 << ci;
    const cMask = new Uint8Array(n);
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (!validMask[i]) continue;
      const dg = g[i] - cg;
      const ds = s[i] - cs;
      if (dg * dg + ds * ds <= rSq) {
        cMask[i] = 1;
        mask[i] |= bit;
        count++;
      }
    }
    summaries.push({
      id: c.id ?? `cursor_${ci + 1}`,
      label: c.label ?? `Cursor ${ci + 1}`,
      bit,
      centerG: cg,
      centerS: cs,
      radius: r,
      pixelCount: count,
      validFraction: validTotal > 0 ? count / validTotal : 0,
      g: summarizeValues(g, cMask),
      s: summarizeValues(s, cMask),
      tauPhiNs: summarizeValues(lifetimes.tauPhi, cMask),
      tauModNs: summarizeValues(lifetimes.tauMod, cMask),
      tauNormNs: summarizeValues(lifetimes.tauNorm, cMask),
      deltaTauNs: summarizeValues(lifetimes.deltaTau, cMask),
      fretEfficiency: fretMap ? summarizeValues(fretMap, cMask) : null,
    });
  }

  let overlapCount = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i] === 3) overlapCount++;
  }

  return { mask, overlapCount, summaries };
}
