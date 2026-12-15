// Frame timing validation and MRI signal-to-concentration conversion for DCE-MRI.

export const SIGNAL_MODES = Object.freeze(['spgr', 'relative', 'concentration']);

/**
 * Parse and validate dynamic DCE-MRI sample timing rows (`{ time_s, cp_mM? }`).
 * Requires strictly increasing finite times in seconds (`T >= 6`) and shifts internal
 * relative time so `timeMin[0] = 0`.
 */
export function parseTimingTable(rows, expectedFrames = null) {
  if (!Array.isArray(rows) || rows.length < 6) {
    throw new Error('Provide at least 6 dynamic DCE-MRI timepoints in the timing table.');
  }
  if (expectedFrames !== null && rows.length !== expectedFrames) {
    throw new Error(`Timing table has ${rows.length} rows, but the 4D DCE-MRI volume has ${expectedFrames} frames.`);
  }
  const T = rows.length;
  const timeS = new Float64Array(T);
  const relTimeS = new Float64Array(T);
  const timeMin = new Float64Array(T);
  let hasAif = false;
  let firstBlankAifRow = -1;
  const cpMm = new Float64Array(T);

  for (let i = 0; i < T; i++) {
    const t = Number(rows[i].time_s);
    if (!Number.isFinite(t) || t < 0) {
      throw new Error(`Row ${i + 1} has an invalid time_s (${rows[i].time_s}); expected a non-negative number in seconds.`);
    }
    if (i > 0 && !(t > timeS[i - 1])) {
      throw new Error(`Row ${i + 1} time_s (${t} s) must be strictly greater than row ${i} (${timeS[i - 1]} s).`);
    }
    timeS[i] = t;
    relTimeS[i] = t - timeS[0];
    timeMin[i] = relTimeS[i] / 60.0;

    const rawAif = rows[i].cp_mM ?? rows[i].aif_mM;
    if (rawAif !== undefined && rawAif !== null && String(rawAif).trim() !== '') {
      if (firstBlankAifRow >= 0) {
        throw new Error(`Row ${firstBlankAifRow} is missing an AIF value in cp_mM / aif_mM.`);
      }
      const c = Number(rawAif);
      if (!Number.isFinite(c) || c < 0) {
        throw new Error(`Row ${i + 1} has an invalid AIF value (${rawAif}); expected a finite non-negative concentration in mM.`);
      }
      cpMm[i] = c;
      hasAif = true;
    } else if (hasAif) {
      throw new Error(`Row ${i + 1} is missing an AIF value in cp_mM / aif_mM.`);
    } else if (firstBlankAifRow < 0) {
      firstBlankAifRow = i + 1;
    }
  }

  return {
    frames: T,
    timeS,
    relTimeS,
    timeMin,
    totalDurationS: relTimeS[T - 1],
    totalDurationMin: timeMin[T - 1],
    hasAif,
    cpMm: hasAif ? cpMm : null,
  };
}

/**
 * Validate signal conversion parameters once per run.
 */
export function validateSignalParams({
  signalMode = 'spgr',
  skipFrames = 1,
  baselineFrames = 5,
  baselineFloor = 10,
  trMs = 4.0,
  flipAngleDeg = 14,
  t10Ms = 1500,
  relaxivity = 3.7,
  frames,
  timing,
  bolusArrivalS = 20,
}) {
  if (!SIGNAL_MODES.includes(signalMode)) {
    throw new Error(`Unsupported signal conversion mode "${signalMode}". Choose: ${SIGNAL_MODES.join(', ')}.`);
  }
  if (signalMode === 'concentration') {
    return { signalMode };
  }
  if (!Number.isInteger(skipFrames) || skipFrames < 0 || skipFrames >= frames - 4) {
    throw new Error(`skipFrames must be an integer in [0, ${frames - 5}] (got ${skipFrames}).`);
  }
  if (!Number.isInteger(baselineFrames) || baselineFrames < 1 || skipFrames + baselineFrames >= frames - 3) {
    throw new Error(`baselineFrames must be an integer >= 1 leaving at least 4 post-baseline frames (got ${baselineFrames}).`);
  }
  if (!Number.isFinite(baselineFloor) || baselineFloor < 0) {
    throw new Error(`baselineFloor must be a non-negative number (got ${baselineFloor}).`);
  }
  const lastBaseIdx = skipFrames + baselineFrames - 1;
  if (timing && timing.relTimeS[lastBaseIdx] >= bolusArrivalS + 1e-6) {
    throw new Error(
      `Baseline frames (${skipFrames + 1}..${lastBaseIdx + 1}, ending at ${timing.relTimeS[lastBaseIdx].toFixed(1)} s) must end before bolus arrival (${bolusArrivalS.toFixed(1)} s).`,
    );
  }
  if (signalMode === 'spgr') {
    if (!Number.isFinite(trMs) || !(trMs > 0)) throw new Error(`Excitation spacing TR must be positive in ms (got ${trMs}).`);
    if (!Number.isFinite(flipAngleDeg) || !(flipAngleDeg > 0.5 && flipAngleDeg < 90)) {
      throw new Error(`Flip angle must lie in (0.5, 90) degrees (got ${flipAngleDeg}).`);
    }
    if (!Number.isFinite(t10Ms) || !(t10Ms > 0)) throw new Error(`Native T10 must be positive in ms (got ${t10Ms}).`);
    if (!Number.isFinite(relaxivity) || !(relaxivity > 0)) {
      throw new Error(`Contrast relaxivity r1 must be positive in mM^-1 s^-1 (got ${relaxivity}).`);
    }
  }
  const cosAlpha = Math.cos((flipAngleDeg * Math.PI) / 180.0);
  const trS = trMs / 1000.0;
  return {
    signalMode,
    skipFrames,
    baselineFrames,
    baselineFloor,
    trS,
    cosAlpha,
    t10Ms,
    relaxivity,
  };
}

/**
 * Convert a single voxel's 1D signal time course into concentration (mM for `spgr`/`concentration`,
 * or dimensionless relative enhancement `(S - S0)/S0` for `relative`).
 * Writes into `outConc` (Float64Array of length `T`) and returns `{ ok, reason, baselineSignal }`.
 */
export function convertVoxelSignal(signal, outConc, cfg, voxelT10Ms = null) {
  const T = signal.length;
  if (cfg.signalMode === 'concentration') {
    for (let t = 0; t < T; t++) {
      const v = signal[t];
      if (!Number.isFinite(v)) return { ok: false, reason: 'degenerate', baselineSignal: 0 };
      outConc[t] = v;
    }
    return { ok: true, reason: null, baselineSignal: 0 };
  }

  // Mean pre-contrast baseline signal S0 over [skipFrames .. skipFrames + baselineFrames - 1]
  let s0 = 0.0;
  for (let t = cfg.skipFrames; t < cfg.skipFrames + cfg.baselineFrames; t++) {
    s0 += signal[t];
  }
  s0 /= cfg.baselineFrames;
  if (!Number.isFinite(s0) || !(s0 > cfg.baselineFloor)) {
    return { ok: false, reason: 'low_signal', baselineSignal: s0 };
  }

  if (cfg.signalMode === 'relative') {
    const invS0 = 1.0 / s0;
    for (let t = 0; t < T; t++) {
      outConc[t] = (signal[t] - s0) * invS0;
    }
    return { ok: true, reason: null, baselineSignal: s0 };
  }

  // Exact steady-state SPGR inversion:
  //   E0 = exp(-TR * R10), A = (1 - E0) / (1 - cos(a) * E0), B(t) = (S(t)/S0) * A
  //   E(t) = (1 - B(t)) / (1 - cos(a) * B(t)), R1(t) = -ln(E(t)) / TR, C(t) = (R1(t) - R10) / r1
  const t10 = voxelT10Ms !== null ? voxelT10Ms : cfg.t10Ms;
  if (!Number.isFinite(t10) || !(t10 > 0)) {
    return { ok: false, reason: 'invalid_t10', baselineSignal: s0 };
  }
  const r10 = 1000.0 / t10;
  const e0 = Math.exp(-cfg.trS * r10);
  const a0 = (1.0 - e0) / (1.0 - cfg.cosAlpha * e0);
  const invTr = 1.0 / cfg.trS;
  const invR1 = 1.0 / cfg.relaxivity;
  const invS0 = 1.0 / s0;

  for (let t = 0; t < T; t++) {
    if (t < cfg.skipFrames) {
      outConc[t] = 0.0;
      continue;
    }
    const sVal = signal[t];
    if (!(sVal > 0)) {
      return { ok: false, reason: 'low_signal', baselineSignal: s0 };
    }
    const b = sVal * invS0 * a0;
    const denom = 1.0 - cfg.cosAlpha * b;
    if (!(b < 1.0 - 1e-7) || !(denom > 1e-12)) {
      return { ok: false, reason: 'saturated', baselineSignal: s0 };
    }
    const e = (1.0 - b) / denom;
    if (!(e > 1e-7) || !Number.isFinite(e)) {
      return { ok: false, reason: 'saturated', baselineSignal: s0 };
    }
    const r1t = -Math.log(e) * invTr;
    outConc[t] = (r1t - r10) * invR1;
  }
  return { ok: true, reason: null, baselineSignal: s0 };
}
