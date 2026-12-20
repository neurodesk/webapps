import { describe, it, expect } from 'vitest';
import Fili from 'fili';

import {
  getHighPassCoeff,
  getLowPassCoeff,
  getBandStopCoeff,
  buildFilterSections,
  filterBothDirections,
  applyMontageRowFilter,
  getTukeyWindow,
  resolveRowFilters,
  extractGlobalFilters,
  clearGlobalRowFilters,
  toGlobalFilters,
  getSavedGlobalFilters,
  hasActiveFilters,
  getSettlingSampleCount,
  filterChannelsAtSample,
  formatFilterSummary,
} from '@/utils/eegFilters';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const fs = 256;
const n = 1024;
const time = Array.from({ length: n }, (_, i) => i / fs);
const sine = (freq) => time.map((t) => Math.sin(2 * Math.PI * freq * t));

const globalFilters = {
  eeg: { highPass: 0.5, lowPass: 70, notch: 50 },
  seeg: { highPass: null, lowPass: null, notch: null },
  other: { highPass: null, lowPass: null, notch: null },
};

// RMS-based amplitude estimate over the middle half of the signal, so edge transients
// (filtfilt has no padding of its own — see filterBothDirections's docstring) don't skew the reading.
const middleAmplitude = (samples) => {
  const mid = samples.slice(Math.floor(n * 0.25), Math.floor(n * 0.75));
  return Math.sqrt(mid.reduce((sum, v) => sum + v * v, 0) / mid.length) * Math.SQRT2;
};

// ─── getHighPassCoeff / getLowPassCoeff ─────────────────────────────────────────────

describe.each([
  ['getHighPassCoeff', getHighPassCoeff],
  ['getLowPassCoeff', getLowPassCoeff],
])('%s', (_name, filterCoefFunction) => {
  it('defaults to 2 sections: a 4th-order Butterworth design (each biquad is 2nd order)', () => {
    expect(filterCoefFunction(fs, 10)).toHaveLength(2);
  });

  it('respects an explicit order', () => {
    expect(filterCoefFunction(fs, 10, 4)).toHaveLength(4);
  });

  it('returns finite, well-formed biquad coefficients', () => {
    const [section] = filterCoefFunction(fs, 10);
    expect(section.b).toHaveLength(3);
    expect(section.a).toHaveLength(2);
    expect(section.b.every(Number.isFinite)).toBe(true);
    expect(section.a.every(Number.isFinite)).toBe(true);
    expect(Number.isFinite(section.a0)).toBe(true);
    expect(Number.isFinite(section.k)).toBe(true);
  });
});

// ─── getBandStopCoeff ────────────────────────────────────────────────────────────────

describe('getBandStopCoeff', () => {
  it('defaults to a single narrow section, not order=2 like highpass/lowpass', () => {
    // fili's cascade `order` widens a bandstop's stopband rather than steepening it, so
    // stacking several sections (as highpass/lowpass do) would blow the notch out far past a
    // usable mains-noise width — see the function's own docstring.
    expect(getBandStopCoeff(fs, 50)).toHaveLength(1);
  });

  it('respects an explicit order', () => {
    expect(getBandStopCoeff(fs, 50, 2)).toHaveLength(2);
  });

  it('returns finite, well-formed biquad coefficients', () => {
    const [section] = getBandStopCoeff(fs, 50);
    expect(section.b).toHaveLength(3);
    expect(section.a).toHaveLength(2);
    expect(section.b.every(Number.isFinite)).toBe(true);
    expect(section.a.every(Number.isFinite)).toBe(true);
  });
});

// ─── buildFilterSections ─────────────────────────────────────────────────────────────

describe('buildFilterSections', () => {
  it('returns an empty cascade when nothing is set', () => {
    expect(buildFilterSections(fs, null, null, null)).toEqual([]);
  });

  it('returns 2 sections for a highpass-only row (default order)', () => {
    expect(buildFilterSections(fs, 1, null, null)).toHaveLength(2);
  });

  it('returns 2 sections for a lowpass-only row', () => {
    expect(buildFilterSections(fs, null, 40, null)).toHaveLength(2);
  });

  it('returns 1 section for a notch-only row', () => {
    expect(buildFilterSections(fs, null, null, 50)).toHaveLength(1);
  });

  it('concatenates all three cascades when all are set', () => {
    expect(buildFilterSections(fs, 1, 40, 50)).toHaveLength(5); // 2 + 2 + 1
  });

  it('adds no harmonic notches by default', () => {
    expect(buildFilterSections(1000, null, null, 50)).toHaveLength(1);
  });

  it('adds a notch at 2f and 3f when notchHarmonics is on', () => {
    expect(buildFilterSections(1000, null, null, 50, true)).toHaveLength(3); // 50, 100, 150 Hz
  });

  it('skips a harmonic at or above the Nyquist frequency', () => {
    // fs 256 → Nyquist 128 Hz: 100 Hz fits, 150 Hz doesn't (fili's coefficients would be unstable)
    expect(buildFilterSections(256, null, null, 50, true)).toHaveLength(2);
  });

  it('adds nothing for notchHarmonics without a notch', () => {
    expect(buildFilterSections(1000, null, null, null, true)).toEqual([]);
  });
});

describe('applyMontageRowFilter — notch harmonics', () => {
  // Own sampling rate instead of the file's fs = 256: there, Nyquist is 128 Hz, so the 150 Hz
  // harmonic would be skipped. At 1000 Hz (Nyquist 500 Hz), both 100 and 150 Hz are filtered.
  const fsH = 1000;
  const nH = 4 * fsH; // 4 s of samples
  // A pure sine with amplitude 1 at `freq` Hz, as test input
  const sineAt = (freq) =>
    Array.from({ length: nH }, (_, i) => Math.sin((2 * Math.PI * freq * i) / fsH));
  // Amplitude of the filtered sine, measured over the middle half only, so the edge
  // transients of the filter don't count. RMS × √2 turns the RMS of a sine back into its
  // amplitude: 1 means untouched, 0 means fully removed.
  const middleAmplitudeH = (samples) => {
    const mid = samples.slice(Math.floor(nH * 0.25), Math.floor(nH * 0.75));
    return Math.sqrt(mid.reduce((sum, v) => sum + v * v, 0) / mid.length) * Math.SQRT2;
  };
  // A row with only a 50 Hz notch, so any change to the sine comes from the notch(es)
  const NOTCH_ONLY = { highPass: null, lowPass: null, notch: 50 };

  // 100 Hz = 2f and 150 Hz = 3f of the 50 Hz notch: both should be (nearly) gone
  it.each([100, 150])('removes the %s Hz harmonic when notchHarmonics is on', (freq) => {
    const filtered = applyMontageRowFilter(
      sineAt(freq),
      { ...NOTCH_ONLY, notchHarmonics: true },
      fsH
    );
    expect(middleAmplitudeH(filtered)).toBeLessThan(0.1); // under 10 % of the input amplitude left
  });

  // Without the flag only the 50 Hz notch exists, so 100 Hz passes (nearly) untouched
  it('leaves the 100 Hz harmonic when notchHarmonics is off', () => {
    const filtered = applyMontageRowFilter(sineAt(100), NOTCH_ONLY, fsH);
    expect(middleAmplitudeH(filtered)).toBeGreaterThan(0.9); // over 90 % of the input amplitude left
  });

  // The harmonic notches are narrow: a frequency between 100 and 150 Hz must stay
  it('leaves a frequency between the harmonics (e.g. 125 Hz) intact', () => {
    const filtered = applyMontageRowFilter(
      sineAt(125),
      { ...NOTCH_ONLY, notchHarmonics: true },
      fsH
    );
    expect(middleAmplitudeH(filtered)).toBeGreaterThan(0.9);
  });
});

// ─── filterBothDirections ──────────────────────────────────────────────────────────────────

describe('filterBothDirections', () => {
  it('returns the input unchanged (same reference, no copy) when no filter is set', () => {
    const samples = sine(10);
    expect(filterBothDirections(samples, [])).toBe(samples);
  });

  it('strongly attenuates a tone well below a lowpass cutoff... below the cutoff, above the tone', () => {
    const samples = sine(30);
    const sections = buildFilterSections(fs, null, 5, null); // cutoff well below the 30Hz tone
    expect(middleAmplitude(filterBothDirections(samples, sections))).toBeLessThan(0.01);
  });

  it('passes a tone well below a lowpass cutoff close to unchanged', () => {
    const samples = sine(30);
    const sections = buildFilterSections(fs, null, 100, null); // cutoff well above the 30Hz tone
    expect(middleAmplitude(filterBothDirections(samples, sections))).toBeGreaterThan(0.95);
  });

  it('strongly attenuates a tone well below a highpass cutoff', () => {
    const samples = sine(30);
    const sections = buildFilterSections(fs, 60, null, null); // cutoff well above the 30Hz tone
    expect(middleAmplitude(filterBothDirections(samples, sections))).toBeLessThan(0.01);
  });

  it('passes a tone well above a highpass cutoff close to unchanged', () => {
    const samples = sine(30);
    const sections = buildFilterSections(fs, 2, null, null); // cutoff well below the 30Hz tone
    expect(middleAmplitude(filterBothDirections(samples, sections))).toBeGreaterThan(0.95);
  });

  it('strongly attenuates a tone at the notch frequency', () => {
    const samples = sine(50);
    const sections = buildFilterSections(fs, null, null, 50);
    expect(middleAmplitude(filterBothDirections(samples, sections))).toBeLessThan(0.01);
  });

  it('passes a tone well away from the notch frequency close to unchanged', () => {
    const samples = sine(50);
    const sections = buildFilterSections(fs, null, null, 80);
    expect(middleAmplitude(filterBothDirections(samples, sections))).toBeGreaterThan(0.95);
  });

  it('throws when the window is shorter than the signal', () => {
    const samples = sine(10);
    const sections = buildFilterSections(fs, null, 40, null);
    expect(() =>
      filterBothDirections(samples, sections, new Array(samples.length - 1).fill(1))
    ).toThrow(/window must be at least as long as samples/);
  });

  it('returns a signal the same length as the input, with or without a window', () => {
    const samples = sine(10);
    const sections = buildFilterSections(fs, null, 40, null);
    const window = getTukeyWindow(samples.length + 200, 0.1);
    expect(filterBothDirections(samples, sections)).toHaveLength(samples.length);
    expect(filterBothDirections(samples, sections, window)).toHaveLength(samples.length);
  });

  it('returns a typed array, so a worker can send it back without copying', () => {
    const sections = buildFilterSections(fs, null, 40, null);
    expect(filterBothDirections(sine(10), sections)).toBeInstanceOf(Float64Array);
  });

  // The filter loop replaces fili's filtfilt only to be faster: the values must stay exactly the same
  describe.each([
    ['high-pass', [0.5, null, null]],
    ['low-pass', [null, 40, null]],
    ['notch', [null, null, 50]],
    ['notch with harmonics', [null, null, 40, true]],
    ['all filters together', [0.5, 70, 40, true]],
  ])("gives exactly the same values as fili's filtfilt: %s", (_, settings) => {
    const sections = buildFilterSections(fs, ...settings);
    // an EEG-like mix of slow, in-band and mains-like waves on a large offset
    const samples = Float32Array.from(
      time,
      (t) => 200 + 30 * Math.sin(2 * Math.PI * 1.3 * t) + 10 * Math.sin(2 * Math.PI * 50 * t)
    );

    it('without a window', () => {
      const expected = new Fili.IirFilter(sections).filtfilt(Array.from(samples));
      expect(Array.from(filterBothDirections(samples, sections))).toEqual(expected);
    });

    it('with a window, padded unevenly', () => {
      const window = getTukeyWindow(n + 201, 0.1); // 101 samples before, 100 after
      const padded = window.map((weight, index) => (samples[index - 101] ?? 0) * weight);
      const expected = new Fili.IirFilter(sections).filtfilt(padded).slice(101, 101 + n);
      expect(Array.from(filterBothDirections(samples, sections, window))).toEqual(expected);
    });
  });

  it('does not change the input samples', () => {
    const samples = Float64Array.from(sine(10));
    const copy = samples.slice();
    filterBothDirections(samples, buildFilterSections(fs, 0.5, 40, null));
    expect(samples).toEqual(copy);
  });
});

// ─── applyMontageRowFilter ────────────────────────────────────────────────────────────

describe('applyMontageRowFilter', () => {
  it('returns the input unchanged when the row has no filter set', () => {
    const samples = sine(10);
    const row = { highPass: null, lowPass: null, notch: null };
    expect(applyMontageRowFilter(samples, row, fs)).toBe(samples);
  });

  it("filters using the row's highPass/lowPass/notch settings", () => {
    const samples = sine(30);
    const row = { highPass: null, lowPass: 5, notch: null }; // cutoff well below the 30Hz tone
    expect(middleAmplitude(applyMontageRowFilter(samples, row, fs))).toBeLessThan(0.01);
  });

  it('works without an explicit window (builds a default internally)', () => {
    const samples = sine(30);
    const row = { highPass: null, lowPass: 40, notch: null };
    expect(applyMontageRowFilter(samples, row, fs)).toHaveLength(samples.length);
  });

  it('an explicit window overrides the default and matches calling filterBothDirections directly', () => {
    const samples = sine(10);
    const row = { highPass: null, lowPass: 40, notch: null };
    const window = getTukeyWindow(samples.length + 200, 0.1);
    const sections = buildFilterSections(fs, row.highPass, row.lowPass, row.notch);
    expect(applyMontageRowFilter(samples, row, fs, window)).toEqual(
      filterBothDirections(samples, sections, window)
    );
  });

  it('the default window meaningfully reduces edge error compared to no padding at all', () => {
    // A low, well-separated-from-the-tone cutoff has a long settling time — exactly the case
    // where filtfilt (no padding of its own) leaves a cold-start artifact if nothing
    // pads the signal first. Comparing filtered output against the known-clean input at the very
    // edges (where fili's un-padded corruption concentrates) isolates that artifact.
    const samples = time.map((t) => Math.cos(2 * Math.PI * 30 * t));
    const row = { highPass: 0.5, lowPass: null, notch: null };
    const sections = buildFilterSections(fs, row.highPass, row.lowPass, row.notch);

    const unpadded = filterBothDirections(samples, sections);
    const autoPadded = applyMontageRowFilter(samples, row, fs);

    const edgeError = (out, indices) =>
      indices.reduce((sum, i) => sum + Math.abs(out[i] - samples[i]), 0) / indices.length;
    const endIndices = [n - 5, n - 4, n - 3, n - 2, n - 1];

    expect(edgeError(unpadded, endIndices)).toBeGreaterThan(0.02);
    expect(edgeError(autoPadded, endIndices)).toBeLessThan(0.01);
  });
});

// ─── getTukeyWindow ──────────────────────────────────────────────────────────────────

describe('getTukeyWindow', () => {
  it('returns the correct tukey window for M=10, alpha=0.5', () => {
    const correct = [0, 0.41317591, 0.96984631, 1, 1, 1, 1, 0.96984631, 0.41317591, 0]; // taken from scipi: print(scipy.signal.windows.tukey(M=10, alpha=0.5)
    const actual = getTukeyWindow(10, 0.5);
    expect(actual).toHaveLength(correct.length);
    correct.forEach((value, i) => expect(actual[i]).toBeCloseTo(value, 6));
  });

  it('returns an all-ones window when alpha <= 0 (no taper)', () => {
    expect(getTukeyWindow(8, 0)).toEqual(new Array(8).fill(1));
  });

  it('throws when M is not positive', () => {
    expect(() => getTukeyWindow(0)).toThrow(/M must be bigger than 0/);
  });

  it('throws when alpha is not below 1', () => {
    expect(() => getTukeyWindow(8, 1)).toThrow(/alpha must be within the range/);
  });

  it('is symmetric and starts/ends at 0 for any M/alpha in range', () => {
    const window = getTukeyWindow(21, 0.3);
    expect(window[0]).toBeCloseTo(0, 6);
    expect(window[window.length - 1]).toBeCloseTo(0, 6);
    window.forEach((value, i) => expect(value).toBeCloseTo(window[window.length - 1 - i], 6));
  });
});

// ─── resolveRowFilters ──────────────────────────────────────────────────────────────────
describe('resolveRowFilters', () => {
  it('returns the global values when all three are null on the row', () => {
    const row = { highPass: null, lowPass: null, notch: null };
    const result = resolveRowFilters(row, globalFilters.eeg);
    // toEqual (contents), not toBe (same object) — the resolver may return a fresh object
    expect(result).toEqual({ highPass: 0.5, lowPass: 70, notch: 50, notchHarmonics: false });
  });

  it('returns the row values and ignores the global values when all three are set on the row', () => {
    const row = { highPass: 1, lowPass: 40, notch: 60 };
    const result = resolveRowFilters(row, globalFilters.eeg);
    expect(result).toEqual({ highPass: 1, lowPass: 40, notch: 60, notchHarmonics: false });
  });

  it('resolves each field on its own when the row is mixed', () => {
    // only highPass is a channel-specific exception; lowPass/notch follow the global setting
    const row = { highPass: 1, lowPass: null, notch: null };
    const result = resolveRowFilters(row, globalFilters.eeg);
    expect(result).toEqual({ highPass: 1, lowPass: 70, notch: 50, notchHarmonics: false });
  });

  it('returns the row values (null where unset) without crashing when typeFilters is undefined', () => {
    // e.g. a channel whose type isn't in TYPE_LIST, so globalFilters[type] is undefined
    const row = { highPass: 1, lowPass: null, notch: null };
    const result = resolveRowFilters(row, undefined);
    expect(result).toEqual({ highPass: 1, lowPass: null, notch: null, notchHarmonics: false });
  });

  it('keeps a row value of 0 instead of falling through to the global value', () => {
    // 0 is falsy: `row.highPass || global` would wrongly return 0.5 here, `??` keeps 0
    const row = { highPass: 0, lowPass: null, notch: null };
    const result = resolveRowFilters(row, globalFilters.eeg);
    expect(result).toEqual({ highPass: 0, lowPass: 70, notch: 50, notchHarmonics: false });
  });

  it("takes notchHarmonics from the type, since rows don't have their own", () => {
    const row = { highPass: null, lowPass: null, notch: 60 }; // the row's own notch also gets the type's harmonics
    const result = resolveRowFilters(row, { ...globalFilters.eeg, notchHarmonics: true });
    expect(result.notchHarmonics).toBe(true);
  });
});

// ─── toGlobalFilters ────────────────────────────────────────────────────────────────────────
describe('toGlobalFilters', () => {
  const OFF = { highPass: null, lowPass: null, notch: null, notchHarmonics: false };

  it('fills in what is left out as off, for every type', () => {
    const saved = { eeg: { highPass: 0.5, lowPass: 70, notch: 50, notchHarmonics: true } };
    expect(toGlobalFilters(saved, fs)).toEqual({ eeg: saved.eeg, seeg: OFF, other: OFF });
    expect(toGlobalFilters({ seeg: { lowPass: 40 }, unknown: { lowPass: 1 } }, fs)).toEqual({
      eeg: OFF,
      seeg: { ...OFF, lowPass: 40 },
      other: OFF,
    });
  });

  it('turns off values that are not usable frequencies', () => {
    const saved = {
      eeg: { highPass: '0.5', lowPass: -1, notch: 0, notchHarmonics: 'yes' },
      seeg: null,
    };
    expect(toGlobalFilters(saved, fs)).toEqual({ eeg: OFF, seeg: OFF, other: OFF });
  });

  it('keeps the values within the limits of the Global Filters window', () => {
    // fs 256 → at most 128 Hz (Nyquist); the low-pass can't be below the high-pass
    expect(toGlobalFilters({ eeg: { lowPass: 500, notch: 500 } }, fs).eeg).toEqual({
      ...OFF,
      lowPass: 128,
      notch: 128,
    });
    expect(toGlobalFilters({ eeg: { highPass: 10, lowPass: 5 } }, fs).eeg).toEqual({
      ...OFF,
      highPass: 10,
      lowPass: 10,
    });
  });
});

// ─── clearGlobalRowFilters ──────────────────────────────────────────────────────────────────
describe('clearGlobalRowFilters', () => {
  it("clears the values equal to the type's global filter and keeps the rows' own", () => {
    const channelSettings = { Fp1: { type: 'eeg' }, A1: { type: 'seeg' } };
    const rows = [
      { channel: 'Fp1', highPass: 0.5, lowPass: 30, notch: 50 },
      { channel: 'A1', highPass: 0.5, lowPass: null, notch: null },
    ];
    expect(clearGlobalRowFilters(rows, channelSettings, globalFilters)).toEqual([
      { channel: 'Fp1', highPass: null, lowPass: 30, notch: null },
      { channel: 'A1', highPass: 0.5, lowPass: null, notch: null }, // seeg has no global filter
    ]);
    expect(rows[0].highPass).toBe(0.5); // the input isn't changed
  });
});

// ─── extractGlobalFilters ───────────────────────────────────────────────────────────────
// The inverse of Save's resolving (see resolveRowFilters): a loaded montage file carries every
// row's effective filters, so a value shared by all rows of one channel type is recognised as
// that type's global filter. Each field is checked on its own, like resolveRowFilters resolves
// each field on its own.
describe('extractGlobalFilters', () => {
  // One montage row with its own filters; other row fields must pass through untouched
  const row = (channel, highPass, lowPass, notch) => ({
    id: `row-${channel}`,
    channel,
    reference: null,
    color: 'red',
    highPass,
    lowPass,
    notch,
  });

  const channelSettings = {
    Fp1: { type: 'eeg', bad: false },
    Fp2: { type: 'eeg', bad: false },
    O1: { type: 'eeg', bad: false },
    A1: { type: 'seeg', bad: false },
    A2: { type: 'seeg', bad: false },
  };

  it('lifts filters shared by every row of a type to that type, and clears them on the rows', () => {
    const rows = [row('Fp1', 0.5, 70, 50), row('Fp2', 0.5, 70, 50)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({
      eeg: { highPass: 0.5, lowPass: 70, notch: 50 },
    });
    expect(result.clearedRows).toEqual([
      row('Fp1', null, null, null),
      row('Fp2', null, null, null),
    ]);
  });

  it('checks each field on its own: a deviating low-pass stays on the rows, the rest is lifted', () => {
    // e.g. an ECG lead typed eeg with its own low-pass
    const rows = [row('Fp1', 0.5, 70, 50), row('Fp2', 0.5, 70, 50), row('O1', 0.5, 30, 50)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({ eeg: { highPass: 0.5, notch: 50 } });
    expect(result.clearedRows).toEqual([
      row('Fp1', null, 70, null),
      row('Fp2', null, 70, null),
      row('O1', null, 30, null),
    ]);
  });

  it('checks each channel type separately', () => {
    const rows = [row('Fp1', 0.5, 70, 50), row('A1', 1, 300, 50), row('A2', 1, 300, 50)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({
      eeg: { highPass: 0.5, lowPass: 70, notch: 50 },
      seeg: { highPass: 1, lowPass: 300, notch: 50 },
    });
    expect(result.clearedRows.every((r) => r.highPass === null && r.lowPass === null)).toBe(true);
  });

  // Off and "follow global" are both null on a row, so a uniform null can't say which was
  // meant. Lifting it would reset the global filters of every montage without filters in its
  // file (Cartool files, the bundled templates) — so it's left alone.
  it('leaves a field that is off (null) on every row alone, instead of turning that global filter off', () => {
    const rows = [row('Fp1', 0.5, null, null), row('Fp2', 0.5, null, null)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({ eeg: { highPass: 0.5 } });
    expect(result.clearedRows).toEqual([
      row('Fp1', null, null, null),
      row('Fp2', null, null, null),
    ]);
  });

  it('returns no global filters and unchanged rows for a montage without filters', () => {
    const rows = [row('Fp1', null, null, null), row('A1', null, null, null)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({});
    expect(result.clearedRows).toEqual(rows);
  });

  it('does not lift a field that is set on some rows of a type and off on others', () => {
    const rows = [row('Fp1', 0.5, 70, 50), row('Fp2', null, 70, 50)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({ eeg: { lowPass: 70, notch: 50 } });
    expect(result.clearedRows).toEqual([row('Fp1', 0.5, null, null), row('Fp2', null, null, null)]);
  });

  it('lifts a filter shared by a single row of its type too', () => {
    const rows = [row('Fp1', 0.5, 70, 50), row('A1', 1, null, null)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters.seeg).toEqual({ highPass: 1 });
    expect(result.clearedRows[1]).toEqual(row('A1', null, null, null));
  });

  it('counts 0 as a set value, like the rest of the filter code', () => {
    const rows = [row('Fp1', 0, null, null), row('Fp2', 0, null, null)];
    expect(extractGlobalFilters(rows, channelSettings).extractedGlobalFilters).toEqual({
      eeg: { highPass: 0 },
    });
  });

  it('treats a channel without settings as eeg, the same fallback the display rows use', () => {
    const rows = [row('Fp1', 0.5, null, null), row('NotInSettings', 0.5, null, null)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({ eeg: { highPass: 0.5 } });
  });

  it('counts a channel without settings when checking whether eeg rows share a filter', () => {
    // its 0.3 differs from Fp1's 0.5, so nothing is shared, and both rows keep their own value
    const rows = [row('Fp1', 0.5, null, null), row('NotInSettings', 0.3, null, null)];
    const result = extractGlobalFilters(rows, channelSettings);

    expect(result.extractedGlobalFilters).toEqual({});
    expect(result.clearedRows).toEqual(rows);
  });

  it('does not change the rows it was given', () => {
    const rows = [row('Fp1', 0.5, 70, 50), row('Fp2', 0.5, 70, 50)];
    extractGlobalFilters(rows, channelSettings);
    expect(rows).toEqual([row('Fp1', 0.5, 70, 50), row('Fp2', 0.5, 70, 50)]);
  });

  it('handles an empty montage', () => {
    expect(extractGlobalFilters([], channelSettings)).toEqual({
      clearedRows: [],
      extractedGlobalFilters: {},
    });
  });
});

// ─── hasActiveFilters ───────────────────────────────────────────────────────────────────
describe('hasActiveFilters', () => {
  const OFF = { highPass: null, lowPass: null, notch: null };

  it('returns false for no rows', () => {
    expect(hasActiveFilters([])).toBe(false);
  });

  it('returns false when every filter on every row is off', () => {
    expect(hasActiveFilters([OFF, OFF])).toBe(false);
  });

  it.each(['highPass', 'lowPass', 'notch'])(
    'returns true when one row has only a %s set',
    (key) => {
      expect(hasActiveFilters([OFF, { ...OFF, [key]: 50 }])).toBe(true);
    }
  );

  it('counts 0 as on, since only null means off', () => {
    expect(hasActiveFilters([{ ...OFF, lowPass: 0 }])).toBe(true);
  });
});

// ─── getSettlingMargin ──────────────────────────────────────────────────────────────────
describe('getSettlingMargin', () => {
  const OFF = { highPass: null, lowPass: null, notch: null };

  it('returns 1 second of samples when no filter is set', () => {
    expect(getSettlingSampleCount(OFF, fs)).toBe(fs);
  });

  it('returns 5 / highPass seconds of samples for a low high-pass cutoff', () => {
    // 0.5 Hz → 10 s
    expect(getSettlingSampleCount({ ...OFF, highPass: 0.5 }, fs)).toBe(10 * fs);
  });

  it('returns 5 / lowPass seconds of samples for a low low-pass cutoff', () => {
    // 0.5 Hz → 10 s
    expect(getSettlingSampleCount({ ...OFF, lowPass: 0.5 }, fs)).toBe(10 * fs);
  });

  it('uses the lowest cutoff that is set', () => {
    // 0.25 Hz high-pass is the lowest → 20 s
    expect(getSettlingSampleCount({ highPass: 0.25, lowPass: 40, notch: 50 }, fs)).toBe(20 * fs);
  });

  it('never returns less than 1 second, even for high cutoffs', () => {
    // 5 / 40 Hz = 0.125 s, raised to the 1 s minimum — the notch needs it, as its narrow band decays slower than 5 / f
    expect(getSettlingSampleCount({ ...OFF, lowPass: 40, notch: 50 }, fs)).toBe(fs);
    expect(getSettlingSampleCount({ ...OFF, highPass: 10 }, fs)).toBe(fs);
  });

  it('returns 1 second when typeFilters is undefined (a type without global filters)', () => {
    expect(getSettlingSampleCount(undefined, fs)).toBe(fs);
  });
});

// ─── filterChannelsAtSample ─────────────────────────────────────────────────────────────
describe('filterChannelsAtSample', () => {
  // 60 s with a large DC offset (as in real EEG), a 10 Hz signal, a slow 0.1 Hz drift and 50 Hz line noise
  const longN = 60 * fs;
  const dcOffset = 1000;
  const fSignal = 10;
  const fDrift = 0.1;
  const fLineNoise = 50;
  const longChannel = Array.from(
    { length: longN },
    (_, i) =>
      dcOffset +
      Math.sin((2 * Math.PI * fSignal * i) / fs) +
      5 * Math.sin((2 * Math.PI * fDrift * i) / fs) +
      2 * Math.sin((2 * Math.PI * fLineNoise * i) / fs)
  );

  it('returns the raw values when the channel type has no filters set', () => {
    const result = filterChannelsAtSample([longChannel], 100, ['seeg'], globalFilters, fs);
    expect(result).toEqual([longChannel[100]]);
  });

  it('filters each channel with the global filters of its own type', () => {
    const index = longN / 2;
    const [eegValue, seegValue] = filterChannelsAtSample(
      [longChannel, longChannel],
      index,
      ['eeg', 'seeg'],
      globalFilters,
      fs
    );
    const fullEeg = applyMontageRowFilter(longChannel, globalFilters.eeg, fs);
    expect(Math.abs(eegValue - fullEeg[index])).toBeLessThan(0.01);
    expect(seegValue).toBe(longChannel[index]); // seeg has no filters set, so stays raw
  });

  it.each([
    ['the centre', longN / 2],
    ['an off-centre sample', longN / 2 + 37],
    ['a sample near the buffer start (segment clipped)', 3000],
  ])('matches filtering the full buffer at %s', (_label, index) => {
    const [value] = filterChannelsAtSample([longChannel], index, ['eeg'], globalFilters, fs);
    const full = applyMontageRowFilter(longChannel, globalFilters.eeg, fs);
    expect(Math.abs(value - full[index])).toBeLessThan(0.01);
  });

  it('matches the full-buffer filter exactly when the buffer is shorter than the margins', () => {
    // 4 s buffer < 2 × 10 s margin, so the segment is the whole buffer
    const index = 500;
    const [value] = filterChannelsAtSample([sine(10)], index, ['eeg'], globalFilters, fs);
    const full = applyMontageRowFilter(sine(10), globalFilters.eeg, fs);
    expect(value).toBeCloseTo(full[index], 10);
  });

  it('uses the eeg filters for a channel without a type', () => {
    // channelTypes come from channelSettings[name]?.type, which is undefined for an unset channel
    const index = longN / 2;
    const [untyped] = filterChannelsAtSample([longChannel], index, [undefined], globalFilters, fs);
    const [eeg] = filterChannelsAtSample([longChannel], index, ['eeg'], globalFilters, fs);
    expect(untyped).toBe(eeg);
  });

  it('returns 0 for a missing channel or sample', () => {
    const result = filterChannelsAtSample(
      [null, [1, 2, 3]],
      10,
      ['eeg', 'seeg'],
      globalFilters,
      fs
    );
    expect(result).toEqual([0, 0]);
  });
});

// ─── formatFilterSummary ────────────────────────────────────────────────────────────────
describe('formatFilterSummary', () => {
  const OFF = { highPass: null, lowPass: null, notch: null };

  it('writes high-pass + low-pass as a band, followed by the notch', () => {
    expect(formatFilterSummary({ highPass: 0.5, lowPass: 40, notch: 50 })).toBe(
      '0.5–40 Hz, notch 50 Hz'
    );
  });

  it('writes a high-pass alone as "> cutoff" and a low-pass alone as "< cutoff"', () => {
    expect(formatFilterSummary({ ...OFF, highPass: 1 })).toBe('> 1 Hz');
    expect(formatFilterSummary({ ...OFF, lowPass: 40 })).toBe('< 40 Hz');
  });

  it('writes a notch alone without a band', () => {
    expect(formatFilterSummary({ ...OFF, notch: 50 })).toBe('notch 50 Hz');
  });

  it('adds "+ harmonics" to the notch when notchHarmonics is on', () => {
    expect(
      formatFilterSummary({ highPass: 0.5, lowPass: 40, notch: 50, notchHarmonics: true })
    ).toBe('0.5–40 Hz, notch 50 Hz + harmonics');
  });

  it('ignores notchHarmonics without a notch', () => {
    expect(formatFilterSummary({ ...OFF, notchHarmonics: true })).toBe('unfiltered');
  });

  it('shows a filter set to 0, since only null means off', () => {
    expect(formatFilterSummary({ ...OFF, highPass: 0 })).toBe('> 0 Hz');
  });

  it('returns "unfiltered" when every filter is off or typeFilters is undefined', () => {
    expect(formatFilterSummary(OFF)).toBe('unfiltered');
    expect(formatFilterSummary(undefined)).toBe('unfiltered');
  });
});

describe('getSavedGlobalFilters', () => {
  const OFF = { highPass: null, lowPass: null, notch: null, notchHarmonics: false };

  it('gives only what is on, which toGlobalFilters completes again', () => {
    const filters = {
      eeg: { ...OFF, highPass: 0.5, notch: 50, notchHarmonics: true },
      seeg: { ...OFF, highPass: 0 }, // 0 Hz is a filter setting too
      other: OFF,
    };
    const saved = getSavedGlobalFilters(filters);
    expect(saved).toEqual({
      eeg: { highPass: 0.5, notch: 50, notchHarmonics: true },
      seeg: { highPass: 0 },
    });
    expect(toGlobalFilters(saved, 500)).toEqual(filters);
  });
});
