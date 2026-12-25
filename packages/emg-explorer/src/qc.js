/**
 * Surface EMG telemetry quality control:
 * - Wireless packet dropout / flatline detection (runs of >= 20 consecutive identical samples)
 * - Dropout-safe automatic quiet baseline window selection with continuous-activity detection
 * - Explicit user-window baseline extraction
 */

export const DROPOUT_MIN_RUN = 20;
export const MAX_WINDOW_DROPOUT_FRAC = 0.05;

/**
 * Detect flatline / wireless packet dropout runs (>= minRun consecutive identical samples).
 */
export function detectDropoutMask(raw, minRun = DROPOUT_MIN_RUN) {
  const n = raw.length;
  const mask = new Uint8Array(n);
  const rawSame = new Uint8Array(n);
  const runs = [];

  let i = 0;
  let dropoutSamples = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && raw[j] === raw[i]) {
      rawSame[j] = 1;
      j += 1;
    }
    const runLen = j - i;
    if (runLen >= minRun) {
      for (let k = i; k < j; k += 1) {
        mask[k] = 1;
      }
      dropoutSamples += runLen;
      runs.push({ startSample: i, endSample: j, length: runLen, value: raw[i] });
    }
    i = j;
  }

  return {
    mask,
    rawSame,
    runs,
    dropoutSamples,
    dropoutPct: n > 0 ? (100 * dropoutSamples) / n : 0,
  };
}

function windowRms(x, start, end) {
  let sumSq = 0;
  for (let i = start; i < end; i += 1) {
    sumSq += x[i] * x[i];
  }
  return Math.sqrt(sumSq / (end - start));
}

function windowFraction(flags, start, end) {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    count += flags[i];
  }
  return count / (end - start);
}

/**
 * Select quiet baseline window for TKEO thresholding and SNR estimation.
 */
export function selectBaselineWindow(conditioned, dropoutInfo, envRms, fs, options = {}) {
  const n = conditioned.length;
  const durationSec = n / fs;
  const mode = options.baselineMode ?? 'auto';
  const timeOriginSec = options.timeOriginSec ?? 0;
  const warnings = [];

  if (durationSec < 0.25) {
    return {
      status: 'too_short',
      mode,
      startSample: 0,
      endSample: n,
      startSec: timeOriginSec,
      endSec: timeOriginSec + durationSec,
      baselineRms: null,
      continuousActivity: false,
      warnings: ['Recording shorter than 0.25 s; burst detection and fatigue tracking skipped.'],
    };
  }

  let peakRms = 0;
  for (let i = 0; i < envRms.length; i += 1) {
    if (envRms[i] > peakRms) {
      peakRms = envRms[i];
    }
  }

  if (mode === 'window') {
    const startSec = options.baselineStartSec;
    const endSec = options.baselineEndSec;
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
      throw new Error('Explicit baseline window requires finite start and end times (s)');
    }
    const maxSec = timeOriginSec + durationSec;
    if (startSec < timeOriginSec - 1e-9 || endSec > maxSec + 1e-9 || endSec - startSec < 0.25 - 1e-9) {
      throw new Error(
        `Baseline window [${startSec}, ${endSec}] s must lie within [${timeOriginSec.toFixed(3)}, ${maxSec.toFixed(3)}] s and span at least 0.25 s`,
      );
    }
    const startSample = Math.max(0, Math.round((startSec - timeOriginSec) * fs));
    const endSample = Math.min(n, Math.round((endSec - timeOriginSec) * fs));
    if (endSample - startSample < 2) {
      throw new Error('Baseline window contains fewer than 2 samples');
    }
    const dropFrac = windowFraction(dropoutInfo.mask, startSample, endSample);
    if (dropFrac > MAX_WINDOW_DROPOUT_FRAC) {
      warnings.push(
        `Selected baseline window contains ${(dropFrac * 100).toFixed(1)}% repeated/dropout samples.`,
      );
    }
    const baseRms = windowRms(conditioned, startSample, endSample);
    if (!(baseRms > 0)) {
      return {
        status: 'dropout_dominated',
        mode,
        startSample,
        endSample,
        startSec: timeOriginSec + startSample / fs,
        endSec: timeOriginSec + endSample / fs,
        baselineRms: 0,
        continuousActivity: false,
        warnings: ['Selected baseline window has zero signal energy.'],
      };
    }
    const continuousActivity = peakRms > 0 && baseRms > 0.5 * peakRms;
    if (continuousActivity) {
      warnings.push(
        'Selected baseline RMS exceeds 50% of peak RMS; treating recording as continuous contraction for fatigue gating.',
      );
    }
    return {
      status: 'ok',
      mode,
      startSample,
      endSample,
      startSec: timeOriginSec + startSample / fs,
      endSec: timeOriginSec + endSample / fs,
      baselineRms: baseRms,
      continuousActivity,
      warnings,
    };
  }

  // Automatic dropout-safe quiet baseline search
  const primaryWinSec = Math.min(1.0, Math.max(0.25, 0.25 * durationSec));
  const candidateConfigs = [
    { winSec: primaryWinSec, stepSec: primaryWinSec >= 0.75 ? 0.25 : 0.1 },
  ];
  if (primaryWinSec > 0.25) {
    candidateConfigs.push({ winSec: 0.25, stepSec: 0.1 });
  }

  let bestRms = Infinity;
  let bestStart = -1;
  let bestEnd = -1;

  for (const cfg of candidateConfigs) {
    const winLen = Math.min(n, Math.max(2, Math.round(cfg.winSec * fs)));
    const step = Math.max(1, Math.round(cfg.stepSec * fs));
    for (let s = 0; s + winLen <= n; s += step) {
      if (windowFraction(dropoutInfo.mask, s, s + winLen) > MAX_WINDOW_DROPOUT_FRAC) {
        continue;
      }
      const r = windowRms(conditioned, s, s + winLen);
      if (r > 0 && r < bestRms) {
        bestRms = r;
        bestStart = s;
        bestEnd = s + winLen;
      }
    }
    if (bestStart >= 0) {
      break;
    }
  }

  if (bestStart < 0) {
    return {
      status: 'dropout_dominated',
      mode,
      startSample: 0,
      endSample: 0,
      startSec: timeOriginSec,
      endSec: timeOriginSec,
      baselineRms: null,
      continuousActivity: false,
      warnings: [
        'No dropout-free baseline window found (>5% flatline across all candidate windows); burst detection skipped.',
      ],
    };
  }

  const continuousActivity = peakRms > 0 && bestRms > 0.5 * peakRms;
  if (continuousActivity) {
    warnings.push(
      'No quiet resting baseline detected (minimum window RMS > 50% of peak RMS); TKEO threshold may be elevated and fatigue gating uses 25% peak RMS.',
    );
  }

  return {
    status: 'ok',
    mode,
    startSample: bestStart,
    endSample: bestEnd,
    startSec: timeOriginSec + bestStart / fs,
    endSec: timeOriginSec + bestEnd / fs,
    baselineRms: bestRms,
    continuousActivity,
    warnings,
  };
}
