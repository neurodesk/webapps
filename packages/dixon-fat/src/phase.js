// Phase unit validation, conservative auto-detection, and magnitude-in-phase-slot rejection.

export const PHASE_UNIT_MODES = Object.freeze([
  'auto',
  'radians',
  'siemens-signed',
  'siemens-unsigned',
  'milliradians',
  'degrees',
]);

export const PHASE_SIGN_MODES = Object.freeze(['auto', '+1', '-1']);

/**
 * Resolve linear scaling `rad = (raw - offset) * scale` for a 4D phase volume.
 * `phaseData` is indexed `e * N + voxel`; `tissueMask` is a `Uint8Array(N)`.
 */
export function resolvePhaseScaling(phaseData, tissueMask, echoCount, phaseUnits = 'auto') {
  if (!PHASE_UNIT_MODES.includes(phaseUnits)) {
    throw new Error(`Unsupported phase units "${phaseUnits}". Choose: ${PHASE_UNIT_MODES.join(', ')}.`);
  }
  const N = tissueMask.length;
  if (phaseData.length !== N * echoCount) {
    throw new Error(`4D phase sample count (${phaseData.length}) does not match expected ${N * echoCount}.`);
  }

  let minVal = Infinity;
  let maxVal = -Infinity;
  let nonFiniteCount = 0;
  let sampleCount = 0;
  // Subsample up to ~16,384 in-mask echo samples for distribution diagnostics
  const samples = [];
  const stride = Math.max(1, Math.floor((N * echoCount) / 16384));
  let seen = 0;

  for (let i = 0; i < N; i++) {
    if (!tissueMask[i]) continue;
    for (let e = 0; e < echoCount; e++) {
      const v = phaseData[e * N + i];
      if (!Number.isFinite(v)) {
        nonFiniteCount++;
        continue;
      }
      sampleCount++;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
      if (seen % stride === 0) samples.push(v);
      seen++;
    }
  }

  if (nonFiniteCount > 0) {
    throw new Error(`Phase volume contains ${nonFiniteCount} non-finite (NaN/Inf) samples inside the tissue mask.`);
  }
  if (sampleCount === 0) {
    throw new Error('No finite phase samples found inside the tissue mask.');
  }

  const maxAbs = Math.max(Math.abs(minVal), Math.abs(maxVal));
  const range = maxVal - minVal;

  if (phaseUnits === 'radians') {
    if (maxAbs > 1000) {
      throw new Error(
        `Phase values span [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}], which exceeds plausible radian values. Select Siemens, milliradians, or degrees phase units.`,
      );
    }
    return {
      requestedUnits: phaseUnits,
      detectedUnits: 'radians',
      scale: 1.0,
      offset: 0.0,
      minVal,
      maxVal,
    };
  }
  if (phaseUnits === 'siemens-signed') {
    if (maxAbs > 4200) {
      throw new Error(
        `Phase values span [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}], outside the Siemens signed [-4096, 4096] range.`,
      );
    }
    return {
      requestedUnits: phaseUnits,
      detectedUnits: 'siemens-signed',
      scale: Math.PI / 4096,
      offset: 0.0,
      minVal,
      maxVal,
    };
  }
  if (phaseUnits === 'siemens-unsigned') {
    if (minVal < -10 || maxVal > 4200) {
      throw new Error(
        `Phase values span [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}], outside the Siemens unsigned [0, 4095] range.`,
      );
    }
    return {
      requestedUnits: phaseUnits,
      detectedUnits: 'siemens-unsigned',
      scale: Math.PI / 2048,
      offset: 2048.0,
      minVal,
      maxVal,
    };
  }
  if (phaseUnits === 'milliradians') {
    if (maxAbs > 6500) {
      throw new Error(
        `Phase values span [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}], outside the milliradians [-3142, 3142] / [0, 6283] range.`,
      );
    }
    return {
      requestedUnits: phaseUnits,
      detectedUnits: 'milliradians',
      scale: 1e-3,
      offset: 0.0,
      minVal,
      maxVal,
    };
  }
  if (phaseUnits === 'degrees') {
    if (maxAbs > 365) {
      throw new Error(
        `Phase values span [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}], outside the degrees [-180, 180] / [0, 360] range.`,
      );
    }
    return {
      requestedUnits: phaseUnits,
      detectedUnits: 'degrees',
      scale: Math.PI / 180,
      offset: 0.0,
      minVal,
      maxVal,
    };
  }

  // Strict auto-detection: never guess ambiguously between narrow degrees and radians,
  // or between milliradians and Siemens integer ranges.
  if (range < 0.25) {
    throw new Error(
      `Phase volume is nearly constant inside the tissue mask ([${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}]). Provide a valid wrapped phase volume.`,
    );
  }

  // 1. Radians in [-pi, pi] or [0, 2*pi] — require substantial phase span (>= 3.0 rad) so narrow
  //    degree distributions (e.g. [-1.5°, +1.5°]) are never silently misread as radians.
  if (minVal >= -2 * Math.PI - 0.15 && maxVal <= 2 * Math.PI + 0.15) {
    if (range >= 3.0 && (minVal < -1.0 || maxVal > 3.5)) {
      return {
        requestedUnits: 'auto',
        detectedUnits: 'radians',
        scale: 1.0,
        offset: 0.0,
        minVal,
        maxVal,
      };
    }
    throw new Error(
      `Phase values span [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}] (range ${range.toPrecision(3)}), which is too narrow to distinguish radians from degrees automatically. Choose explicit phase units.`,
    );
  }

  // 2. Signed milliradians [-3142, +3142] (Philips / GE)
  if (minVal >= -3200 && maxVal <= 3200 && minVal <= -2800 && maxVal >= 2800) {
    return {
      requestedUnits: 'auto',
      detectedUnits: 'milliradians',
      scale: 1e-3,
      offset: 0.0,
      minVal,
      maxVal,
    };
  }

  // 3. Siemens signed [-4096, +4096]
  if (minVal >= -4097 && maxVal <= 4097 && minVal <= -3600 && maxVal >= 3600) {
    return {
      requestedUnits: 'auto',
      detectedUnits: 'siemens-signed',
      scale: Math.PI / 4096,
      offset: 0.0,
      minVal,
      maxVal,
    };
  }

  // 4. Siemens unsigned [0, 4095] — guard against accidentally loading a magnitude volume here!
  if (minVal >= -0.5 && maxVal <= 4096.5 && maxVal >= 3800) {
    samples.sort((a, b) => a - b);
    const p25 = samples[Math.floor(samples.length * 0.25)];
    const p50 = samples[samples.length >> 1];
    const p75 = samples[Math.floor(samples.length * 0.75)];
    let aboveMid = 0;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i] >= 2048) aboveMid++;
    }
    const fracAboveMid = aboveMid / samples.length;
    // Wrapped unsigned Siemens phase spans across [0, 4095] with balanced density above and below 2048.
    // Magnitude volumes are skewed low or clustered away from full-circle wrapping.
    if (fracAboveMid < 0.25 || fracAboveMid > 0.85 || p25 > 1900 || p75 < 2300 || p50 < 1000) {
      throw new Error(
        `Phase input appears to be a magnitude image or non-wrapped unsigned scale (range [${minVal.toFixed(1)}, ${maxVal.toFixed(1)}], p25=${p25.toFixed(0)}, p50=${p50.toFixed(0)}, p75=${p75.toFixed(0)}, ${(fracAboveMid * 100).toFixed(1)}% >= 2048). Supply a wrapped phase volume or choose explicit phase units.`,
      );
    }
    return {
      requestedUnits: 'auto',
      detectedUnits: 'siemens-unsigned',
      scale: Math.PI / 2048,
      offset: 2048.0,
      minVal,
      maxVal,
    };
  }

  // 5. Degrees [-180, 180] — only when both negative and positive extremes reach near +-180
  if (minVal >= -181 && maxVal <= 181 && minVal <= -140 && maxVal >= 140) {
    return {
      requestedUnits: 'auto',
      detectedUnits: 'degrees',
      scale: Math.PI / 180,
      offset: 0.0,
      minVal,
      maxVal,
    };
  }

  throw new Error(
    `Could not unambiguously auto-detect phase units from in-mask range [${minVal.toPrecision(4)}, ${maxVal.toPrecision(4)}]. Select explicit phase units (radians, siemens-signed, siemens-unsigned, milliradians, or degrees).`,
  );
}
