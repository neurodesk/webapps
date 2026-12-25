/**
 * Sliding-window Welch PSD spectral fatigue tracking (Stulen & De Luca 1981)
 * over a single contiguous active interval, with exact OLS regression and
 * two-sided Student-t p-values matching scipy.stats.linregress.
 */

import { MAX_WINDOW_DROPOUT_FRAC } from './qc.js';
import { chooseWelchNperseg, computeBandSpectralMetrics, welchPsd } from './welch.js';

function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = p[0];
  for (let i = 1; i < p.length; i += 1) {
    x += p[i] / (zm + i);
  }
  const t = zm + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(a, b, x) {
  const maxIter = 200;
  const eps = 3e-15;
  const fpMin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) {
    d = fpMin;
  }
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) {
      d = fpMin;
    }
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) {
      c = fpMin;
    }
    d = 1 / d;
    h *= d * c;

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) {
      d = fpMin;
    }
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) {
      c = fpMin;
    }
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) {
      break;
    }
  }
  return h;
}

/**
 * Regularized incomplete beta function I_x(a, b).
 */
export function regIncompleteBeta(a, b, x) {
  if (x <= 0) {
    return 0;
  }
  if (x >= 1) {
    return 1;
  }
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/**
 * Exact OLS linear regression matching scipy.stats.linregress(x, y).
 */
export function olsRegression(x, y) {
  const n = x.length;
  if (n < 3) {
    return null;
  }
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i += 1) {
    meanX += x[i];
    meanY += y[i];
  }
  meanX /= n;
  meanY /= n;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (!(sxx > 0)) {
    return null;
  }
  if (!(syy > 0)) {
    return {
      slope: 0,
      intercept: meanY,
      slopePctPerMin: 0,
      r: 0,
      r2: 0,
      pValue: 1,
      stderr: 0,
    };
  }

  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  const r = Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy)));
  const r2 = r * r;
  const df = n - 2;
  let pValue;
  let stderr;
  if (Math.abs(r) >= 1) {
    pValue = 0;
    stderr = 0;
  } else {
    const tStat = r * Math.sqrt(df / (1 - r2));
    const xBeta = df / (df + tStat * tStat);
    pValue = regIncompleteBeta(df / 2, 0.5, xBeta);
    stderr = Math.sqrt(((1 - r2) * syy) / (df * sxx));
  }
  const slopePctPerMin = intercept > 0 ? (100 * 60 * slope) / intercept : null;

  return {
    slope,
    intercept,
    slopePctPerMin,
    r,
    r2,
    pValue,
    stderr,
  };
}

function windowDropoutFraction(rawSame, start, end) {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    count += rawSame[i];
  }
  return count / (end - start);
}

/**
 * Track spectral fatigue (MDF, MNF, RMS) over sliding windows strictly within a single
 * contiguous active interval (entire recording if continuousActivity, else longest burst).
 */
export function trackSpectralFatigue(conditioned, dropoutInfo, bursts, baseline, fs, options = {}) {
  const n = conditioned.length;
  const winSec = options.fatigueWindowSec ?? 2.0;
  const stepSec = options.fatigueStepSec ?? 2.0;
  const lowCutHz = options.lowCutHz ?? 20;
  const highCutHz = options.highCutHz ?? 450;
  const timeOriginSec = options.timeOriginSec ?? 0;
  const overlappingWindows = stepSec < winSec - 1e-9;

  if (baseline.status !== 'ok') {
    return {
      status: 'unavailable',
      overlappingWindows,
      segmentStartSec: null,
      segmentEndSec: null,
      segmentSource: null,
      windowCount: 0,
      activeGateRms: null,
      windows: [],
      mdf: null,
      mnf: null,
      rms: null,
      note: 'Fatigue tracking skipped because baseline quality control did not pass.',
    };
  }

  // Select single contiguous active segment: entire recording if continuousActivity, else longest burst
  let segStart = 0;
  let segEnd = n;
  let segmentSource = 'continuous_recording';
  if (!baseline.continuousActivity) {
    if (bursts.length === 0) {
      return {
        status: 'insufficient_active_windows',
        overlappingWindows,
        segmentStartSec: null,
        segmentEndSec: null,
        segmentSource: 'none',
        windowCount: 0,
        activeGateRms: null,
        windows: [],
        mdf: null,
        mnf: null,
        rms: null,
        note: 'No active burst detected for contiguous spectral fatigue tracking.',
      };
    }
    let longest = bursts[0];
    for (let i = 1; i < bursts.length; i += 1) {
      if (bursts[i].offsetSample - bursts[i].onsetSample > longest.offsetSample - longest.onsetSample) {
        longest = bursts[i];
      }
    }
    segStart = longest.onsetSample;
    segEnd = longest.offsetSample;
    segmentSource = `burst_${longest.burstIndex}`;
  }

  const winSamples = Math.round(winSec * fs);
  const stepSamples = Math.round(stepSec * fs);
  if (winSamples < 16 || stepSamples < 1 || segEnd - segStart < winSamples) {
    return {
      status: 'insufficient_active_windows',
      overlappingWindows,
      segmentStartSec: timeOriginSec + segStart / fs,
      segmentEndSec: timeOriginSec + segEnd / fs,
      segmentSource,
      windowCount: 0,
      activeGateRms: null,
      windows: [],
      mdf: null,
      mnf: null,
      rms: null,
      note: 'Contiguous active segment is shorter than one fatigue analysis window.',
    };
  }

  // Scan candidate windows inside the contiguous active segment, excluding dropout-contaminated windows
  const candidates = [];
  let maxWinRms = 0;
  for (let start = segStart; start + winSamples <= segEnd; start += stepSamples) {
    const end = start + winSamples;
    if (windowDropoutFraction(dropoutInfo.mask, start, end) > MAX_WINDOW_DROPOUT_FRAC) {
      continue;
    }
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      sumSq += conditioned[i] * conditioned[i];
    }
    const rms = Math.sqrt(sumSq / winSamples);
    if (rms > maxWinRms) {
      maxWinRms = rms;
    }
    candidates.push({ start, end, rms });
  }

  const activeGateRms = baseline.continuousActivity
    ? 0.25 * maxWinRms
    : Math.max(3 * baseline.baselineRms, 0.25 * maxWinRms);

  const nperseg = chooseWelchNperseg(fs, winSamples);
  const windows = [];
  let firstCenterSec = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (!(cand.rms >= activeGateRms) || !(cand.rms > 0)) {
      continue;
    }
    const sub = conditioned.subarray(cand.start, cand.end);
    const { freqs, psd } = welchPsd(sub, fs, { nperseg, noverlap: Math.floor(nperseg / 2) });
    const spec = computeBandSpectralMetrics(freqs, psd, lowCutHz, highCutHz);
    if (spec.mdfHz === null || spec.mnfHz === null) {
      continue;
    }
    const centerSec = timeOriginSec + (cand.start + winSamples / 2) / fs;
    if (firstCenterSec === null) {
      firstCenterSec = centerSec;
    }
    windows.push({
      startSec: timeOriginSec + cand.start / fs,
      endSec: timeOriginSec + cand.end / fs,
      centerSec,
      elapsedSec: centerSec - firstCenterSec,
      rms: cand.rms,
      mdfHz: spec.mdfHz,
      mnfHz: spec.mnfHz,
      totalPower: spec.totalPower,
    });
  }

  if (windows.length < 4) {
    return {
      status: 'insufficient_active_windows',
      overlappingWindows,
      segmentStartSec: timeOriginSec + segStart / fs,
      segmentEndSec: timeOriginSec + segEnd / fs,
      segmentSource,
      windowCount: windows.length,
      activeGateRms,
      windows,
      mdf: null,
      mnf: null,
      rms: null,
      note: `Only ${windows.length} active window(s) in the longest contiguous contraction (minimum 4 required for linear fatigue regression).`,
    };
  }

  const xs = windows.map((w) => w.elapsedSec);
  const mdfFit = olsRegression(xs, windows.map((w) => w.mdfHz));
  const mnfFit = olsRegression(xs, windows.map((w) => w.mnfHz));
  const rmsFit = olsRegression(xs, windows.map((w) => w.rms));

  const formatFit = (fit, firstVal, lastVal) =>
    fit
      ? {
          startValue: firstVal,
          endValue: lastVal,
          slopePerSec: fit.slope,
          slopePctPerMin: fit.slopePctPerMin,
          intercept: fit.intercept,
          r2: fit.r2,
          pValue: fit.pValue,
          pValueNominal: overlappingWindows,
        }
      : null;

  const notes = [
    'Spectral fatigue slopes are most specific during constant-force isometric contractions; dynamic tasks can also shift MDF/MNF via force and muscle-length changes (Merletti & Cerone 2020).',
  ];
  if (overlappingWindows) {
    notes.push(
      'Overlapping windows violate OLS error independence; reported p-values are nominal and uncorrected for autocorrelation.',
    );
  }

  return {
    status: 'ok',
    overlappingWindows,
    segmentStartSec: timeOriginSec + segStart / fs,
    segmentEndSec: timeOriginSec + segEnd / fs,
    segmentSource,
    windowCount: windows.length,
    activeGateRms,
    windows,
    mdf: formatFit(mdfFit, windows[0].mdfHz, windows[windows.length - 1].mdfHz),
    mnf: formatFit(mnfFit, windows[0].mnfHz, windows[windows.length - 1].mnfHz),
    rms: formatFit(rmsFit, windows[0].rms, windows[windows.length - 1].rms),
    note: notes.join(' '),
  };
}
