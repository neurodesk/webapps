// Scalp Coupling Index (SCI) channel QC using the MNE cardiac-band adaptation (0.7-1.5 Hz)
// of Pollonini et al. (2014, Neurophotonics 1(2):025001, originally 0.5-2.5 Hz photodetected, 0.75 threshold).
// Filtered with exact SciPy-matched 4th-order zero-phase Butterworth sosfiltfilt.

import { defaultSosPadlen, designButterworthSos, sosFiltFilt } from "@neurodesk/eeg-explorer/filter";

export const SCI_LOW_HZ = 0.7;
export const SCI_HIGH_HZ = 1.5;
export const SCI_FILTER_ORDER = 4;

function pearsonCorrelation(a, b) {
  const n = a.length;
  if (n < 2) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i += 1) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  if (denA <= 0 || denB <= 0) return 0;
  const r = num / Math.sqrt(denA * denB);
  return Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : 0;
}

function isFlatSignal(arr) {
  if (arr.length < 2) return true;
  const first = arr[0];
  for (let i = 1; i < arr.length; i += 1) {
    if (arr[i] !== first) return false;
  }
  return true;
}

export function computeScalpCouplingIndex(
  odPairs,
  channelFinite,
  channelZero,
  sfreq,
  { sciThreshold = 0.7, channelFlat = null } = {}
) {
  const warnings = [];
  const nPairs = odPairs.length;
  const nSamples = nPairs > 0 ? odPairs[0][0].length : 0;
  const sciValues = new Float64Array(nPairs);
  const qcStatus = new Array(nPairs);
  const qcReasons = new Array(nPairs);

  const nyquist = sfreq / 2;
  let sciComputable = nyquist > SCI_HIGH_HZ * 1.03;
  let sos = null;
  if (sciComputable) {
    sos = designButterworthSos({
      order: SCI_FILTER_ORDER,
      highpassHz: SCI_LOW_HZ,
      lowpassHz: SCI_HIGH_HZ,
      fs: sfreq,
    });
    const padlen = defaultSosPadlen(sos);
    if (nSamples <= padlen) {
      sciComputable = false;
      warnings.push(
        `Recording (${nSamples} samples) is too short for 4th-order cardiac-band SCI filtering (needs > ${padlen} samples); SCI skipped.`
      );
    }
  } else {
    warnings.push(
      `Sampling rate (${sfreq.toFixed(2)} Hz) is too low for cardiac-band SCI (${SCI_LOW_HZ}-${SCI_HIGH_HZ} Hz); SCI skipped.`
    );
  }

  for (let p = 0; p < nPairs; p += 1) {
    if (!channelFinite[p]) {
      sciValues[p] = NaN;
      qcStatus[p] = "bad";
      qcReasons[p] = "non_finite";
      continue;
    }
    if (channelZero[p]) {
      sciValues[p] = 0;
      qcStatus[p] = "bad";
      qcReasons[p] = "zero_signal";
      continue;
    }
    if ((channelFlat && channelFlat[p]) || isFlatSignal(odPairs[p][0]) || isFlatSignal(odPairs[p][1])) {
      sciValues[p] = 0;
      qcStatus[p] = "bad";
      qcReasons[p] = "flat_signal";
      continue;
    }
    if (!sciComputable) {
      sciValues[p] = NaN;
      qcStatus[p] = "unchecked";
      qcReasons[p] = "sci_unavailable";
      continue;
    }
    const f1 = sosFiltFilt(sos, odPairs[p][0]);
    const f2 = sosFiltFilt(sos, odPairs[p][1]);
    const r = pearsonCorrelation(f1, f2);
    sciValues[p] = r;
    if (r >= sciThreshold) {
      qcStatus[p] = "good";
      qcReasons[p] = "ok";
    } else {
      qcStatus[p] = "bad";
      qcReasons[p] = "low_sci";
    }
  }

  return { sciValues, qcStatus, qcReasons, sciComputable, warnings };
}
