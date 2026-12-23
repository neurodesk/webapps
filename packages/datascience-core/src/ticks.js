const REAL_STEPS = [1, 2, 2.5, 5, 10];
const INT_STEPS = [1, 2, 5, 10];
const MAX_TICKS = 32;

function stepLsbExponent(step) {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const [mantissaRaw, expPart] = step.toExponential(3).split('e');
  const exponent = Number(expPart);
  const mantissa = mantissaRaw.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  const dot = mantissa.indexOf('.');
  const fracDigits = dot >= 0 ? mantissa.length - dot - 1 : 0;
  return exponent - fracDigits;
}

function stepDecimals(step) {
  if (!Number.isFinite(step) || step <= 0) return 0;
  return Math.max(0, -stepLsbExponent(step));
}

function snapToStep(value, step) {
  if (!Number.isFinite(value)) return 0;
  if (Number.isFinite(step) && step > 0 && Math.abs(value) <= step * 1e-9) return 0;
  if (Number.isFinite(step) && step >= 1 && Number.isInteger(step) && Math.abs(value - Math.round(value)) <= 1e-9) {
    const rounded = Math.round(value);
    return Object.is(rounded, -0) ? 0 : rounded;
  }
  const decimals = stepDecimals(step);
  if (decimals <= 20 && Math.abs(value) < 1e15) {
    const rounded = Number(value.toFixed(decimals));
    return Object.is(rounded, -0) ? 0 : rounded;
  }
  const rounded = Number(value.toPrecision(15));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Map a value onto [0, 1] across [min, max] without overflowing when
 * max - min exceeds Number.MAX_VALUE (for example [-1e308, 1e308]).
 */
export function projectRatio(value, min, max) {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) return 0.5;
  if (min === max) return 0.5;
  const span = max - min;
  if (Number.isFinite(span) && span !== 0) {
    const diff = value - min;
    if (Number.isFinite(diff)) return diff / span;
  }
  const halfMin = min * 0.5;
  const halfMax = max * 0.5;
  const halfSpan = halfMax - halfMin;
  if (!Number.isFinite(halfSpan) || halfSpan === 0) return 0.5;
  return (value * 0.5 - halfMin) / halfSpan;
}

function niceStep(span, targetCount, integer) {
  const count = Math.max(1, targetCount);
  const raw = span / count;
  if (!Number.isFinite(raw) || raw <= 0) return NaN;
  if (integer && raw <= 1) return 1;
  const exponent = Math.floor(Math.log10(raw));
  const power = 10 ** exponent;
  if (!Number.isFinite(power) || power === 0) return NaN;
  const fraction = raw / power;
  const choices = integer ? INT_STEPS : REAL_STEPS;
  let chosen = choices[choices.length - 1];
  for (let i = 0; i < choices.length - 1; i++) {
    const boundary = Math.sqrt(choices[i] * choices[i + 1]);
    if (fraction <= boundary) {
      chosen = choices[i];
      break;
    }
  }
  const step = chosen * power;
  if (!Number.isFinite(step) || step <= 0) return NaN;
  if (integer) return Math.max(1, Math.round(step));
  return step;
}

function pushUnique(ticks, value) {
  if (!Number.isFinite(value)) return;
  const normalized = Object.is(value, -0) ? 0 : value;
  if (!ticks.length || ticks[ticks.length - 1] !== normalized) {
    ticks.push(normalized);
  }
}

function padConstantDomain(lo, hi, minZero) {
  if (minZero && lo >= 0) {
    return [0, hi > 0 ? hi : 1];
  }
  const pad = Math.abs(lo) * 0.1 || 1;
  const nextLo = Number.isFinite(lo - pad) ? lo - pad : -Number.MAX_VALUE;
  const nextHi = Number.isFinite(hi + pad) ? hi + pad : Number.MAX_VALUE;
  if (nextLo === nextHi) {
    return lo >= 0 ? [lo * 0.9, lo] : [lo, lo * 0.9];
  }
  return [nextLo, nextHi];
}

/**
 * Format an axis tick using precision derived from the axis step so adjacent
 * ticks on offset domains (e.g. 2011..2012 or 12341..12349) stay distinct.
 */
export function formatTick(value, step) {
  if (value == null) return '—';
  if (typeof value !== 'number') return String(value);
  if (!Number.isFinite(value)) return String(value);
  if (value === 0 || (Number.isFinite(step) && step > 0 && Math.abs(value) <= step * 1e-9)) {
    return '0';
  }
  const abs = Math.abs(value);
  if (abs >= 1e7 || abs < 1e-4) {
    const sig = Number.isFinite(step) && step > 0
      ? Math.min(17, Math.max(4, Math.floor(Math.log10(abs)) - stepLsbExponent(step) + 2))
      : 4;
    return value.toExponential(Math.max(1, sig - 1)).replace(/(\.\d*?[1-9])0+e/, '$1e').replace(/\.0+e/, 'e');
  }
  const decimals = stepDecimals(step);
  if (decimals === 0) {
    if (Math.abs(value - Math.round(value)) <= 1e-9) {
      return String(Math.round(value));
    }
    if (Number.isFinite(step) && step > 0) {
      const extra = step < 10 ? 1 : 0;
      return value.toFixed(extra).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
    }
    return String(Number(value.toPrecision(6)));
  }
  return value.toFixed(Math.min(20, decimals)).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

/**
 * Compute a Wilkinson/Heckbert nice axis scale with bounded iterations,
 * finite overflow guards, and precision-preserving ticks.
 */
export function niceScale(min, max, targetCount = 5, { integer = false, minZero = false, bounds = null } = {}) {
  const hasBounds = Array.isArray(bounds) && bounds.length === 2 && Number.isFinite(bounds[0]) && Number.isFinite(bounds[1]);
  let loIn = hasBounds ? Math.min(bounds[0], bounds[1]) : Math.min(min, max);
  let hiIn = hasBounds ? Math.max(bounds[0], bounds[1]) : Math.max(min, max);
  if (!Number.isFinite(loIn) || !Number.isFinite(hiIn)) {
    loIn = 0;
    hiIn = 1;
  }

  let rawSpan = hiIn - loIn;
  if (!Number.isFinite(rawSpan)) {
    const halfSpan = hiIn / 2 - loIn / 2;
    const fallbackTicks = loIn < 0 && hiIn > 0 ? [loIn, 0, hiIn] : [loIn, hiIn];
    return {
      min: loIn,
      max: hiIn,
      step: Number.isFinite(halfSpan) && halfSpan > 0 ? halfSpan : 1,
      ticks: fallbackTicks,
    };
  }

  const mag = Math.max(Math.abs(loIn), Math.abs(hiIn));
  const noiseFloor = mag > 0 ? mag * Number.EPSILON * 16 : 0;

  if (hasBounds) {
    if (rawSpan <= 0) {
      [loIn, hiIn] = padConstantDomain(loIn, hiIn, minZero);
      rawSpan = hiIn - loIn;
    } else if (rawSpan <= noiseFloor) {
      return { min: loIn, max: hiIn, step: rawSpan, ticks: [loIn, hiIn] };
    }

    const minRepStep = mag > 0 ? mag * Number.EPSILON * 4 : Number.MIN_VALUE;
    let step = niceStep(rawSpan, targetCount, integer);
    if (!Number.isFinite(step) || step <= 0 || step < minRepStep) {
      return { min: loIn, max: hiIn, step: rawSpan || 1, ticks: [loIn, hiIn] };
    }

    const ticks = [];
    const safeIndex = Math.max(Math.abs(loIn), Math.abs(hiIn)) / step <= 1e14;
    if (safeIndex) {
      const kStart = Math.ceil((loIn - step * 1e-9) / step);
      const kEnd = Math.floor((hiIn + step * 1e-9) / step);
      const count = kEnd - kStart;
      if (Number.isFinite(count) && count >= 0 && count <= MAX_TICKS) {
        for (let i = 0; i <= count; i++) {
          const value = snapToStep((kStart + i) * step, step);
          if (value >= loIn - step * 1e-9 && value <= hiIn + step * 1e-9) {
            pushUnique(ticks, value);
          }
        }
      }
    } else {
      const count = Math.min(MAX_TICKS, Math.max(1, Math.floor(rawSpan / step)));
      for (let i = 0; i <= count; i++) {
        const value = loIn + i * step;
        if (value <= hiIn + step * 1e-9) {
          pushUnique(ticks, value);
        }
      }
    }

    if (!ticks.length || ticks[0] - loIn >= step * 0.5) {
      ticks.unshift(Object.is(loIn, -0) ? 0 : loIn);
    }
    if (hiIn - ticks[ticks.length - 1] >= step * 0.5) {
      pushUnique(ticks, hiIn);
    }
    if (ticks.length < 2) {
      return { min: loIn, max: hiIn, step, ticks: [loIn, hiIn] };
    }
    return { min: loIn, max: hiIn, step, ticks };
  }

  if (minZero && loIn >= 0) {
    loIn = 0;
    if (hiIn <= noiseFloor) hiIn = 1;
  } else if (rawSpan <= noiseFloor) {
    [loIn, hiIn] = padConstantDomain(loIn, hiIn, false);
  }
  rawSpan = hiIn - loIn;
  if (!Number.isFinite(rawSpan) || rawSpan <= 0) {
    const halfSpan = hiIn / 2 - loIn / 2;
    return {
      min: loIn,
      max: hiIn,
      step: Number.isFinite(halfSpan) && halfSpan > 0 ? halfSpan : 1,
      ticks: loIn === hiIn ? [loIn] : [loIn, hiIn],
    };
  }

  const adjMag = Math.max(Math.abs(loIn), Math.abs(hiIn));
  const minRepStep = adjMag > 0 ? adjMag * Number.EPSILON * 4 : Number.MIN_VALUE;
  let step = niceStep(rawSpan, targetCount, integer);
  if (!Number.isFinite(step) || step <= 0 || step < minRepStep) {
    const fallbackStep = rawSpan / Math.max(1, targetCount);
    if (!Number.isFinite(fallbackStep) || fallbackStep < minRepStep) {
      return { min: loIn, max: hiIn, step: rawSpan || 1, ticks: [loIn, hiIn] };
    }
    step = fallbackStep;
  }

  const ticks = [];
  const safeIndex = adjMag / step <= 1e14;
  if (safeIndex) {
    let kLo = minZero && loIn >= 0 ? 0 : Math.floor(loIn / step + 1e-9);
    let kHi = Math.ceil(hiIn / step - 1e-9);
    if (kHi <= kLo) kHi = kLo + 1;
    while (kHi - kLo > MAX_TICKS) {
      const nextStep = niceStep(rawSpan, Math.max(1, Math.floor(targetCount / 2)), integer);
      if (!Number.isFinite(nextStep) || nextStep <= step) break;
      step = nextStep;
      kLo = minZero && loIn >= 0 ? 0 : Math.floor(loIn / step + 1e-9);
      kHi = Math.ceil(hiIn / step - 1e-9);
    }
    const count = Math.min(MAX_TICKS, Math.max(1, kHi - kLo));
    const stride = (kHi - kLo) > MAX_TICKS ? (kHi - kLo) / count : 1;
    let overflowed = false;
    for (let i = 0; i <= count; i++) {
      const candidate = (kLo + i * stride) * step;
      if (Number.isFinite(candidate)) {
        pushUnique(ticks, snapToStep(candidate, step));
      } else {
        overflowed = true;
      }
    }
    if (overflowed) {
      if (!ticks.length || ticks[0] > loIn) {
        const cleanLo = Object.is(loIn, -0) ? 0 : loIn;
        if (ticks.length && ticks[0] - cleanLo < step * 0.25) {
          ticks[0] = cleanLo;
        } else {
          ticks.unshift(cleanLo);
        }
      }
      if (!ticks.length || ticks[ticks.length - 1] < hiIn) {
        const cleanHi = Object.is(hiIn, -0) ? 0 : hiIn;
        if (ticks.length && cleanHi - ticks[ticks.length - 1] < step * 0.25) {
          ticks[ticks.length - 1] = cleanHi;
        } else {
          pushUnique(ticks, cleanHi);
        }
      }
    }
  } else {
    const count = Math.min(MAX_TICKS, Math.max(1, Math.ceil(rawSpan / step)));
    const actualStep = rawSpan / count;
    step = actualStep;
    for (let i = 0; i <= count; i++) {
      const candidate = i === count ? hiIn : loIn + i * actualStep;
      pushUnique(ticks, candidate);
    }
  }

  if (ticks.length < 2) {
    return { min: loIn, max: hiIn, step, ticks: [loIn, hiIn] };
  }
  return {
    min: ticks[0],
    max: ticks[ticks.length - 1],
    step,
    ticks,
  };
}
