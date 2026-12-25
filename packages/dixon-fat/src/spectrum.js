// Multipeak fat spectrum definitions, Larmor frequency validation, and echo-time parsing.

export const GYROMAGNETIC_RATIO_MHZ_PER_T = 42.577478518;

export const MIN_MULTI_ECHO_COUNT = 4;

// ISMRM Fat-Water Toolbox 6-peak human fat spectrum (Hu et al., MRM 2012, doi:10.1002/mrm.24369;
// Yu et al., MRM 2008, doi:10.1002/mrm.21737), chemical shifts relative to water (4.70 ppm).
const ISMRM_6PEAK_RAW_WEIGHTS = [0.087, 0.693, 0.128, 0.004, 0.039, 0.048];
const ISMRM_6PEAK_SUM = ISMRM_6PEAK_RAW_WEIGHTS.reduce((a, b) => a + b, 0);

export const FAT_SPECTRA = Object.freeze({
  'ismrm-6peak': Object.freeze({
    id: 'ismrm-6peak',
    label: 'ISMRM 6-peak multipeak (Hu 2012 / Yu 2008)',
    shiftsPpm: Object.freeze([-3.8, -3.4, -2.6, -1.94, -0.39, 0.6]),
    weights: Object.freeze(ISMRM_6PEAK_RAW_WEIGHTS.map((w) => w / ISMRM_6PEAK_SUM)),
  }),
  'single-peak': Object.freeze({
    id: 'single-peak',
    label: 'Single methylene peak (-3.40 ppm)',
    shiftsPpm: Object.freeze([-3.4]),
    weights: Object.freeze([1.0]),
  }),
});

export const FAT_SPECTRUM_IDS = Object.freeze(Object.keys(FAT_SPECTRA));

/**
 * Parse and validate echo times in milliseconds from a comma/whitespace-separated string or array.
 * Requires strictly increasing positive values and at least `minEchoes` echoes.
 */
export function parseEchoTimesMs(input, { expectedFrames = null, minEchoes = MIN_MULTI_ECHO_COUNT } = {}) {
  let rawValues;
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    rawValues = Array.from(input, Number);
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error('Echo times (ms) are required for multi-echo analysis (e.g. "1.34, 3.32, 5.30, 7.28, 9.26, 11.24").');
    }
    const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
    rawValues = tokens.map((tok) => {
      const val = Number(tok);
      if (!Number.isFinite(val)) {
        throw new Error(`Invalid echo time token "${tok}". Provide positive numbers in milliseconds.`);
      }
      return val;
    });
  } else {
    throw new Error('Echo times must be a comma-separated string or numeric array in milliseconds.');
  }

  if (rawValues.length < minEchoes) {
    throw new Error(
      `At least ${minEchoes} echoes are required for simultaneous fat fraction and R2* estimation (got ${rawValues.length}).`,
    );
  }
  if (expectedFrames !== null && rawValues.length !== expectedFrames) {
    throw new Error(
      `Echo time count (${rawValues.length}) does not match the 4D volume frame count (${expectedFrames}).`,
    );
  }

  const teMs = new Float64Array(rawValues.length);
  const teSec = new Float64Array(rawValues.length);
  let minDeltaMs = Infinity;
  let maxDeltaMs = 0;

  for (let i = 0; i < rawValues.length; i++) {
    const v = rawValues[i];
    if (!Number.isFinite(v) || v <= 0) {
      throw new Error(`Echo time #${i + 1} must be a positive finite number in milliseconds (got ${v}).`);
    }
    if (i > 0) {
      const dt = v - rawValues[i - 1];
      if (dt <= 0) {
        throw new Error(
          `Echo times must be strictly increasing (echo #${i} = ${rawValues[i - 1]} ms, echo #${i + 1} = ${v} ms).`,
        );
      }
      if (dt < minDeltaMs) minDeltaMs = dt;
      if (dt > maxDeltaMs) maxDeltaMs = dt;
    }
    teMs[i] = v;
    teSec[i] = v * 1e-3;
  }

  const maxTeMs = teMs[rawValues.length - 1];
  if (maxTeMs < 0.5) {
    throw new Error(
      `Largest echo time is ${maxTeMs} ms (< 0.5 ms), which looks like seconds rather than milliseconds. Enter echo times in milliseconds (e.g. ${(teMs[0] * 1000).toPrecision(3)}–${(maxTeMs * 1000).toPrecision(3)} ms).`,
    );
  }

  const nSteps = rawValues.length - 1;
  const meanDeltaMs = (teMs[nSteps] - teMs[0]) / nSteps;
  let maxStepErrorMs = 0;
  for (let i = 1; i < rawValues.length; i++) {
    const err = Math.abs((teMs[i] - teMs[i - 1]) - meanDeltaMs);
    if (err > maxStepErrorMs) maxStepErrorMs = err;
  }
  const relStepDiff = meanDeltaMs > 0 ? (maxDeltaMs - minDeltaMs) / meanDeltaMs : Infinity;
  // Cumulative phase deviation across the echo train under a 1/meanDelta alias shift:
  // 2*pi * (maxStepErrorSec * (E - 1)) * (1 / meanDeltaSec) = 2*pi * maxStepErrorMs * nSteps / meanDeltaMs.
  const maxCumulativeAliasPhaseRad =
    meanDeltaMs > 0 ? (2 * Math.PI * maxStepErrorMs * nSteps) / meanDeltaMs : Infinity;
  const isUniform = relStepDiff <= 1e-4 && maxCumulativeAliasPhaseRad <= 0.01;
  return {
    count: rawValues.length,
    teMs,
    teSec,
    minDeltaMs,
    maxDeltaMs,
    meanDeltaMs,
    isUniform,
  };
}

/**
 * Validate Larmor imaging frequency in MHz (e.g. 123.251 MHz for Siemens 3T, 127.74 MHz for GE/Philips 3T, 63.87 MHz for 1.5T).
 */
export function validateImagingFrequencyMHz(imagingFrequencyMHz) {
  const f0 = Number(imagingFrequencyMHz);
  if (!Number.isFinite(f0) || f0 <= 0) {
    throw new Error(`Imaging frequency (MHz) must be a positive finite number (got ${imagingFrequencyMHz}).`);
  }
  if (f0 < 10) {
    throw new Error(
      `Imaging frequency (${f0} MHz) looks like field strength in Tesla rather than MHz. Use ~63.87 MHz (1.5 T), 123.251 MHz (Siemens 3 T), or 127.74 MHz (GE/Philips 3 T).`,
    );
  }
  if (f0 > 600) {
    throw new Error(`Imaging frequency (${f0} MHz) exceeds the supported 10–600 MHz range.`);
  }
  return f0;
}

/**
 * Compute complex multipeak fat dephasing factor c(t_n) = sum_p alpha_p * exp(i * phaseSign * 2*pi * delta_p * f0 * t_n).
 */
export function computeFatDephasing(teSec, imagingFrequencyMHz, spectrumId = 'ismrm-6peak', phaseSign = 1) {
  const spectrum = FAT_SPECTRA[spectrumId];
  if (!spectrum) {
    throw new Error(`Unsupported fat spectrum "${spectrumId}". Choose: ${FAT_SPECTRUM_IDS.join(', ')}.`);
  }
  const f0 = validateImagingFrequencyMHz(imagingFrequencyMHz);
  const sign = phaseSign === -1 || phaseSign === '-1' ? -1 : phaseSign === 1 || phaseSign === '+1' ? 1 : null;
  if (sign === null) {
    throw new Error(`phaseSign must be +1 or -1 (got ${phaseSign}).`);
  }

  const E = teSec.length;
  const cRe = new Float64Array(E);
  const cIm = new Float64Array(E);
  const twoPi = 2 * Math.PI;
  const shifts = spectrum.shiftsPpm;
  const weights = spectrum.weights;

  for (let e = 0; e < E; e++) {
    const t = teSec[e];
    let re = 0;
    let im = 0;
    for (let p = 0; p < shifts.length; p++) {
      const freqHz = shifts[p] * f0;
      const angle = sign * twoPi * freqHz * t;
      re += weights[p] * Math.cos(angle);
      im += weights[p] * Math.sin(angle);
    }
    cRe[e] = re;
    cIm[e] = im;
  }

  return {
    spectrumId: spectrum.id,
    imagingFrequencyMHz: f0,
    effectiveFieldT: f0 / GYROMAGNETIC_RATIO_MHZ_PER_T,
    phaseSign: sign,
    cRe,
    cIm,
  };
}
