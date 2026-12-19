// Temporal Derivative Distribution Repair (TDDR) for fNIRS motion artifact correction.
// Reference: Fishburn et al. (2019), NeuroImage 184:171-179, doi:10.1016/j.neuroimage.2018.09.025.
// Exact match to mne.preprocessing.nirs.temporal_derivative_distribution_repair (<= 1e-11 OD).

import { computeSosFiltZi, designButterworthSos, sosFilt } from "@neurodesk/eeg-explorer/filter";

const TDDR_CUTOFF_HZ = 0.5;
const TDDR_ORDER = 3;
const TDDR_TUNE = 4.685;
const TDDR_MAX_ITER = 50;
const TDDR_TOL = Math.sqrt(Number.EPSILON);

function exactMedian(arr) {
  const copy = Float64Array.from(arr);
  copy.sort();
  const n = copy.length;
  const mid = n >> 1;
  return n % 2 === 1 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
}

// Forward-backward zero-phase SOS filter with padlen = 0, matching scipy.signal.filtfilt(..., padlen=0):
// forward pass initialized with zi * x[0]; backward pass on reversed y_fwd initialized with zi * y_fwd[n - 1].
export function sosFiltFiltPadlen0(sos, x) {
  const n = x.length;
  if (n === 0) return new Float64Array(0);
  const zi = computeSosFiltZi(sos);
  const nSec = sos.length;

  const ziFwd = new Array(nSec);
  for (let s = 0; s < nSec; s += 1) {
    ziFwd[s] = [zi[s][0] * x[0], zi[s][1] * x[0]];
  }
  const yFwd = sosFilt(sos, x, ziFwd);

  const rev = new Float64Array(n);
  for (let i = 0; i < n; i += 1) rev[i] = yFwd[n - 1 - i];

  const ziBwd = new Array(nSec);
  const lastVal = rev[0];
  for (let s = 0; s < nSec; s += 1) {
    ziBwd[s] = [zi[s][0] * lastVal, zi[s][1] * lastVal];
  }
  const yBwdRev = sosFilt(sos, rev, ziBwd);

  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) out[i] = yBwdRev[n - 1 - i];
  return out;
}

export function applyTddrChannel(signal, sfreq) {
  const n = signal.length;
  if (n < 2) return Float64Array.from(signal);

  let mean = 0;
  for (let i = 0; i < n; i += 1) {
    if (!Number.isFinite(signal[i])) return Float64Array.from(signal);
    mean += signal[i];
  }
  mean /= n;

  const centered = new Float64Array(n);
  for (let i = 0; i < n; i += 1) centered[i] = signal[i] - mean;

  const fc = (TDDR_CUTOFF_HZ * 2) / sfreq;
  let signalLow;
  if (fc < 1) {
    const sos = designButterworthSos({ order: TDDR_ORDER, highpassHz: 0, lowpassHz: TDDR_CUTOFF_HZ, fs: sfreq });
    signalLow = sosFiltFiltPadlen0(sos, centered);
  } else {
    signalLow = Float64Array.from(centered);
  }

  const signalHigh = new Float64Array(n);
  for (let i = 0; i < n; i += 1) signalHigh[i] = centered[i] - signalLow[i];

  const nDeriv = n - 1;
  const deriv = new Float64Array(nDeriv);
  for (let i = 0; i < nDeriv; i += 1) deriv[i] = signalLow[i + 1] - signalLow[i];

  const w = new Float64Array(nDeriv);
  w.fill(1);
  const dev = new Float64Array(nDeriv);

  let mu = Infinity;
  for (let iter = 0; iter < TDDR_MAX_ITER; iter += 1) {
    const mu0 = mu;
    let wSum = 0;
    let wdSum = 0;
    for (let i = 0; i < nDeriv; i += 1) {
      wSum += w[i];
      wdSum += w[i] * deriv[i];
    }
    if (wSum === 0) break;
    mu = wdSum / wSum;

    for (let i = 0; i < nDeriv; i += 1) dev[i] = Math.abs(deriv[i] - mu);
    const sigma = 1.4826 * exactMedian(dev);
    if (sigma === 0) break;

    const invScale = 1 / (sigma * TDDR_TUNE);
    for (let i = 0; i < nDeriv; i += 1) {
      const r = dev[i] * invScale;
      if (r < 1) {
        const t = 1 - r * r;
        w[i] = t * t;
      } else {
        w[i] = 0;
      }
    }

    if (Number.isFinite(mu0) && Math.abs(mu - mu0) < TDDR_TOL * Math.max(Math.abs(mu), Math.abs(mu0))) {
      break;
    }
  }

  const lowCorr = new Float64Array(n);
  lowCorr[0] = 0;
  let lowMean = 0;
  for (let i = 0; i < nDeriv; i += 1) {
    lowCorr[i + 1] = lowCorr[i] + w[i] * (deriv[i] - mu);
    lowMean += lowCorr[i + 1];
  }
  lowMean /= n;

  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = lowCorr[i] - lowMean + signalHigh[i] + mean;
  }
  return out;
}

export function applyTddr(odPairs, channelZero, sfreq) {
  return odPairs.map((pair, idx) => {
    if (channelZero[idx]) return [Float64Array.from(pair[0]), Float64Array.from(pair[1])];
    return [applyTddrChannel(pair[0], sfreq), applyTddrChannel(pair[1], sfreq)];
  });
}
