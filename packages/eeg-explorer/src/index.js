// Public entry point for @neurodesk/eeg-explorer:
// Binary EDF/EDF+/BDF/BDF+ parsing, zero-phase Butterworth + notch sosfiltfilt,
// pre-CAR channel QC, re-referencing (CAR / none / linked mastoids / Cz),
// Welch PSD & band power & interior-peak IAF, STFT spectrogram, and Perrin spherical spline topomaps.

import { parseEdf, parseEdfHeader, parseTalBytes, MAX_INFLATED_BYTES, MAX_DECODED_SAMPLES } from './edf.js';
import {
  classifyChannels,
  diskToSphere,
  getElectrodeCoords,
  HEAD_RADIUS_NORM,
  listStandardElectrodes,
  MAX_THETA_DEG,
  parseVoltageScaleToUv,
  sphereToDisk,
} from './montage.js';
import {
  computeSosFiltZi,
  defaultSosPadlen,
  designButterworthSos,
  designEegFilterCascade,
  designNotchSection,
  sosFilt,
  sosFiltFilt,
} from './filter.js';
import {
  CANONICAL_BANDS,
  computeBandMetrics,
  computeSpectrogram,
  integrateBandExact,
  meanBandDensity,
  periodicHannWindow,
  TOTAL_POWER_RANGE_HZ,
  welchPsd,
} from './spectral.js';
import { computeRawDigitalQc, computeRawLineNoiseRatio, evaluateChannelQc } from './qc.js';
import {
  buildTopomapGrid,
  colormapRgb,
  evalSphericalSpline,
  fitSphericalSpline,
  perrinKernel,
  renderPsdSvg,
  renderTopomapSvg,
  SPLINE_LAMBDA,
} from './topomap.js';

export {
  CANONICAL_BANDS,
  HEAD_RADIUS_NORM,
  MAX_DECODED_SAMPLES,
  MAX_INFLATED_BYTES,
  MAX_THETA_DEG,
  SPLINE_LAMBDA,
  TOTAL_POWER_RANGE_HZ,
  buildTopomapGrid,
  classifyChannels,
  colormapRgb,
  computeBandMetrics,
  computeRawDigitalQc,
  computeRawLineNoiseRatio,
  computeSosFiltZi,
  computeSpectrogram,
  defaultSosPadlen,
  designButterworthSos,
  designEegFilterCascade,
  designNotchSection,
  diskToSphere,
  evalSphericalSpline,
  evaluateChannelQc,
  fitSphericalSpline,
  getElectrodeCoords,
  integrateBandExact,
  listStandardElectrodes,
  meanBandDensity,
  parseEdf,
  parseEdfHeader,
  parseTalBytes,
  parseVoltageScaleToUv,
  periodicHannWindow,
  perrinKernel,
  renderPsdSvg,
  renderTopomapSvg,
  sosFilt,
  sosFiltFilt,
  sphereToDisk,
  welchPsd,
};

export const REFERENCE_MODES = Object.freeze(['car', 'none', 'linked_mastoids', 'cz']);

function medianOf(arr) {
  if (!arr.length) return null;
  const s = Float64Array.from(arr).sort();
  const mid = s.length >> 1;
  return s.length & 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function chooseDefaultSpectrogramChannel(channelResults) {
  const good = channelResults.filter((c) => c.qc.status === 'good');
  const pool = good.length > 0 ? good : channelResults;
  for (const preferred of ['Oz', 'O1', 'O2', 'POz', 'Pz']) {
    const match = pool.find((c) => c.canonicalName === preferred);
    if (match) return match.eegIndex;
  }
  let best = pool[0];
  let bestAlpha = -Infinity;
  for (const c of pool) {
    const a = c.metrics.bands.alpha.relPct ?? -Infinity;
    if (a > bestAlpha) {
      bestAlpha = a;
      best = c;
    }
  }
  return best.eegIndex;
}

/**
 * Full quantitative EEG analysis pipeline on an EDF / EDF+ / BDF / BDF+ buffer.
 * Strict order:
 *   1. Parse header & selected contiguous window (privacy-safe: patient/recording IDs omitted).
 *   2. Raw digital QC + raw pre-filter pre-notch line-noise ratio.
 *   3. Single combined zero-phase Butterworth + notch sosfiltfilt pass in Float64.
 *   4. Post-filter, pre-CAR QC (freezes good/bad channel labels before CAR).
 *   5. Re-reference (CAR over good monopolar EEG channels, none, linked_mastoids, or cz).
 *   6. Welch PSD, exact fractional-edge band power, interior-peak IAF & CoG, SEF95.
 *   7. STFT spectrogram on selected channel.
 *   8. Perrin spherical spline scalp topomaps (relative band power %, >= 4 good 10-10 electrodes).
 */
export function analyzeEegRecording(
  buffer,
  {
    reference = 'car',
    highpassHz = 0.5,
    lowpassHz = 70,
    notchHz = 50,
    notchQ = 30,
    notchHarmonics = true,
    filterOrder = 4,
    welchWindowSec = 2.0,
    welchOverlapPct = 50,
    excludeBadFromCar = true,
    startSec = 0,
    durationSec = 0,
    spectrogramChannel = 'auto',
    topomapGridSize = 96,
  } = {},
) {
  if (!REFERENCE_MODES.includes(reference)) {
    throw new Error(`Unsupported reference mode "${reference}". Choose: ${REFERENCE_MODES.join(', ')}.`);
  }
  if (!Number.isFinite(welchWindowSec) || welchWindowSec < 0.5 || welchWindowSec > 10) {
    throw new Error(`Welch window must be between 0.5 and 10 seconds (got ${welchWindowSec}).`);
  }
  if (!Number.isFinite(welchOverlapPct) || welchOverlapPct < 0 || welchOverlapPct > 75) {
    throw new Error(`Welch overlap must be between 0% and 75% (got ${welchOverlapPct}).`);
  }

  const parsed = parseEdf(buffer, { startSec, durationSec });
  const { sampleRateHz: fs, nSamples, eegChannels, eegSignals: rawPhysical, eegRawDigital } = parsed;
  const warnings = [...parsed.warnings];
  const nCh = eegChannels.length;

  // Validate requested spatial reference before running expensive filtering.
  const monopolarIndices = [];
  for (let c = 0; c < nCh; c++) {
    if (!eegChannels[c].isBipolar) monopolarIndices.push(c);
  }
  let mastoidLeftIdx;
  let mastoidRightIdx;
  let czIdx;
  if (reference === 'car' && monopolarIndices.length < 2) {
    const bipolarCount = nCh - monopolarIndices.length;
    throw new Error(
      `Common Average Reference requires at least 2 monopolar EEG channels (found ${monopolarIndices.length}; ${bipolarCount} bipolar). Choose "As recorded" instead.`,
    );
  }
  if (reference === 'linked_mastoids') {
    const findSite = (names) =>
      monopolarIndices.find((c) => eegChannels[c].canonicalName && names.includes(eegChannels[c].canonicalName));
    mastoidLeftIdx = findSite(['M1', 'A1', 'TP9']);
    mastoidRightIdx = findSite(['M2', 'A2', 'TP10']);
    if (mastoidLeftIdx === undefined || mastoidRightIdx === undefined) {
      throw new Error(
        'Linked-mastoids reference requires left and right mastoid/earlobe channels (M1/M2, A1/A2, or TP9/TP10), which are absent in this recording. Choose "Common average (CAR)" or "As recorded" instead.',
      );
    }
  }
  if (reference === 'cz') {
    czIdx = monopolarIndices.find((c) => eegChannels[c].canonicalName === 'Cz');
    if (czIdx === undefined) {
      throw new Error(
        'Cz reference requested, but no Cz channel was found in this recording. Choose "Common average (CAR)" or "As recorded" instead.',
      );
    }
  }

  // Clamp lowpass cleanly if recording has low sampling rate (e.g., 100-128 Hz clinical EDF)
  let effLowpass = lowpassHz;
  const nyq = 0.5 * fs;
  if (effLowpass > 0 && effLowpass >= nyq) {
    const clamped = Math.max(highpassHz + 1, Math.floor((nyq * 0.9) * 2) / 2);
    warnings.push(
      `Low-pass cutoff (${effLowpass} Hz) exceeded Nyquist (${nyq.toFixed(1)} Hz) and was clamped to ${clamped} Hz.`,
    );
    effLowpass = clamped;
  }

  // 1. Design unified Butterworth + notch SOS cascade
  const filterDesign = designEegFilterCascade({
    order: filterOrder,
    highpassHz,
    lowpassHz: effLowpass,
    notchHz,
    notchQ,
    notchHarmonics,
    fs,
  });
  warnings.push(...filterDesign.warnings);

  // Compute reflection padlen: at least SciPy default padlen, extended up to ~3 highpass cycles
  // (capped at nSamples - 1) so high BioSemi DC offsets (~20 mV) do not leave edge transients.
  const defPad = defaultSosPadlen(filterDesign.sos);
  const desiredPad =
    filterDesign.sos.length > 0
      ? Math.min(
          nSamples - 1,
          Math.max(defPad, highpassHz > 0 ? Math.round((3 * fs) / Math.max(highpassHz, 0.5)) : defPad),
        )
      : 0;
  if (filterDesign.sos.length > 0 && nSamples <= defPad) {
    throw new Error(
      `Recording window (${nSamples} samples, ${(nSamples / fs).toFixed(2)} s) is too short for filter padding (${defPad} samples).`,
    );
  }

  // 2. Apply single zero-phase sosfiltfilt pass per EEG channel
  const filteredSignals = new Array(nCh);
  for (let c = 0; c < nCh; c++) {
    filteredSignals[c] =
      filterDesign.sos.length > 0
        ? sosFiltFilt(filterDesign.sos, rawPhysical[c], { padlen: desiredPad })
        : Float64Array.from(rawPhysical[c]);
  }

  // 3. Evaluate channel QC BEFORE re-referencing (freezes good/bad flags)
  const qcList = evaluateChannelQc({
    rawDigitalList: eegRawDigital,
    rawPhysicalList: rawPhysical,
    filteredList: filteredSignals,
    channelMetas: eegChannels,
    fs,
    lineFreqHz: notchHz > 0 ? notchHz : 50,
    windowStartSec: parsed.windowStartSec,
  });

  const nonFiniteChannels = qcList
    .map((q, idx) => (q.isNonFinite ? eegChannels[idx].displayLabel : null))
    .filter(Boolean);
  if (nonFiniteChannels.length > 0) {
    throw new Error(
      `Non-finite values detected after filtering on channel(s): ${nonFiniteChannels.slice(0, 6).join(', ')}.`,
    );
  }

  const flatFlaggedWithInterval = qcList
    .map((q, idx) =>
      q.isFlat && q.longestFlatIntervalSec
        ? `${eegChannels[idx].displayLabel} (${q.longestFlatIntervalSec[0].toFixed(2)}–${q.longestFlatIntervalSec[1].toFixed(2)} s, ${(q.flatRunFraction * 100).toFixed(1)}%)`
        : null,
    )
    .filter(Boolean);
  if (flatFlaggedWithInterval.length > 0) {
    const shown = flatFlaggedWithInterval.slice(0, 4).join(', ');
    const more = flatFlaggedWithInterval.length > 4 ? ` and ${flatFlaggedWithInterval.length - 4} more` : '';
    warnings.push(`Flatline QC flagged ${flatFlaggedWithInterval.length} channel(s): ${shown}${more}.`);
  }

  const briefFlatUnflagged = qcList
    .map((q, idx) =>
      !q.isFlat && q.longestFlatIntervalSec
        ? `${eegChannels[idx].displayLabel} (${q.longestFlatIntervalSec[0].toFixed(2)}–${q.longestFlatIntervalSec[1].toFixed(2)} s, ${(q.flatRunFraction * 100).toFixed(2)}%)`
        : null,
    )
    .filter(Boolean);
  if (briefFlatUnflagged.length > 0) {
    const shown = briefFlatUnflagged.slice(0, 4).join(', ');
    const more = briefFlatUnflagged.length > 4 ? ` and ${briefFlatUnflagged.length - 4} more` : '';
    warnings.push(
      `Brief flat segment(s) below the 5% QC threshold on ${briefFlatUnflagged.length} channel(s): ${shown}${more}.`,
    );
  }

  // 4. Re-reference
  const refSignals = new Array(nCh);
  let referenceChannelsUsed = [];
  const zeroedRefIndices = new Set();

  if (reference === 'none') {
    for (let c = 0; c < nCh; c++) refSignals[c] = filteredSignals[c];
  } else if (reference === 'car') {
    let pool = monopolarIndices.filter((c) => !excludeBadFromCar || qcList[c].status === 'good');
    // When >= 4 recognized 10-10 scalp channels are available, keep unrecognized labels out of CAR
    // so auxiliary or unlabeled electrodes cannot bias the spatial average.
    const recognizedPool = pool.filter((c) => eegChannels[c].canonicalName !== null);
    if (recognizedPool.length >= 4 && recognizedPool.length < pool.length) {
      const excluded = pool
        .filter((c) => eegChannels[c].canonicalName === null)
        .map((c) => eegChannels[c].displayLabel);
      warnings.push(
        `Excluded ${excluded.length} unrecognized channel(s) (${excluded.slice(0, 6).join(', ')}) from the CAR pool.`,
      );
      pool = recognizedPool;
    }
    if (pool.length < 2) {
      warnings.push('Fewer than 2 good monopolar EEG channels remained for CAR; fell back to all monopolar EEG channels.');
      pool = monopolarIndices;
    }
    if (pool.length < 8) {
      warnings.push(`Common Average Reference computed over only ${pool.length} monopolar channels (spatial bias possible below ~8 channels).`);
    }
    const meanTrace = new Float64Array(nSamples);
    const invK = 1 / pool.length;
    for (const c of pool) {
      const s = filteredSignals[c];
      for (let i = 0; i < nSamples; i++) meanTrace[i] += s[i] * invK;
    }
    for (let c = 0; c < nCh; c++) {
      if (eegChannels[c].isBipolar) {
        refSignals[c] = filteredSignals[c];
      } else {
        const out = new Float64Array(nSamples);
        const s = filteredSignals[c];
        for (let i = 0; i < nSamples; i++) out[i] = s[i] - meanTrace[i];
        refSignals[c] = out;
      }
    }
    referenceChannelsUsed = pool.map((c) => eegChannels[c].displayLabel);
  } else if (reference === 'linked_mastoids') {
    const left = mastoidLeftIdx;
    const right = mastoidRightIdx;
    const badRefs = [left, right].filter((idx) => qcList[idx].status !== 'good');
    if (badRefs.length > 0) {
      const detail = badRefs
        .map((idx) => `${eegChannels[idx].displayLabel} (${qcList[idx].flags.join(', ')})`)
        .join(', ');
      warnings.push(`Linked-mastoids reference includes channel(s) flagged bad by QC: ${detail}.`);
    }
    const sL = filteredSignals[left];
    const sR = filteredSignals[right];
    for (let c = 0; c < nCh; c++) {
      if (eegChannels[c].isBipolar) {
        refSignals[c] = filteredSignals[c];
      } else {
        const out = new Float64Array(nSamples);
        const s = filteredSignals[c];
        for (let i = 0; i < nSamples; i++) out[i] = s[i] - 0.5 * (sL[i] + sR[i]);
        refSignals[c] = out;
      }
    }
    referenceChannelsUsed = [eegChannels[left].displayLabel, eegChannels[right].displayLabel];
  } else if (reference === 'cz') {
    if (qcList[czIdx].status !== 'good') {
      warnings.push(
        `Cz reference channel (${eegChannels[czIdx].displayLabel}) was flagged bad by QC (${qcList[czIdx].flags.join(', ')}).`,
      );
    }
    const sCz = filteredSignals[czIdx];
    for (let c = 0; c < nCh; c++) {
      if (eegChannels[c].isBipolar) {
        refSignals[c] = filteredSignals[c];
      } else {
        const out = new Float64Array(nSamples);
        const s = filteredSignals[c];
        for (let i = 0; i < nSamples; i++) out[i] = s[i] - sCz[i];
        refSignals[c] = out;
      }
    }
    zeroedRefIndices.add(czIdx);
    referenceChannelsUsed = [eegChannels[czIdx].displayLabel];
  }

  // 5. Welch PSD & canonical band power across all EEG channels
  const nperseg = Math.max(16, Math.min(nSamples, Math.round(fs * welchWindowSec)));
  const noverlap = Math.min(nperseg - 1, Math.floor((nperseg * welchOverlapPct) / 100));
  if (nperseg < Math.round(fs * welchWindowSec)) {
    warnings.push(
      `Welch window clamped from ${welchWindowSec} s to ${(nperseg / fs).toFixed(2)} s to fit the recording window.`,
    );
  }

  let freqsHz = null;
  let welchMeta = null;
  const channelResults = new Array(nCh);

  for (let c = 0; c < nCh; c++) {
    const w = welchPsd(refSignals[c], fs, { nperseg, noverlap });
    if (!freqsHz) {
      freqsHz = w.freqsHz;
      welchMeta = { nperseg: w.nperseg, noverlap: w.noverlap, nSegments: w.nSegments, dfHz: w.dfHz };
    }
    const metrics = computeBandMetrics(w.freqsHz, w.psd, { highpassHz, lowpassHz: effLowpass });
    channelResults[c] = {
      eegIndex: c,
      rawIndex: eegChannels[c].index,
      label: eegChannels[c].displayLabel,
      canonicalName: eegChannels[c].canonicalName,
      isBipolar: eegChannels[c].isBipolar,
      isZeroedReference: zeroedRefIndices.has(c),
      coords: eegChannels[c].coords,
      qc: qcList[c],
      psd: w.psd,
      metrics,
    };
  }

  // Grand median PSD & whole-scalp summaries across good non-zeroed channels
  // (excluding identically-zeroed single-channel references such as Cz).
  const goodChAll = channelResults.filter((c) => c.qc.status === 'good');
  const goodCh = goodChAll.filter((c) => !c.isZeroedReference);
  const nonZeroCh = channelResults.filter((c) => !c.isZeroedReference);
  const summaryPool = goodCh.length > 0 ? goodCh : nonZeroCh.length > 0 ? nonZeroCh : channelResults;
  if (goodChAll.length === 0) {
    warnings.push(
      'No EEG channels passed quality control; summary metrics are computed from flagged channels and scalp topomaps are unavailable.',
    );
  }
  const medianPsd = new Float64Array(freqsHz.length);
  const tmpBin = new Float64Array(summaryPool.length);
  for (let k = 0; k < freqsHz.length; k++) {
    for (let i = 0; i < summaryPool.length; i++) tmpBin[i] = summaryPool[i].psd[k];
    tmpBin.sort();
    const mid = tmpBin.length >> 1;
    medianPsd[k] = tmpBin.length & 1 ? tmpBin[mid] : 0.5 * (tmpBin[mid - 1] + tmpBin[mid]);
  }

  // Whole-scalp summary medians across summaryPool
  const bandSummary = {};
  for (const band of CANONICAL_BANDS) {
    const absVals = summaryPool.map((c) => c.metrics.bands[band.id].absUv2).filter((v) => v !== null);
    const relVals = summaryPool.map((c) => c.metrics.bands[band.id].relPct).filter((v) => v !== null);
    bandSummary[band.id] = {
      absMedianUv2: medianOf(absVals),
      relMedianPct: medianOf(relVals),
    };
  }
  const iafPeakVals = summaryPool.map((c) => c.metrics.iafPeakHz).filter((v) => v !== null);
  const iafCogVals = summaryPool.map((c) => c.metrics.iafCogHz).filter((v) => v !== null);
  const rmsVals = summaryPool.map((c) => c.qc.rmsUv).filter((v) => v !== null && Number.isFinite(v));

  // 6. Select channel for STFT spectrogram
  let specIdx = -1;
  if (spectrogramChannel && spectrogramChannel !== 'auto') {
    specIdx = channelResults.findIndex(
      (c) =>
        c.label.toLowerCase() === spectrogramChannel.toLowerCase() ||
        (c.canonicalName && c.canonicalName.toLowerCase() === spectrogramChannel.toLowerCase()),
    );
    if (specIdx < 0) {
      const fallbackIdx = chooseDefaultSpectrogramChannel(summaryPool.length > 0 ? summaryPool : channelResults);
      const fallback = channelResults[fallbackIdx] ?? channelResults[0];
      specIdx = fallback.eegIndex;
      warnings.push(
        `Requested spectrogram channel "${spectrogramChannel}" was not found; defaulted to ${fallback.label}.`,
      );
    }
  } else {
    const poolForSpec = summaryPool.length > 0 ? summaryPool : channelResults;
    specIdx = chooseDefaultSpectrogramChannel(poolForSpec);
  }
  const spectrogram = computeSpectrogram(refSignals[specIdx], fs, {
    windowSec: Math.min(welchWindowSec, parsed.windowDurationSec),
    maxFreqHz: Math.min(effLowpass > 0 ? effLowpass + 5 : 50, nyq),
    startTimeSec: parsed.windowStartSec,
  });

  // 7. Perrin spherical spline topomaps strictly across GOOD, non-zeroed monopolar 10-10 channels (>= 4 required)
  const topoCh = goodCh.filter((c) => !c.isBipolar && c.coords !== null);
  let topomaps = null;
  if (topoCh.length >= 4) {
    const built = {};
    const skippedBands = [];
    for (const band of CANONICAL_BANDS) {
      const bandCh = topoCh.filter(
        (c) => c.metrics.bands[band.id].relPct !== null && Number.isFinite(c.metrics.bands[band.id].relPct),
      );
      if (bandCh.length >= 4) {
        built[band.id] = buildTopomapGrid(
          bandCh.map((c) => c.coords),
          bandCh.map((c) => c.metrics.bands[band.id].relPct),
          {
            gridSize: topomapGridSize,
            clampMin: 0,
            clampMax: 100,
          },
        );
      } else {
        skippedBands.push(band.id);
      }
    }
    const iafCh = topoCh.filter((c) => c.metrics.iafPeakHz !== null && Number.isFinite(c.metrics.iafPeakHz));
    if (iafCh.length >= 4) {
      built.iaf = buildTopomapGrid(
        iafCh.map((c) => c.coords),
        iafCh.map((c) => c.metrics.iafPeakHz),
        { gridSize: topomapGridSize, clampMin: 8, clampMax: 13 },
      );
    }
    if (Object.keys(built).length > 0) {
      topomaps = built;
      if (skippedBands.length > 0) {
        warnings.push(
          `Skipped scalp topomap for band(s) [${skippedBands.join(', ')}] due to fewer than 4 valid electrode values.`,
        );
      }
    } else {
      warnings.push(
        'Scalp topomap unavailable: fewer than 4 good 10-10 electrodes had valid finite spectral power.',
      );
    }
  } else {
    warnings.push(
      `Scalp topomap unavailable: found ${topoCh.length} recognized good 10-10 electrodes (at least 4 required).`,
    );
  }

  // Build standalone SVG figures
  const topomapSvg = topomaps ? renderTopomapSvg(topomaps, { unitLabel: 'Relative band power (%)' }) : null;
  const psdSvg = renderPsdSvg({
    freqsHz,
    medianPsd,
    selectedPsd: channelResults[specIdx].psd,
    selectedLabel: channelResults[specIdx].label,
    maxFreqHz: Math.min(effLowpass > 0 ? Math.max(45, effLowpass) : 50, nyq),
  });

  // Note if any band was clipped by filter cutoff or Nyquist
  const anyClipped = channelResults[0]?.metrics.clippedBands ?? [];
  if (anyClipped.length > 0) {
    warnings.push(
      `Band power for [${anyClipped.join(', ')}] overlaps filter cutoffs (${highpassHz}–${effLowpass} Hz) or Nyquist (${nyq.toFixed(
        1,
      )} Hz).`,
    );
  }

  return {
    recording: {
      format: parsed.header.format,
      sampleRateHz: fs,
      totalDurationSec: parsed.header.durationSec,
      windowStartSec: parsed.windowStartSec,
      windowEndSec: parsed.windowEndSec,
      windowDurationSec: parsed.windowDurationSec,
      nSamples,
      eegChannelCount: nCh,
      goodChannelCount: goodChAll.length,
      badChannelCount: nCh - goodChAll.length,
      mapped1010Count: topoCh.length,
      nonEegChannelCount: parsed.header.nonEegChannelIndices.length + parsed.header.statusChannelIndices.length,
      annotationCount: parsed.annotations.length,
      discontinuities: parsed.discontinuities,
    },
    preprocessing: {
      reference,
      referenceChannelsUsed,
      highpassHz,
      lowpassHz: effLowpass,
      notchHz,
      appliedNotchFreqs: filterDesign.appliedNotchFreqs,
      filterOrder,
      filterSections: filterDesign.sos.length,
      filterPadlen: desiredPad,
      excludeBadFromCar,
      welch: welchMeta,
    },
    summary: {
      rmsMedianUv: medianOf(rmsVals),
      iafPeakMedianHz: medianOf(iafPeakVals),
      iafPeakChannelCount: iafPeakVals.length,
      iafCogMedianHz: medianOf(iafCogVals),
      bands: bandSummary,
    },
    freqsHz,
    medianPsd,
    channels: channelResults,
    traces: {
      sampleRateHz: fs,
      windowStartSec: parsed.windowStartSec,
      nSamples,
      labels: channelResults.map((c) => c.label),
      filtered: refSignals,
    },
    spectrogram: {
      channelIndex: specIdx,
      channelLabel: channelResults[specIdx].label,
      ...spectrogram,
    },
    topomaps,
    topomapSvg,
    psdSvg,
    annotations: parsed.annotations,
    warnings,
  };
}
