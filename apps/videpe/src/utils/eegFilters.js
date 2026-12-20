import { DEFAULT_GLOBAL_FILTERS } from './channelTypes.js'; // relative, so benchmarkEegFilters.js runs in plain Node
import Fili from 'fili';

/**
 * Calculates Butterworth highpass biquad cascade coefficients.
 *
 * @param {number} fs - Sampling frequency in Hz.
 * @param {number} fc - Cutoff frequency in Hz.
 * @param {number} [order=2] - Number of cascaded biquad sections (fili caps this at 12). Each
 *   biquad is 2nd order, so the default 2 is a 4th-order Butterworth design — MNE's IIR
 *   default; filtfilt then doubles the attenuation (effectively 8th order).
 * @returns {Array<{ z: number[], a: number[], b: number[], a0: number, k: number }>} One coefficient section per cascade stage.
 */
export function getHighPassCoeff(fs, fc, order = 2) {
  //  Instance of a filter coefficient calculator
  const iirCalculator = new Fili.CalcCascades();

  // calculate highPass filter coefficients
  return iirCalculator.highpass({
    order: order, // number of cascaded biquads, each 2nd order (max: 12)
    characteristic: 'butterworth',
    Fs: fs, // sampling frequency
    Fc: fc, // cutoff frequency / center frequency for bandpass, bandstop, peak
    BW: 1, // bandwidth only for bandstop and bandpass filters - optional
    gain: 0, // gain for peak, lowshelf and highshelf
    preGain: false, // adds one constant multiplication for highpass and lowpass
    // k = (1 + cos(omega)) * 0.5 / k = 1 with preGain == false
  });
}

/**
 * Calculates Butterworth lowpass biquad cascade coefficients.
 *
 * @param {number} fs - Sampling frequency in Hz.
 * @param {number} fc - Cutoff frequency in Hz.
 * @param {number} [order=2] - Number of cascaded biquad sections (fili caps this at 12). Each
 *   biquad is 2nd order, so the default 2 is a 4th-order Butterworth design — MNE's IIR
 *   default; filtfilt then doubles the attenuation (effectively 8th order).
 * @returns {Array<{ z: number[], a: number[], b: number[], a0: number, k: number }>} One coefficient section per cascade stage.
 */
export function getLowPassCoeff(fs, fc, order = 2) {
  //  Instance of a filter coefficient calculator
  const iirCalculator = new Fili.CalcCascades();

  // calculate lowPass filter coefficients
  return iirCalculator.lowpass({
    order: order, // number of cascaded biquads, each 2nd order (max: 12)
    characteristic: 'butterworth',
    Fs: fs, // sampling frequency
    Fc: fc, // cutoff frequency / center frequency for bandpass, bandstop, peak
    BW: 1, // bandwidth only for bandstop and bandpass filters - optional
    gain: 0, // gain for peak, lowshelf and highshelf
    preGain: false, // adds one constant multiplication for highpass and lowpass
    // k = (1 + cos(omega)) * 0.5 / k = 1 with preGain == false
  });
}

/**
 * Calculates Butterworth notch (bandstop) biquad cascade coefficients, centered on `fc`. Unlike
 * highpass/lowpass, fili's cascade `order` widens a bandstop's stopband rather than steepening
 * it (cascading several BW=1 bandstop sections was measured to span ~20-120Hz around a 50Hz
 * center — far too broad for a mains notch), so this defaults to a single narrow-BW section
 * instead of inheriting the highpass/lowpass order=2 default. order=1, BW=0.1 measured at
 * ~3Hz wide at -3dB around a 50Hz center, close to the ~1.7-2Hz mains-notch target.
 *
 * @param {number} fs - Sampling frequency in Hz.
 * @param {number} fc - Notch center frequency in Hz (e.g. 50 or 60 for mains noise).
 * @param {number} [order=1] - Number of cascaded biquad sections (fili caps this at 12).
 * @returns {Array<{ z: number[], a: number[], b: number[], a0: number, k: number }>} One coefficient section per cascade stage.
 */
export function getBandStopCoeff(fs, fc, order = 1) {
  //  Instance of a filter coefficient calculator
  const iirCalculator = new Fili.CalcCascades();

  // calculate notch (bandstop) filter coefficients
  return iirCalculator.bandstop({
    order: order, // a single narrow section — see docstring for why this isn't 4 like highpass/lowpass
    characteristic: 'butterworth',
    Fs: fs, // sampling frequency
    Fc: fc, // cutoff frequency / center frequency for bandpass, bandstop, peak
    BW: 0.1, // narrow stopband tuned for mains-noise rejection (~3Hz wide at -3dB around 50Hz)
    gain: 0, // gain for peak, lowshelf and highshelf
    preGain: false, // adds one constant multiplication for highpass and lowpass
    // k = (1 + cos(omega)) * 0.5 / k = 1 with preGain == false
  });
}

/**
 * Composes one row's highpass, lowpass, and notch settings into a single biquad cascade.
 * Each is independently optional (`null` means off). Highpass, lowpass, and notch are
 * independent LTI filters, so cascading them is commutative — no need for a dedicated
 * bandpass design; a highpass section followed by a lowpass section produces the same result.
 * With `notchHarmonics`, extra notch sections at 2× and 3× the notch frequency remove the mains
 * harmonics too (e.g. 100 and 150 Hz for a 50 Hz notch) — each only when below Nyquist.
 *
 * @param {number} fs - Sampling frequency in Hz.
 * @param {number|null} highPass - Highpass cutoff in Hz, or `null` to skip.
 * @param {number|null} lowPass - Lowpass cutoff in Hz, or `null` to skip.
 * @param {number|null} notch - Notch center frequency in Hz, or `null` to skip.
 * @param {boolean} [notchHarmonics=false] - Also notch the 2nd and 3rd harmonic of `notch`;
 *   ignored when `notch` is `null`. A harmonic at or above Nyquist (fs / 2) is skipped.
 * @returns {Array<{ z: number[], a: number[], b: number[], a0: number, k: number }>} Concatenated coefficient sections for every filter that's set; empty if none are.
 */
export function buildFilterSections(fs, highPass, lowPass, notch, notchHarmonics = false) {
  const sections = [];

  if (highPass !== null) {
    sections.push(...getHighPassCoeff(fs, highPass));
  }
  if (lowPass !== null) {
    sections.push(...getLowPassCoeff(fs, lowPass));
  }
  if (notch !== null) {
    sections.push(...getBandStopCoeff(fs, notch));
    // 2f and 3f, only below Nyquist (fs/2) => fili's coefficients are unstable at or above it
    if (notchHarmonics === true) {
      [2, 3].forEach((k) => {
        if (k * notch < fs / 2) sections.push(...getBandStopCoeff(fs, k * notch));
      });
    }
  }

  return sections;
}

export function getTukeyWindow(M, alpha = 0.5) {
  // guards
  if (M <= 0) {
    throw new Error(`M must be bigger than 0, not ${M}`);
  }
  if (alpha <= 0) {
    return new Array(M).fill(1);
  }
  if (alpha >= 1) {
    throw new Error(`alpha must be within the range: 0 <= alpha <=1, not ${alpha}`);
  }

  // Taken from: scipy.signal.windows.tukey
  // https://github.com/scipy/scipy/blob/v1.18.0/scipy/signal/windows/_windows.py#L879-L964
  const indexArray = [...Array(M).keys()];
  const width = Math.floor((alpha * (M - 1)) / 2.0);
  const n1 = indexArray.slice(0, width + 1);
  const n2 = indexArray.slice(width + 1, M - width - 1);
  const n3 = indexArray.slice(M - width - 1);

  const w1 = n1.map((n) => 0.5 * (1 + Math.cos(Math.PI * (-1 + (2.0 * n) / alpha / (M - 1)))));
  const w2 = new Array(n2.length).fill(1);
  const w3 = n3.map(
    (n) => 0.5 * (1 + Math.cos(Math.PI * (-2.0 / alpha + 1 + (2.0 * n) / alpha / (M - 1))))
  );

  return w1.concat(w2).concat(w3);
}

/**
 * Applies a biquad cascade to a full signal, forward and then backward (`filtfilt`: zero-phase, but
 * with no edge padding of its own — see below). A no-op fast path returns `samples` unchanged when
 * `sections` is empty (nothing to filter). Gives exactly the same values as fili's own
 * `IirFilter.filtfilt`, which was slower (see filterOneDirection).
 *
 * If `window` is given (a precomputed Tukey/Hann taper, e.g. flat 1s across the middle with
 * cosine-tapered edges), `samples` is zero-padded out to `window.length` — split as evenly as
 * possible before/after — and the result is multiplied pointwise by `window` before filtering.
 * This softens the zero-padding's edge discontinuity (a plain zero-pad's abrupt jump from 0 to
 * the signal's real starting value otherwise excites its own filter ringing) without the extra
 * bookkeeping of mirror/reflect padding. `window` must be at least as long as `samples`.
 *
 * @param {Float32Array|number[]} samples - The full signal to filter.
 * @param {Array<{ z: number[], a: number[], b: number[], a0: number, k: number }>} sections - Cascade sections, e.g. from buildFilterSections.
 * @param {number[]} [window] - Optional taper window, at least as long as `samples`; skips padding/windowing entirely when omitted.
 * @returns {Float64Array|Float32Array|number[]} Filtered signal, same length as `samples`: a new Float64Array, or `samples` itself when there's nothing to filter.
 */
export function filterBothDirections(samples, sections, window) {
  // empty sections check => return unfiltered signal
  if (sections.length === 0) return samples;

  if (window && window.length < samples.length) {
    throw new Error('filterBothDirections: window must be at least as long as samples');
  }

  // zero-padding — pad samples out to the window's length, split as evenly as possible (a new
  // Float64Array is all zeros, so only the samples need filling in); no padding without a window
  const paddedLength = window ? window.length : samples.length;
  const padLengthBefore = Math.ceil((paddedLength - samples.length) / 2);
  const signal = new Float64Array(paddedLength);
  signal.set(samples, padLengthBefore);

  // apply Tukey/Hann window, if given
  if (window) {
    for (let i = 0; i < paddedLength; i++) signal[i] *= window[i];
  }

  // forward, then backward over the result, so the phase shifts of both passes cancel out
  const delays = sections.map(() => [0, 0]); // each section's last two values; the backward pass continues with them, like fili
  filterOneDirection(signal, sections, delays, false);
  filterOneDirection(signal, sections, delays, true);

  // slice away padding
  return signal.slice(padLengthBefore, padLengthBefore + samples.length);
}

/**
 * Runs a signal through a biquad cascade once, in one direction. Same calculation as fili's
 * IirFilter, but in place on a typed array and one section at a time, which is several times faster.
 *
 * @param {Float64Array} signal - The signal to filter; overwritten with the result.
 * @param {Array<{ a: number[], b: number[], k: number }>} sections - Cascade sections, e.g. from buildFilterSections.
 * @param {number[][]} delays - The last two values of each section, `[0, 0]` to start; updated in place.
 * @param {boolean} backward - Run from the last sample to the first.
 */
function filterOneDirection(signal, sections, delays, backward) {
  const step = backward ? -1 : 1;
  const firstIndex = backward ? signal.length - 1 : 0;

  sections.forEach((section, iSection) => {
    // plain local variables instead of object properties: this is what makes the loop fast
    const k = section.k;
    const [a1, a2] = section.a;
    const [b0, b1, b2] = section.b;
    let [z0, z1] = delays[iSection];

    for (let n = 0, i = firstIndex; n < signal.length; n++, i += step) {
      const z = signal[i] * k - a1 * z0 - a2 * z1;
      signal[i] = b0 * z + b1 * z0 + b2 * z1;
      z1 = z0;
      z0 = z;
    }

    delays[iSection] = [z0, z1];
  });
}

/**
 * Resolves one montage row's highPass/lowPass/notch settings into a filter cascade, then
 * applies it to the row's full signal — the row-aware, safe-by-default entry point on top of
 * the pure buildFilterSections/filterBothDirections primitives.
 *
 * Unlike filterBothDirections, omitting `window` here does NOT mean "no padding": a default
 * Tukey window (1 second of padding split before/after, alpha=0.1) is built automatically
 * whenever this row actually has a filter set, so callers get edge-transient protection
 * without having to think about it. Pass an explicit `window` instead when you already have
 * one built — e.g. to share a single window across many rows with the same buffered length,
 * rather than rebuilding an identical one per row.
 *
 * @param {Float32Array|number[]} samples - One row's full buffered signal.
 * @param {{highPass: number|null, lowPass: number|null, notch: number|null}} row - A montage row.
 * @param {number} fs - Sampling frequency in Hz.
 * @param {number[]} [window] - Optional taper window, at least as long as `samples`; a default is built when omitted.
 * @returns {Float64Array|Float32Array|number[]} Filtered signal, same length as `samples`: a new Float64Array, or `samples` itself when there's nothing to filter.
 */
export function applyMontageRowFilter(samples, row, fs, window) {
  const sections = buildFilterSections(
    fs,
    row.highPass,
    row.lowPass,
    row.notch,
    row.notchHarmonics
  );
  if (sections.length === 0) return samples; // nothing to filter — skip building a default window too
  const resolvedWindow = window ?? getTukeyWindow(samples.length + fs, 0.1);
  return filterBothDirections(samples, sections, resolvedWindow);
}

/**
 * Resolves one montage row's effective highPass/lowPass/notch settings by combining the row's
 * own values with the global filters for the row's channel type. A row value of `null` means
 * "follow global"; any set value (including 0) is a channel-specific exception that wins over
 * the global one. Each field resolves on its own, so a row with only its own highPass still
 * follows the global lowPass and notch. `notchHarmonics` always comes from the type: rows have
 * no setting of their own, so a row's own notch also gets its type's harmonics.
 *
 * The caller looks up the channel type and passes only that type's entry, e.g. for a
 * globalFilters of:
 *   {
 *     eeg:   { highPass: 0.5, lowPass: 70, notch: 50, notchHarmonics: true },
 *     seeg:  { highPass: null, lowPass: null, notch: null, notchHarmonics: false },
 *     other: { highPass: null, lowPass: null, notch: null, notchHarmonics: false },
 *   }
 * an EEG row is resolved with `resolveRowFilters(row, globalFilters.eeg)`.
 *
 * @param {{highPass: number|null, lowPass: number|null, notch: number|null}} row - A montage
 *   row; `null` on a field means "follow the global setting". Other row fields are ignored.
 * @param {{highPass: number|null, lowPass: number|null, notch: number|null, notchHarmonics: boolean}|undefined} typeFilters -
 *   The global filters for the row's channel type (`globalFilters[type]`), or `undefined` for
 *   a type without global filters, in which case only the row's own values apply.
 * @returns {{highPass: number|null, lowPass: number|null, notch: number|null, notchHarmonics: boolean}} The effective
 *   settings, ready for buildFilterSections; `null` on a field means that filter is off, and
 *   `notchHarmonics` is the type's flag (`false` without type filters).
 */
export function resolveRowFilters(row, typeFilters) {
  // row.highPass ?? falls through only when row.highPass is null/undefined
  // typeFilters? if typeFilters is undefined then ?? null turns that undefined into null,
  // so it always defaults to null
  return {
    highPass: row.highPass ?? typeFilters?.highPass ?? null,
    lowPass: row.lowPass ?? typeFilters?.lowPass ?? null,
    notch: row.notch ?? typeFilters?.notch ?? null,
    notchHarmonics: typeFilters?.notchHarmonics ?? false,
  };
}

/**
 * Turns the global filters of a scene file into complete ones for a recording. Scenes can be
 * edited by hand, so the values are kept within the limits of the Global Filters window.
 *
 * @param {Record<string, {highPass?: number, lowPass?: number, notch?: number, notchHarmonics?: boolean}>} saved -
 *   The saved filters per channel type; anything left out or not usable is off.
 * @param {number} fs - Sampling frequency in Hz.
 * @returns {Record<string, {highPass: number|null, lowPass: number|null, notch: number|null, notchHarmonics: boolean}>}
 *   Filters for every channel type.
 */
export function toGlobalFilters(saved, fs) {
  const nyquist = fs / 2;
  const frequencyOrNull = (value) =>
    Number.isFinite(value) && value >= 0 ? Math.min(value, nyquist) : null;
  return Object.fromEntries(
    Object.keys(DEFAULT_GLOBAL_FILTERS).map((type) => {
      const highPass = frequencyOrNull(saved[type]?.highPass);
      const lowPass = frequencyOrNull(saved[type]?.lowPass);
      return [
        type,
        {
          highPass,
          lowPass: lowPass === null ? null : Math.max(lowPass, highPass ?? 0),
          notch: frequencyOrNull(saved[type]?.notch) || null, // 0 is off too
          notchHarmonics: saved[type]?.notchHarmonics === true,
        },
      ];
    })
  );
}

/**
 * The global filters as a scene saves them: the opposite of toGlobalFilters.
 *
 * @param {Record<string, {highPass: number|null, lowPass: number|null, notch: number|null, notchHarmonics: boolean}>} globalFilters -
 *   The filters per channel type.
 * @returns {Record<string, Object>} Only what's on, so {} without any filter.
 */
export function getSavedGlobalFilters(globalFilters) {
  return Object.fromEntries(
    Object.entries(globalFilters)
      .map(([type, filters]) => [
        type,
        // Off is null, or false for the harmonics. Not falsy: 0 Hz is a filter setting too
        Object.fromEntries(
          Object.entries(filters).filter(([, value]) => value !== null && value !== false)
        ),
      ])
      .filter(([, filters]) => Object.keys(filters).length > 0)
  );
}

/**
 * Clears the filters of a loaded montage's rows that equal their type's global filter, so those
 * rows follow the global one. For a scene's montage, whose global filters are known: a montage
 * file holds each row's effective filters (see extractGlobalFilters, which guesses them instead).
 *
 * @param {Array<{channel: string, highPass: number|null, lowPass: number|null, notch: number|null}>} rows -
 *   The montage rows, in the recording's channel spelling.
 * @param {Record<string, {type: string}>} channelSettings - Per-channel settings, with the
 *   montage's own channel types already applied; a channel without settings counts as eeg.
 * @param {Record<string, {highPass: number|null, lowPass: number|null, notch: number|null}>} globalFilters -
 *   The global filters per channel type.
 * @returns {Array} Copies of `rows`; other values are kept, as the row's own filters.
 */
export function clearGlobalRowFilters(rows, channelSettings, globalFilters) {
  return rows.map((row) => {
    const typeFilters = globalFilters[channelSettings[row.channel]?.type ?? 'eeg'];
    const clearedRow = { ...row };
    for (const field of ['highPass', 'lowPass', 'notch']) {
      if (row[field] === typeFilters?.[field]) clearedRow[field] = null;
    }
    return clearedRow;
  });
}

/**
 * Recognises a loaded montage's global filters — the inverse of resolveRowFilters. Save writes
 * each row's effective filters, so a value shared by every row of a channel type is that type's
 * global filter. Each field is checked on its own, like resolveRowFilters resolves each field
 * on its own; a lifted value is cleared from the rows, which then follow the global filter.
 *
 * Only set values are lifted: a field that's null on every row (e.g. a montage file without
 * filters) is left alone, as are types without rows in the montage and `notchHarmonics`, which
 * montage files don't store. The result is a partial update, to merge into the current global
 * filters per type, e.g. for rows where every eeg row has high-pass 0.5 and notch 50 but the
 * low-pass differs:
 *   { eeg: { highPass: 0.5, notch: 50 } }
 *
 * @param {Array<{channel: string, highPass: number|null, lowPass: number|null, notch: number|null}>} rows -
 *   The montage rows, in the recording's channel spelling (see remapMontageToRecording). Other
 *   row fields are copied over unchanged.
 * @param {Record<string, {type: string}>} channelSettings - Per-channel settings, keyed by
 *   channel name, with the montage's own channel types already applied; a channel without
 *   settings counts as eeg.
 * @returns {{clearedRows: Array, extractedGlobalFilters: Record<string, {highPass?: number, lowPass?: number, notch?: number}>}}
 *   - `clearedRows`: copies of `rows` with every lifted field set to null; `rows` itself is unchanged.
 *   - `extractedGlobalFilters`: per type, only the lifted fields; a type is listed only when at least one
 *     field was lifted, so a montage without shared filters gives `{}`.
 */
export function extractGlobalFilters(rows, channelSettings) {
  let extractedGlobalFilters = {};
  // Each row's channel type, in the same order as rows; a channel without settings counts as
  // eeg, like in the display rows
  const rowTypes = rows.map((row) => channelSettings[row.channel]?.type ?? 'eeg');
  // Only the types that have rows in this montage — the others are left as they are
  const uniqueTypes = [...new Set(rowTypes)];

  // Extract global filters from montage rows, i.e. filter values when for each type all the
  // highPass AND/OR lowPass AND/OR notch are the same
  for (let iType = 0; iType < uniqueTypes.length; iType++) {
    const type = uniqueTypes[iType];
    const typeRows = rows.filter((_, iRow) => rowTypes[iRow] === type);

    // Lift a field only when all rows share the same, non-null value. A montage file without
    // filters (e.g. a bundled template) loads as null on every row, and lifting that would turn
    // off the user's global filters. Fields not lifted are left out, so they keep their current
    // global value.
    const liftedFilters = {};
    for (const field of ['highPass', 'lowPass', 'notch']) {
      const values = [...new Set(typeRows.map((row) => row[field]))];
      if (values.length === 1 && values[0] != null) liftedFilters[field] = values[0];
    }

    // A type is only listed when it has at least one lifted field, for the same reason
    if (Object.keys(liftedFilters).length > 0) extractedGlobalFilters[type] = liftedFilters;
  }

  // If there is a Global Filter value set for a type, then clear filter rows for that type's rows, so
  // they follow the global filter. Copies each row, so the rows passed in aren't changed.
  const clearedRows = rows.map((row, iRow) => {
    const typeFilters = extractedGlobalFilters[rowTypes[iRow]] ?? {};
    const clearedRow = { ...row }; // create shallow copy to not mutate the original row
    for (const field of ['highPass', 'lowPass', 'notch']) {
      if (typeFilters[field] != null) clearedRow[field] = null; // lifted, so follows global now
    }
    return clearedRow;
  });

  return { clearedRows, extractedGlobalFilters };
}

/**
 * Whether any of the given rows has at least one filter on — used to mark the Filters button
 * as active. Pass the resolved display rows (after resolveRowFilters), so both the global
 * filters and a montage row's own exceptions count. Only `null` means off; any number,
 * including 0, counts as on, since buildFilterSections applies it too.
 *
 * @param {Array<{highPass: number|null, lowPass: number|null, notch: number|null}>} rows -
 *   The resolved display rows; other row fields are ignored.
 * @returns {boolean} `true` if any row has a highPass, lowPass or notch set; `false` for an
 *   empty array or when every filter is off.
 */
export function hasActiveFilters(rows) {
  return rows.some((row) => row.highPass != null || row.lowPass != null || row.notch != null);
}

/**
 * How many samples a filter needs on each side of a sample before its edge transient has died
 * out there — used to filter only a short segment around one time point (see
 * filterChannelsAtSample) instead of the whole buffer.
 *
 * A filter's transient decays at a rate proportional to its cutoff (about 2.4 × fc for the
 * 4th-order Butterworth), so the lowest cutoff that is set takes longest: 5 / that cutoff
 * seconds, e.g. 10 s for a 0.5 Hz high-pass. That leaves the large DC offset of real EEG, which
 * the segment edge turns into a step, well below a microvolt. Never less than 1 second: the
 * notch's narrow band decays slower than 5 / f suggests (about 0.4 s to 1 % at 50 Hz).
 *
 * @param {{highPass: number|null, lowPass: number|null, notch: number|null}|undefined} typeFilters -
 *   The global filters for one channel type (`globalFilters[type]`), or `undefined` for a type
 *   without global filters; `null` on a field means that filter is off.
 * @param {number} fs - Sampling frequency in Hz.
 * @returns {number} Samples needed on each side of the sample; `fs` (1 second) when no filter
 *   is set, `Infinity` for a cutoff of 0 (the caller caps it at the buffer edges).
 */
export function getSettlingSampleCount(typeFilters, fs) {
  const frequencies = [typeFilters?.highPass, typeFilters?.lowPass, typeFilters?.notch].filter(
    (v) => v != null
  );
  // Math.min() of an empty list is Infinity, so 5 / Infinity = 0 → no filters falls to the 1 s minimum
  const lowestFreq = Math.min(...frequencies);

  const marginLengthSeconds = Math.max(1, 5 / lowestFreq); // 5/lowest freq used as window (10s for 0.5Hz), with min 1s
  return Math.ceil(marginLengthSeconds * fs); // return settling margin length in samples
}

/**
 * Filters every channel with the global filters of its type and returns the filtered value at
 * one sample — for the topography, connectome and ESI, which need one value per channel at the
 * clicked time point. Instead of the whole buffer, only a segment of getSettlingSampleCount
 * samples on each side is filtered (cut short at the buffer edges), which is milliseconds
 * instead of seconds. The result matches filtering the full buffer to well below a microvolt;
 * when the segment reaches both buffer edges it is the full buffer, so the match is exact.
 *
 * Montage rows' own filters don't apply here: these views use no montage, and need every
 * channel of a type filtered the same way for a consistent spatial map and common average.
 * The values are not referenced — the caller applies the common average afterwards, which gives
 * the same result as filtering referenced data, since both steps are linear.
 *
 * @param {Array<Float32Array|number[]|null>} channels - The raw channel buffer.
 * @param {number} sampleIndex - The sample to return, as an index into each channel.
 * @param {(string|undefined)[]} channelTypes - One channel type per `channels` index;
 *   `undefined` is treated as 'eeg', the default type for a channel without settings.
 * @param {Record<string, {highPass: number|null, lowPass: number|null, notch: number|null}>} globalFilters -
 *   The global filters per channel type.
 * @param {number} fs - Sampling frequency in Hz.
 * @returns {number[]} One filtered value per channel; the raw value for a type without filters,
 *   0 for a missing channel or sample.
 */
export function filterChannelsAtSample(channels, sampleIndex, channelTypes, globalFilters, fs) {
  return channels.map((channel, index) => {
    const value = channel?.[sampleIndex];
    if (value === undefined) return 0; // missing channel or sample

    const typeFilters = globalFilters[channelTypes[index] ?? 'eeg'];
    if (!typeFilters || !hasActiveFilters([typeFilters])) return value; // nothing to filter — skip the slice too

    // filter only the segment around sampleIndex, cut short at the buffer edges
    const settlingSampleCount = getSettlingSampleCount(typeFilters, fs);
    const start = Math.max(0, sampleIndex - settlingSampleCount);
    const end = Math.min(channel.length, sampleIndex + settlingSampleCount + 1);
    const filtered = applyMontageRowFilter(channel.slice(start, end), typeFilters, fs);
    return filtered[sampleIndex - start]; // the filtered value at sampleIndex
  });
}

/**
 * Formats one channel type's filters as a short label in the clinical band notation, e.g.
 * '0.5–40 Hz, notch 50 Hz' — shown in the topography window, so it's clear which filters its
 * voltages went through, short enough for several types to fit on one line.
 * Only `null` means off, so a filter set to 0 is listed too (buildFilterSections applies it).
 *
 * @param {{highPass: number|null, lowPass: number|null, notch: number|null, notchHarmonics?: boolean}|undefined} typeFilters -
 *   The global filters for one channel type, or `undefined` for a type without global filters.
 * @returns {string} The pass band ('0.5–40 Hz', or '> 0.5 Hz' / '< 40 Hz' with one edge),
 *   then the notch ('notch 50 Hz', or 'notch 50 Hz + harmonics' with notchHarmonics on),
 *   joined by ', '; 'unfiltered' when no filter is set (notchHarmonics alone doesn't count).
 */
export function formatFilterSummary(typeFilters) {
  const highPass = typeFilters?.highPass ?? null;
  const lowPass = typeFilters?.lowPass ?? null;
  const notch = typeFilters?.notch ?? null;
  const notchHarmonics = typeFilters?.notchHarmonics ?? false;

  const parts = [];
  // pass band: both edges as a band, one edge as "above"/"below" that cutoff
  if (highPass !== null && lowPass !== null) parts.push(`${highPass}–${lowPass} Hz`);
  else if (highPass !== null) parts.push(`> ${highPass} Hz`);
  else if (lowPass !== null) parts.push(`< ${lowPass} Hz`);
  if (notch !== null) {
    parts.push(`notch ${notch} Hz`.concat(notchHarmonics === true ? ' + harmonics' : ''));
  }
  return parts.length > 0 ? parts.join(', ') : 'unfiltered';
}
