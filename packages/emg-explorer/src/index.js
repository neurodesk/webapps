/**
 * @neurodesk/emg-explorer — Public API for surface EMG conditioning, amplitude envelopes,
 * TKEO burst onset/offset detection, Welch PSD spectral metrics, and contiguous fatigue tracking.
 */

import { detectTkeoBursts } from './bursts.js';
import {
  computeHilbertEnvelope,
  computeMovingRms,
  computeRectifiedLowpass,
  normalizeEnvelope,
} from './envelope.js';
import { trackSpectralFatigue } from './fatigue.js';
import {
  biquadFiltfilt,
  designButterworthBandpass,
  designIirNotch,
  sosfiltfilt,
} from './filters.js';
import { parseEmgInput, parseHeaderVoltageUnit, UNIT_SCALES } from './io.js';
import { detectDropoutMask, selectBaselineWindow } from './qc.js';
import {
  chooseWelchNperseg,
  computeBandSpectralMetrics,
  computeLineNoiseRatio,
  welchPsd,
} from './welch.js';

export const MIN_SAMPLES = 64;

export const DEFAULT_OPTIONS = {
  inputUnit: 'uV',
  sampleRateHz: 'auto',
  filterOrder: 4,
  lowCutHz: 20,
  highCutHz: 450,
  notchHz: 0,
  notchQ: 30,
  envelopeMode: 'rms',
  rmsWindowMs: 100,
  envelopeCutoffHz: 6,
  normalizationMode: 'physical',
  mvcAmplitude: null,
  tkeoSmoothHz: 50,
  tkeoK: 10,
  mergeGapMs: 150,
  minBurstMs: 200,
  baselineMode: 'auto',
  baselineStartSec: null,
  baselineEndSec: null,
  fatigueWindowSec: 2.0,
  fatigueStepSec: 2.0,
};

function assertFinitePositive(name, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number, got ${value}`);
  }
}

/**
 * Validate analysis options against the resolved sampling rate and sample count.
 */
export function validateOptions(rawOptions, fs, nSamples) {
  const opts = { ...DEFAULT_OPTIONS, ...rawOptions };

  if (!Object.prototype.hasOwnProperty.call(UNIT_SCALES, opts.inputUnit)) {
    throw new Error(`Unsupported inputUnit "${opts.inputUnit}"`);
  }
  if (!Number.isFinite(fs) || fs <= 0) {
    throw new Error(`Invalid sampling rate ${fs} Hz`);
  }
  if (!Number.isInteger(nSamples) || nSamples < MIN_SAMPLES) {
    throw new Error(
      `Recording has ${nSamples} samples; at least ${MIN_SAMPLES} samples are required for zero-phase filtering`,
    );
  }
  if (![2, 4].includes(opts.filterOrder)) {
    throw new Error(`filterOrder must be 2 or 4, got ${opts.filterOrder}`);
  }

  const maxCut = 0.49 * fs;
  assertFinitePositive('lowCutHz', opts.lowCutHz);
  assertFinitePositive('highCutHz', opts.highCutHz);
  if (!(opts.lowCutHz < opts.highCutHz)) {
    throw new Error(`lowCutHz (${opts.lowCutHz} Hz) must be strictly less than highCutHz (${opts.highCutHz} Hz)`);
  }
  if (opts.highCutHz > maxCut) {
    throw new Error(
      `highCutHz (${opts.highCutHz} Hz) exceeds 0.49 * fs (${maxCut.toFixed(2)} Hz; Nyquist is ${(fs / 2).toFixed(2)} Hz). Lower highCutHz for this sampling rate.`,
    );
  }

  if (!Number.isFinite(opts.notchHz) || opts.notchHz < 0) {
    throw new Error(`notchHz must be 0 (off) or a positive frequency, got ${opts.notchHz}`);
  }
  if (opts.notchHz > 0) {
    if (opts.notchHz > maxCut) {
      throw new Error(
        `notchHz (${opts.notchHz} Hz) exceeds 0.49 * fs (${maxCut.toFixed(2)} Hz)`,
      );
    }
    if (!Number.isFinite(opts.notchQ) || opts.notchQ < 5 || opts.notchQ > 100) {
      throw new Error(`notchQ must lie in [5, 100], got ${opts.notchQ}`);
    }
  }

  if (!['rms', 'rectified_lp', 'hilbert'].includes(opts.envelopeMode)) {
    throw new Error(`Unsupported envelopeMode "${opts.envelopeMode}"`);
  }
  assertFinitePositive('rmsWindowMs', opts.rmsWindowMs);
  assertFinitePositive('envelopeCutoffHz', opts.envelopeCutoffHz);
  if (opts.envelopeCutoffHz > maxCut) {
    throw new Error(
      `envelopeCutoffHz (${opts.envelopeCutoffHz} Hz) exceeds 0.49 * fs (${maxCut.toFixed(2)} Hz)`,
    );
  }

  if (!['physical', 'peak', 'mvc'].includes(opts.normalizationMode)) {
    throw new Error(`Unsupported normalizationMode "${opts.normalizationMode}"`);
  }
  if (opts.normalizationMode === 'mvc') {
    assertFinitePositive('mvcAmplitude', opts.mvcAmplitude);
  }

  assertFinitePositive('tkeoSmoothHz', opts.tkeoSmoothHz);
  if (opts.tkeoSmoothHz > maxCut) {
    throw new Error(
      `tkeoSmoothHz (${opts.tkeoSmoothHz} Hz) exceeds 0.49 * fs (${maxCut.toFixed(2)} Hz)`,
    );
  }
  if (!Number.isFinite(opts.tkeoK) || opts.tkeoK < 1 || opts.tkeoK > 50) {
    throw new Error(`tkeoK must lie in [1, 50], got ${opts.tkeoK}`);
  }
  if (!Number.isFinite(opts.mergeGapMs) || opts.mergeGapMs < 0) {
    throw new Error(`mergeGapMs must be >= 0, got ${opts.mergeGapMs}`);
  }
  if (!Number.isFinite(opts.minBurstMs) || opts.minBurstMs <= 0) {
    throw new Error(`minBurstMs must be positive, got ${opts.minBurstMs}`);
  }

  if (!['auto', 'window'].includes(opts.baselineMode)) {
    throw new Error(`Unsupported baselineMode "${opts.baselineMode}"`);
  }

  assertFinitePositive('fatigueWindowSec', opts.fatigueWindowSec);
  assertFinitePositive('fatigueStepSec', opts.fatigueStepSec);

  return opts;
}

function analyzeSingleChannel(name, index, scaled, raw, fs, outputUnit, opts, bpSos, notchFilter, timeOriginSec = 0) {
  const n = scaled.length;
  const dropoutInfo = detectDropoutMask(raw);
  const warnings = [];

  // Compute mean and raw std
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += scaled[i];
  }
  const dcMean = sum / n;
  const xDc = new Float64Array(n);
  let varSum = 0;
  for (let i = 0; i < n; i += 1) {
    const d = scaled[i] - dcMean;
    xDc[i] = d;
    varSum += d * d;
  }
  const rawStd = Math.sqrt(varSum / n);

  if (dropoutInfo.dropoutPct > 0) {
    warnings.push(
      `Detected ${dropoutInfo.dropoutSamples} wireless dropout/flatline samples (${dropoutInfo.dropoutPct.toFixed(2)}%).`,
    );
  }

  if (rawStd === 0 || dropoutInfo.dropoutPct >= 99) {
    warnings.push('Channel is flatline (constant signal); burst and spectral metrics skipped.');
    const zeros = new Float64Array(n);
    return {
      index,
      name,
      status: 'flatline',
      warnings,
      qc: {
        dcOffset: dcMean,
        dropoutSamples: dropoutInfo.dropoutSamples,
        dropoutPct: dropoutInfo.dropoutPct,
        dropoutRunCount: dropoutInfo.runs.length,
        lineNoise50Ratio: null,
        lineNoise60Ratio: null,
        baselineRms: 0,
        activeRms: 0,
        snrDb: null,
      },
      baseline: {
        status: 'flatline',
        mode: opts.baselineMode,
        startSample: 0,
        endSample: 0,
        startSec: timeOriginSec,
        endSec: timeOriginSec,
        baselineRms: 0,
        continuousActivity: false,
      },
      summary: {
        peakAmplitude: 0,
        rmsWhole: 0,
        peakRms: 0,
        peakRectifiedLp: 0,
        peakHilbert: 0,
        wholeMdfHz: null,
        wholeMnfHz: null,
        wholeBandPower: 0,
        burstCount: 0,
        totalActiveSec: 0,
        activeDutyPct: 0,
        envelopeUnit: opts.normalizationMode === 'physical' ? outputUnit : opts.normalizationMode === 'peak' ? '% peak' : '% MVC',
      },
      bursts: [],
      fatigue: {
        status: 'unavailable',
        overlappingWindows: opts.fatigueStepSec < opts.fatigueWindowSec - 1e-9,
        segmentStartSec: null,
        segmentEndSec: null,
        segmentSource: null,
        windowCount: 0,
        activeGateRms: null,
        windows: [],
        mdf: null,
        mnf: null,
        rms: null,
        note: 'Channel is flatline.',
      },
      series: {
        conditioned: zeros,
        envelopeRms: zeros,
        envelopeRectifiedLp: zeros,
        envelopeHilbert: zeros,
        activeEnvelope: zeros,
        tkeoEnvelope: zeros,
        tkeoThreshold: null,
        psdFreqs: new Float64Array(0),
        psdValues: new Float64Array(0),
      },
    };
  }

  const lineNoise50Ratio = computeLineNoiseRatio(xDc, fs, 50);
  const lineNoise60Ratio = computeLineNoiseRatio(xDc, fs, 60);
  if (lineNoise50Ratio !== null && lineNoise50Ratio > 5 && opts.notchHz !== 50) {
    warnings.push(
      `Elevated 50 Hz mains interference (${lineNoise50Ratio.toFixed(1)}x flanking PSD); consider enabling the 50 Hz notch filter.`,
    );
  }
  if (lineNoise60Ratio !== null && lineNoise60Ratio > 5 && opts.notchHz !== 60) {
    warnings.push(
      `Elevated 60 Hz mains interference (${lineNoise60Ratio.toFixed(1)}x flanking PSD); consider enabling the 60 Hz notch filter.`,
    );
  }

  // Bandpass + optional notch
  let conditioned = sosfiltfilt(bpSos, xDc);
  if (notchFilter) {
    conditioned = biquadFiltfilt(notchFilter.b, notchFilter.a, conditioned);
  }

  // Envelopes
  const rmsSamples = Math.max(1, Math.round((opts.rmsWindowMs * fs) / 1000));
  const envelopeRms = computeMovingRms(conditioned, rmsSamples);
  const envelopeRectifiedLp = computeRectifiedLowpass(conditioned, fs, opts.envelopeCutoffHz, 4);
  const envelopeHilbert = computeHilbertEnvelope(conditioned);

  const selectedRawEnv =
    opts.envelopeMode === 'rectified_lp'
      ? envelopeRectifiedLp
      : opts.envelopeMode === 'hilbert'
        ? envelopeHilbert
        : envelopeRms;
  const normalized = normalizeEnvelope(
    selectedRawEnv,
    opts.normalizationMode,
    opts.mvcAmplitude,
    outputUnit,
  );

  const chOpts = { ...opts, timeOriginSec };

  // Baseline QC & TKEO bursts
  const baseline = selectBaselineWindow(conditioned, dropoutInfo, envelopeRms, fs, chOpts);
  for (const w of baseline.warnings) {
    warnings.push(w);
  }

  const burstResult = detectTkeoBursts(conditioned, envelopeRms, dropoutInfo, baseline, fs, chOpts);

  // Whole-channel Welch PSD
  const nperseg = chooseWelchNperseg(fs, n);
  const { freqs: psdFreqs, psd: psdValues } = welchPsd(conditioned, fs, {
    nperseg,
    noverlap: Math.floor(nperseg / 2),
  });
  const wholeSpec = computeBandSpectralMetrics(psdFreqs, psdValues, opts.lowCutHz, opts.highCutHz);

  // Contiguous spectral fatigue
  const fatigue = trackSpectralFatigue(
    conditioned,
    dropoutInfo,
    burstResult.bursts,
    baseline,
    fs,
    chOpts,
  );

  // Summary stats & SNR
  let peakAbs = 0;
  let sumSq = 0;
  let peakRms = 0;
  let peakLp = 0;
  let peakHilb = 0;
  for (let i = 0; i < n; i += 1) {
    const av = Math.abs(conditioned[i]);
    if (av > peakAbs) {
      peakAbs = av;
    }
    sumSq += conditioned[i] * conditioned[i];
    if (envelopeRms[i] > peakRms) {
      peakRms = envelopeRms[i];
    }
    if (envelopeRectifiedLp[i] > peakLp) {
      peakLp = envelopeRectifiedLp[i];
    }
    if (envelopeHilbert[i] > peakHilb) {
      peakHilb = envelopeHilbert[i];
    }
  }
  const rmsWhole = Math.sqrt(sumSq / n);

  let activeRms = null;
  let totalActiveSec = 0;
  if (burstResult.bursts.length > 0) {
    let actSqSum = 0;
    let actCount = 0;
    for (const b of burstResult.bursts) {
      totalActiveSec += b.durationSec;
      for (let i = b.onsetSample; i < b.offsetSample; i += 1) {
        actSqSum += conditioned[i] * conditioned[i];
      }
      actCount += b.offsetSample - b.onsetSample;
    }
    activeRms = actCount > 0 ? Math.sqrt(actSqSum / actCount) : null;
  } else {
    const sortedRms = Float64Array.from(envelopeRms).sort();
    const p90Idx = Math.min(n - 1, Math.floor(0.9 * (n - 1)));
    activeRms = sortedRms[p90Idx];
  }

  const snrDb =
    baseline.baselineRms !== null && baseline.baselineRms > 0 && activeRms !== null && activeRms > 0
      ? 20 * Math.log10(activeRms / baseline.baselineRms)
      : null;

  const status =
    baseline.status === 'dropout_dominated'
      ? 'dropout_dominated'
      : baseline.status === 'too_short'
        ? 'short_recording'
        : 'ok';

  return {
    index,
    name,
    status,
    warnings,
    qc: {
      dcOffset: dcMean,
      dropoutSamples: dropoutInfo.dropoutSamples,
      dropoutPct: dropoutInfo.dropoutPct,
      dropoutRunCount: dropoutInfo.runs.length,
      lineNoise50Ratio,
      lineNoise60Ratio,
      baselineRms: baseline.baselineRms,
      activeRms,
      snrDb,
    },
    baseline: {
      status: baseline.status,
      mode: baseline.mode,
      startSample: baseline.startSample,
      endSample: baseline.endSample,
      startSec: baseline.startSec,
      endSec: baseline.endSec,
      baselineRms: baseline.baselineRms,
      continuousActivity: baseline.continuousActivity,
    },
    summary: {
      peakAmplitude: peakAbs,
      rmsWhole,
      peakRms,
      peakRectifiedLp: peakLp,
      peakHilbert: peakHilb,
      wholeMdfHz: wholeSpec.mdfHz,
      wholeMnfHz: wholeSpec.mnfHz,
      wholeBandPower: wholeSpec.totalPower,
      burstCount: burstResult.bursts.length,
      totalActiveSec,
      activeDutyPct: (100 * totalActiveSec) / (n / fs),
      envelopeUnit: normalized.unit,
    },
    bursts: burstResult.bursts,
    fatigue,
    series: {
      conditioned,
      envelopeRms,
      envelopeRectifiedLp,
      envelopeHilbert,
      activeEnvelope: normalized.values,
      tkeoEnvelope: burstResult.tkeoEnv,
      tkeoThreshold: burstResult.threshold,
      psdFreqs,
      psdValues,
    },
  };
}

/**
 * Full surface EMG analysis pipeline.
 * Accepts either raw input (Uint8Array / ArrayBuffer / string) or pre-parsed output of parseEmgInput.
 */
export async function analyzeEmg(input, rawOptions = {}, onProgress = null) {
  const parsed =
    input && Array.isArray(input.channels) && Array.isArray(input.channelNames)
      ? input
      : await parseEmgInput(input, rawOptions);

  const fs = parsed.sampleRateHz;
  const nSamples = parsed.nSamples;
  const timeOriginSec = parsed.timeOriginSec ?? 0;
  const opts = validateOptions({ ...rawOptions, inputUnit: parsed.inputUnit }, fs, nSamples);

  const bpSos = designButterworthBandpass(opts.filterOrder, opts.lowCutHz, opts.highCutHz, fs);
  const notchFilter = opts.notchHz > 0 ? designIirNotch(opts.notchHz, opts.notchQ, fs) : null;

  const channelResults = [];
  for (let c = 0; c < parsed.channels.length; c += 1) {
    if (onProgress) {
      onProgress((c / parsed.channels.length) * 0.9, `Analyzing ${parsed.channelNames[c]}`);
    }
    const chRes = analyzeSingleChannel(
      parsed.channelNames[c],
      c,
      parsed.channels[c],
      parsed.rawChannels[c],
      fs,
      parsed.outputUnit,
      opts,
      bpSos,
      notchFilter,
      timeOriginSec,
    );
    channelResults.push(chRes);
  }

  if (onProgress) {
    onProgress(1, 'Analysis complete');
  }

  return {
    metadata: {
      filename: parsed.filename,
      wasGzip: parsed.wasGzip,
      nSamples,
      nChannels: parsed.channels.length,
      channelNames: [...parsed.channelNames],
      sampleRateHz: fs,
      sampleRateSource: parsed.sampleRateSource,
      timeOriginSec,
      durationSec: parsed.durationSec,
      inputUnit: parsed.inputUnit,
      detectedInputUnit: parsed.detectedInputUnit ?? null,
      outputUnit: parsed.outputUnit,
      effectiveBandpassOrder: opts.filterOrder * 2,
      bandpassEdgeAttenuationDb: -6.0206,
      warnings: [...parsed.warnings],
    },
    parameters: { ...opts, sampleRateHz: fs },
    channels: channelResults,
  };
}

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function fmtNum(v, digits = 6) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '';
}

export function buildChannelsCsv(result) {
  const unit = result.metadata.outputUnit;
  const header = [
    'channel_index',
    'channel_name',
    'status',
    `baseline_rms_${unit}`,
    `peak_rms_${unit}`,
    `whole_rms_${unit}`,
    'snr_db',
    'dropout_pct',
    'line_noise_50hz_ratio',
    'line_noise_60hz_ratio',
    'whole_mdf_hz',
    'whole_mnf_hz',
    'burst_count',
    'total_active_sec',
    'active_duty_pct',
    'fatigue_status',
    'fatigue_windows',
    'mdf_slope_hz_per_s',
    'mdf_r2',
    'mdf_p_value',
    'mnf_slope_hz_per_s',
    'mnf_r2',
    'mnf_p_value',
  ];
  const rows = [header.join(',')];
  for (const ch of result.channels) {
    rows.push(
      [
        ch.index,
        ch.name,
        ch.status,
        fmtNum(ch.qc.baselineRms, 4),
        fmtNum(ch.summary.peakRms, 4),
        fmtNum(ch.summary.rmsWhole, 4),
        fmtNum(ch.qc.snrDb, 3),
        fmtNum(ch.qc.dropoutPct, 3),
        fmtNum(ch.qc.lineNoise50Ratio, 3),
        fmtNum(ch.qc.lineNoise60Ratio, 3),
        fmtNum(ch.summary.wholeMdfHz, 4),
        fmtNum(ch.summary.wholeMnfHz, 4),
        ch.summary.burstCount,
        fmtNum(ch.summary.totalActiveSec, 4),
        fmtNum(ch.summary.activeDutyPct, 2),
        ch.fatigue.status,
        ch.fatigue.windowCount,
        fmtNum(ch.fatigue.mdf?.slopePerSec, 6),
        fmtNum(ch.fatigue.mdf?.r2, 5),
        fmtNum(ch.fatigue.mdf?.pValue, 6),
        fmtNum(ch.fatigue.mnf?.slopePerSec, 6),
        fmtNum(ch.fatigue.mnf?.r2, 5),
        fmtNum(ch.fatigue.mnf?.pValue, 6),
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return `${rows.join('\n')}\n`;
}

export function buildBurstsCsv(result) {
  const unit = result.metadata.outputUnit;
  const header = [
    'channel_index',
    'channel_name',
    'burst_index',
    'onset_sample',
    'offset_sample',
    'onset_sec',
    'offset_sec',
    'duration_sec',
    `mean_rms_${unit}`,
    `peak_rms_${unit}`,
    `iemg_${unit}_s`,
    'mdf_hz',
    'mnf_hz',
  ];
  const rows = [header.join(',')];
  for (const ch of result.channels) {
    for (const b of ch.bursts) {
      rows.push(
        [
          ch.index,
          ch.name,
          b.burstIndex,
          b.onsetSample,
          b.offsetSample,
          fmtNum(b.onsetSec, 4),
          fmtNum(b.offsetSec, 4),
          fmtNum(b.durationSec, 4),
          fmtNum(b.meanRms, 4),
          fmtNum(b.peakRms, 4),
          fmtNum(b.iEmg, 4),
          fmtNum(b.mdfHz, 4),
          fmtNum(b.mnfHz, 4),
        ]
          .map(csvEscape)
          .join(','),
      );
    }
  }
  return `${rows.join('\n')}\n`;
}

export function buildFatigueCsv(result) {
  const unit = result.metadata.outputUnit;
  const header = [
    'channel_index',
    'channel_name',
    'window_start_sec',
    'window_end_sec',
    'window_center_sec',
    'elapsed_sec',
    `rms_${unit}`,
    'mdf_hz',
    'mnf_hz',
    'total_power',
  ];
  const rows = [header.join(',')];
  for (const ch of result.channels) {
    for (const w of ch.fatigue.windows) {
      rows.push(
        [
          ch.index,
          ch.name,
          fmtNum(w.startSec, 4),
          fmtNum(w.endSec, 4),
          fmtNum(w.centerSec, 4),
          fmtNum(w.elapsedSec, 4),
          fmtNum(w.rms, 4),
          fmtNum(w.mdfHz, 4),
          fmtNum(w.mnfHz, 4),
          fmtNum(w.totalPower, 6),
        ]
          .map(csvEscape)
          .join(','),
      );
    }
  }
  return `${rows.join('\n')}\n`;
}

export function buildEnvelopesCsv(result, maxRows = 4000) {
  const n = result.metadata.nSamples;
  const fs = result.metadata.sampleRateHz;
  const timeOriginSec = result.metadata.timeOriginSec ?? 0;
  const stride = Math.max(1, Math.ceil(n / maxRows));
  const effectiveDt = stride / fs;
  const timeDigits = effectiveDt < 1e-4 ? 6 : effectiveDt < 1e-3 ? 5 : 4;
  const unit = result.channels[0]?.summary.envelopeUnit ?? result.metadata.outputUnit;
  const header = [
    'time_sec',
    ...result.channels.map((ch) => `${ch.name} (${unit})`),
  ];
  const rows = [header.map(csvEscape).join(',')];
  for (let i = 0; i < n; i += stride) {
    const vals = [fmtNum(timeOriginSec + i / fs, timeDigits)];
    for (const ch of result.channels) {
      vals.push(fmtNum(ch.series.activeEnvelope[i], 4));
    }
    rows.push(vals.join(','));
  }
  return `${rows.join('\n')}\n`;
}

export function buildSummaryJson(result) {
  return {
    metadata: result.metadata,
    parameters: result.parameters,
    channels: result.channels.map((ch) => ({
      index: ch.index,
      name: ch.name,
      status: ch.status,
      warnings: ch.warnings,
      qc: ch.qc,
      baseline: ch.baseline,
      summary: ch.summary,
      bursts: ch.bursts,
      fatigue: ch.fatigue,
    })),
  };
}

export {
  biquadFiltfilt,
  chooseWelchNperseg,
  computeBandSpectralMetrics,
  computeHilbertEnvelope,
  computeLineNoiseRatio,
  computeMovingRms,
  computeRectifiedLowpass,
  designButterworthBandpass,
  designIirNotch,
  detectDropoutMask,
  detectTkeoBursts,
  normalizeEnvelope,
  parseEmgInput,
  parseHeaderVoltageUnit,
  selectBaselineWindow,
  sosfiltfilt,
  trackSpectralFatigue,
  UNIT_SCALES,
  welchPsd,
};
