const REAL_STEPS = [1, 2, 2.5, 5, 10];
const INT_STEPS = [1, 2, 5, 10];

function clean(value, step) {
  if (Math.abs(value) < step * 1e-9) return 0;
  const rounded = Number(value.toPrecision(10));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function niceStep(span, targetCount, integer) {
  const count = Math.max(1, targetCount);
  const raw = span / count;
  if (integer && raw <= 1) return 1;
  const exponent = Math.floor(Math.log10(raw));
  const power = 10 ** exponent;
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
  if (integer) return Math.max(1, Math.round(step));
  return clean(step, step);
}

/**
 * Compute a Wilkinson/Heckbert nice axis scale with clean decimal or integer ticks.
 */
export function niceScale(min, max, targetCount = 5, { integer = false, minZero = false, bounds = null } = {}) {
  const hasBounds = Array.isArray(bounds) && bounds.length === 2 && Number.isFinite(bounds[0]) && Number.isFinite(bounds[1]);
  let loIn = hasBounds ? Math.min(bounds[0], bounds[1]) : Math.min(min, max);
  let hiIn = hasBounds ? Math.max(bounds[0], bounds[1]) : Math.max(min, max);
  if (!Number.isFinite(loIn) || !Number.isFinite(hiIn)) {
    loIn = 0;
    hiIn = 1;
  }

  if (hasBounds) {
    if (loIn === hiIn) {
      if (minZero && loIn >= 0) {
        loIn = 0;
        hiIn = hiIn > 0 ? hiIn : 1;
      } else {
        const pad = Math.abs(loIn) * 0.1 || 1;
        loIn -= pad;
        hiIn += pad;
      }
    }
    const step = niceStep(hiIn - loIn, targetCount, integer);
    const kStart = Math.ceil((loIn - step * 1e-9) / step);
    const kEnd = Math.floor((hiIn + step * 1e-9) / step);
    const ticks = [];
    for (let k = kStart; k <= kEnd; k++) {
      const value = clean(k * step, step);
      if (value >= loIn - step * 1e-9 && value <= hiIn + step * 1e-9) {
        ticks.push(value);
      }
    }
    const loClean = clean(loIn, step);
    const hiClean = clean(hiIn, step);
    if (!ticks.length || ticks[0] - loClean >= step * 0.5) {
      ticks.unshift(loClean);
    }
    if (hiClean - ticks[ticks.length - 1] >= step * 0.5) {
      ticks.push(hiClean);
    }
    if (ticks.length < 2) {
      return { min: loClean, max: hiClean, step, ticks: [loClean, hiClean] };
    }
    return { min: loClean, max: hiClean, step, ticks };
  }

  if (minZero && loIn >= 0) {
    loIn = 0;
    if (hiIn === 0) hiIn = 1;
  } else if (loIn === hiIn) {
    const pad = Math.abs(loIn) * 0.1 || 1;
    loIn -= pad;
    hiIn += pad;
  }

  const step = niceStep(hiIn - loIn, targetCount, integer);
  const kLo = minZero && loIn >= 0 ? 0 : Math.floor(loIn / step + 1e-9);
  let kHi = Math.ceil(hiIn / step - 1e-9);
  if (kHi <= kLo) kHi = kLo + 1;
  const ticks = [];
  for (let k = kLo; k <= kHi; k++) {
    ticks.push(clean(k * step, step));
  }
  return {
    min: ticks[0],
    max: ticks[ticks.length - 1],
    step,
    ticks,
  };
}
