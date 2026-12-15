// Frame timing validation, framed cumulative integration, and piecewise-linear exponential
// convolution for dynamic PET time-activity curves (times in minutes).

const CONTIGUITY_TOL_S = 1e-3; // 1 ms tolerance on BIDS FrameTimesStart + FrameDuration

/**
 * Validate contiguous BIDS frame timings starting at injection (t = 0).
 * Accepts rows of `{ start_s, duration_s }` (seconds) and returns arrays in minutes.
 */
export function parseFrameTiming(rows, expectedFrames = null) {
  if (!Array.isArray(rows) || rows.length < 4) {
    throw new Error('Provide at least 4 dynamic PET frames with start_s and duration_s columns.');
  }
  if (expectedFrames !== null && rows.length !== expectedFrames) {
    throw new Error(`Frame timing table has ${rows.length} rows, but the 4D PET volume has ${expectedFrames} frames.`);
  }
  const T = rows.length;
  const startS = new Float64Array(T);
  const durationS = new Float64Array(T);
  const startMin = new Float64Array(T);
  const durationMin = new Float64Array(T);
  const endMin = new Float64Array(T);
  const midMin = new Float64Array(T);

  for (let i = 0; i < T; i++) {
    const s = Number(rows[i].start_s);
    const d = Number(rows[i].duration_s);
    if (!Number.isFinite(s) || s < 0) {
      throw new Error(
        `Frame ${i + 1} has an invalid start_s (${rows[i].start_s}); expected a non-negative number in seconds (pre-injection negative start times must be trimmed to t = 0).`,
      );
    }
    if (!Number.isFinite(d) || d <= 0) {
      throw new Error(`Frame ${i + 1} has an invalid duration_s (${rows[i].duration_s}); expected a positive number in seconds.`);
    }
    if (i === 0 && s > CONTIGUITY_TOL_S) {
      throw new Error(
        `Frame 1 starts at ${s} s instead of injection time 0 s. Reference-tissue kinetic integrals require contiguous frames starting at injection (start_s = 0).`,
      );
    }
    if (i > 0) {
      const prevEnd = startS[i - 1] + durationS[i - 1];
      if (s < prevEnd - CONTIGUITY_TOL_S) {
        throw new Error(`Frame ${i + 1} (start_s = ${s} s) overlaps frame ${i} (ends at ${prevEnd} s).`);
      }
      if (s > prevEnd + CONTIGUITY_TOL_S) {
        throw new Error(
          `Gap detected between frame ${i} (ends at ${prevEnd} s) and frame ${i + 1} (start_s = ${s} s). Contiguous acquisition from injection is required.`,
        );
      }
    }
    startS[i] = s;
    durationS[i] = d;
    startMin[i] = s / 60;
    durationMin[i] = d / 60;
    endMin[i] = (s + d) / 60;
    midMin[i] = (s + 0.5 * d) / 60;
    if (i > 0 && !(midMin[i] > midMin[i - 1])) {
      throw new Error(
        `Frame ${i + 1} midpoint (${(midMin[i] * 60).toFixed(6)} s) is not strictly after frame ${i} midpoint (${(midMin[i - 1] * 60).toFixed(6)} s).`,
      );
    }
  }

  return {
    frames: T,
    startS,
    durationS,
    startMin,
    durationMin,
    endMin,
    midMin,
    totalDurationMin: endMin[T - 1],
  };
}

/**
 * Compute normalized frame weights (`sum(w) = T`) for decay-corrected PET:
 * - `duration-decay`: w_i ∝ dt_i * 2^(-t_mid_i / halfLifeMin) (accounts for decay-correction noise amplification)
 * - `duration`: w_i ∝ dt_i
 * - `uniform`: w_i = 1
 */
export function computeFrameWeights(timing, { weighting = 'duration-decay', halfLifeMin = 20.38 } = {}) {
  const T = timing.frames;
  const w = new Float64Array(T);
  if (weighting === 'uniform') {
    w.fill(1.0);
    return w;
  }
  if (weighting === 'duration') {
    for (let i = 0; i < T; i++) w[i] = timing.durationMin[i];
  } else if (weighting === 'duration-decay') {
    if (!Number.isFinite(halfLifeMin) || halfLifeMin <= 0) {
      throw new Error(`Isotope half-life must be a positive number in minutes (got ${halfLifeMin}).`);
    }
    const lambda = Math.LN2 / halfLifeMin;
    for (let i = 0; i < T; i++) {
      w[i] = timing.durationMin[i] * Math.exp(-lambda * timing.midMin[i]);
    }
  } else {
    throw new Error(`Unsupported weighting scheme "${weighting}".`);
  }
  let sum = 0.0;
  for (let i = 0; i < T; i++) sum += w[i];
  if (!(sum > 0)) throw new Error('Frame weights have zero sum.');
  const scale = T / sum;
  for (let i = 0; i < T; i++) w[i] *= scale;
  return w;
}

/**
 * Framed cumulative integral at each frame midpoint for contiguous frames starting at t = 0
 * (Turku PET Centre framed-midpoint integration):
 *   I_i = sum_{j < i} C_j * dt_j + 0.5 * C_i * dt_i
 */
export function integrateFramedTac(tac, durationMin) {
  const T = tac.length;
  const out = new Float64Array(T);
  let cum = 0.0;
  for (let i = 0; i < T; i++) {
    const area = tac[i] * durationMin[i];
    out[i] = cum + 0.5 * area;
    cum += area;
  }
  return out;
}

/**
 * Numerically stable phi1(z) = (1 - exp(-z)) / z and phi2(z) = (1 - phi1(z)) / z for z >= 0.
 * Uses Taylor series for small z to avoid catastrophic cancellation.
 */
export function phi1Phi2(z) {
  if (z < 1e-4) {
    const z2 = z * z;
    const z3 = z2 * z;
    const phi1 = 1.0 - 0.5 * z + z2 / 6.0 - z3 / 24.0;
    const phi2 = 0.5 - z / 6.0 + z2 / 24.0 - z3 / 120.0;
    return { phi1, phi2 };
  }
  const phi1 = -Math.expm1(-z) / z;
  const phi2 = (1.0 - phi1) / z;
  return { phi1, phi2 };
}

/**
 * Analytical convolution of a piecewise-linear TAC through (0, 0), (midMin[0], tac[0]), ..., (midMin[T-1], tac[T-1])
 * with the exponential kernel exp(-theta3 * t), evaluated at each frame midpoint `midMin[i]`.
 *
 * On each segment [t_a, t_b] of width h = t_b - t_a with values (C_a, C_b) and z = theta3 * h:
 *   int_{t_a}^{t_b} (C_a + (C_b - C_a)(tau - t_a)/h) exp(-theta3 (t_b - tau)) dtau
 *     = h * [ C_b * phi2(z) + C_a * (phi1(z) - phi2(z)) ]
 * (derived identically to `(C_b - C_a E)/theta3 - ((C_b - C_a)/h)*(1 - E)/theta3^2`,
 *  without dividing by theta3^2 so z -> 0 is smooth to machine precision).
 */
export function convolveExpLinear(tac, midMin, theta3) {
  const T = tac.length;
  const out = new Float64Array(T);
  let prevT = 0.0;
  let prevC = 0.0;
  let prevB = 0.0;

  for (let i = 0; i < T; i++) {
    const t = midMin[i];
    const c = tac[i];
    const h = t - prevT;
    if (h <= 0) {
      out[i] = prevB;
      prevC = c;
      continue;
    }
    const z = theta3 * h;
    const { phi1, phi2 } = phi1Phi2(z);
    const decay = Math.exp(-z);
    const seg = h * (c * phi2 + prevC * (phi1 - phi2));
    const nextB = decay * prevB + seg;
    out[i] = nextB;
    prevT = t;
    prevC = c;
    prevB = nextB;
  }
  return out;
}
