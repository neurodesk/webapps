import { parseElectrodeContactName } from './intracranialDetection';
import { normalizeChannelName } from './eegTopographyUtils';
import { getTukeyWindow, applyMontageRowFilter, resolveRowFilters } from './eegFilters';
import { yieldToMain } from './yieldToMain';
import { DEFAULT_GLOBAL_FILTERS, getReferenceChannelsByType } from './channelTypes';
import { filterRowsInWorkers } from './eegFilterWorkerPool';

// Once a filtering pass has worked this long without pausing, it yields to the browser — keeps
// each uninterrupted block comfortably under one frame (~16ms) so the app stays responsive
const FILTER_FRAME_BUDGET_MS = 8;

// Fixed id of the EEG loading toast, so its loading/success/error states update in place rather
// than stacking. Shared by the EEG intake, which shows it from the drop while the recording's
// header is read, and EegViewer, which takes it over while the first data loads.
export const EEG_LOADING_TOAST_ID = 'eeg-buffer-loading';

// ─── EEG channel referencing ──────────────────────────────────────────────────────────
//
// Two independent pipelines re-reference EEG channels, each in its own way:
//
//              raw channels + channelSettings (types, bad flags)
//                 │                                │
//                 ▼                                ▼
//   computeReferenceSeriesByType          filterChannelsAtSample (eegFilters.js)
//   → { average, median } per type, over  (each channel, only around the clicked
//   the whole buffer, computed ONCE        sample, with its type's global filters)
//   (only the series in use — see                  │
//   getNeededReferenceSeries)                      ▼
//                 │                        subtract the average of the good channels
//                 ▼                        of the same type at that one sample
//   deriveMontageRowSamples               (always, via useTimepointSnapshot)
//   (subtract from ONE row's channel,              │
//    per-row reference/mode), then filter          │
//                 │                                │
//                 ▼                                ▼
//            waveform plot             topoVoltages / connectome / ESI
//
// Both use the same channels for the average (see getReferenceChannelsByType): the good ones of
// the channel's own type. Channels of type Other are never average- or median-referenced.
//
// Neither side knows about the other's output — montage rows never feed topography/
// connectome/ESI, which always uses the common-average reference (never user-selectable).
// The snapshot filters before referencing, so it can't use the raw average series; the
// result is the same as referencing first, since both steps are linear.

/**
 * Computes the shared reference series everything below subtracts from channels set to
 * 'average'/'median' — one series per mode, computed once from `nonBadChannels` (the
 * caller has already excluded bad channels, since a bad channel's own noise/artifacts
 * shouldn't skew what everything else is referenced against, and channels of another type, see
 * computeReferenceSeriesByType).
 *
 * Each series is only computed when requested (see getNeededReferenceSeries) — on a large
 * buffer the median in particular is expensive, so skipping an unused one matters.
 *
 * @param {number[][]} nonBadChannels - one array of samples per non-bad channel; all
 *   channels must have the same length.
 * @param {{ needsAverage?: boolean, needsMedian?: boolean }} [needed] - which series to
 *   compute; both by default.
 * @returns {{ average: number[]|null, median: number[]|null }} one value per sample,
 *   averaged/medianed across channels; null for a series that wasn't requested, and both
 *   null when there are no channels to reference against (e.g. every channel is marked bad).
 */
export function computeReferenceSeries(
  nonBadChannels,
  { needsAverage = true, needsMedian = true } = {}
) {
  if (nonBadChannels.length === 0) return { average: null, median: null };
  return {
    average: needsAverage ? computeAverageSeries(nonBadChannels) : null,
    median: needsMedian ? computeMedianSeries(nonBadChannels) : null,
  };
}

/**
 * Computes the reference series (see computeReferenceSeries) separately for each channel type,
 * so an ECG or SEEG channel doesn't end up in the reference of the EEG channels.
 *
 * @param {number[][]} channels - one array of samples per channel, including bad ones.
 * @param {(string|undefined)[]} channelTypes - one type per channel.
 * @param {boolean[]} badChannelFlags - one bad flag per channel.
 * @param {{ needsAverage?: boolean, needsMedian?: boolean }} [needed] - see computeReferenceSeries.
 * @returns {Object<string, {average: number[]|null, median: number[]|null}>} the series per type,
 *   only for the types that have a reference (see getReferenceChannelsByType).
 */
export function computeReferenceSeriesByType(channels, channelTypes, badChannelFlags, needed) {
  const indicesByType = getReferenceChannelsByType(channelTypes, badChannelFlags);
  return Object.fromEntries(
    Object.entries(indicesByType).map(([type, indices]) => [
      type,
      computeReferenceSeries(
        indices.map((index) => channels[index]),
        needed
      ),
    ])
  );
}

// Channel-by-channel (not time-point-by-time-point), so each channel's samples are read in
// order — much faster than gathering all channels' values per time point.
function computeAverageSeries(channels) {
  const nSamples = channels[0].length;
  const series = new Array(nSamples).fill(0);
  // sum all channels' values at each time point
  for (const chan of channels) {
    for (let iSample = 0; iSample < nSamples; iSample++) {
      series[iSample] += chan[iSample];
    }
  }
  // divide each time point's sum by the channel count to get the average
  for (let iSample = 0; iSample < nSamples; iSample++) {
    series[iSample] /= channels.length;
  }
  return series;
}

// Reuses one scratch array for every time point, and finds the middle value with
// selectKthSmallest instead of fully sorting all channels' values each time.
function computeMedianSeries(channels) {
  const nChannels = channels.length;
  const nSamples = channels[0].length;
  // position of the middle value once sorted (the upper of the two middles for an even count)
  const mid = Math.floor(nChannels / 2);
  // created once and overwritten for every time point, instead of a new array each time
  const scratch = new Float64Array(nChannels);
  const series = new Array(nSamples); // one median value per time point
  for (let iSample = 0; iSample < nSamples; iSample++) {
    // copy every channel's value at this time point into the scratch array
    for (let ch = 0; ch < nChannels; ch++) scratch[ch] = channels[ch][iSample];
    // find the value that would sit at position `mid` if the scratch array were sorted
    const upperMiddle = selectKthSmallest(scratch, mid);
    if (nChannels % 2 === 1) {
      // odd channel count: there is exactly one middle value, which is the median
      series[iSample] = upperMiddle;
    } else {
      // even channel count: the median is the average of the two middle values
      // selectKthSmallest leaves every value left of `mid` <= the upper middle, so the lower
      // middle value is simply the largest of those
      let lowerMiddle = scratch[0];
      for (let i = 1; i < mid; i++) if (scratch[i] > lowerMiddle) lowerMiddle = scratch[i];
      series[iSample] = (lowerMiddle + upperMiddle) / 2;
    }
  }
  return series;
}

// Quickselect: partially reorders `values` in place until values[k] holds the value that
// would be at index k if sorted, with smaller-or-equal values left of it. On average this
// touches each value about twice, instead of the many passes a full sort needs.
//
// Example: the median of [7, 1, 9, 2, 4] is the value at k = 2 (counting from 0) once sorted.
//   The pivot is always the value at the middle position of the part still being looked at.
//   pivot 9:  smaller left, larger right  → [7, 1, 4, 2, 9]
//             k = 2 is in the left part    → keep [7, 1, 4, 2], drop [9]
//   pivot 1:  smaller left, larger right  → [1, 7, 4, 2]
//             k = 2 is in the right part   → keep [7, 4, 2] (positions 1-3), drop [1]
//   pivot 4:  smaller left, larger right  → [2, 4, 7]
//             the pivot itself landed on position 2 → done: everything left of it is
//             smaller and everything right of it is larger, so 4 already sits exactly
//             where it would in the fully sorted array
//   result: [1, 2, 4, 7, 9] → values[2] = 4 is the median
function selectKthSmallest(values, k) {
  // [left, right] is the part of the array that still has to be sorted out; it starts as the whole array
  let left = 0;
  let right = values.length - 1;
  while (left < right) {
    // pick the value in the middle of the remaining part as the pivot
    const pivot = values[Math.floor((left + right) / 2)];
    // i walks in from the left, j from the right
    let i = left;
    let j = right;
    // move values smaller than the pivot to the left side and larger ones to the right side
    while (i <= j) {
      while (values[i] < pivot) i++; // skip values already on the correct (left) side
      while (values[j] > pivot) j--; // skip values already on the correct (right) side
      // values[i] belongs on the right and values[j] on the left: swap them
      if (i <= j) {
        const tmp = values[i];
        values[i] = values[j];
        values[j] = tmp;
        i++;
        j--;
      }
    }
    // now everything up to j is <= pivot and everything from i onward is >= pivot:
    // keep only the side that contains position k and throw the other side away
    if (k <= j) right = j;
    else if (k >= i) left = i;
    else break; // k landed among values equal to the pivot — already in place
  }
  // the remaining part has shrunk to position k alone, which now holds the kth smallest value
  return values[k];
}

/**
 * Decides which reference series are actually used right now, so computeReferenceSeriesByType
 * can skip the rest.
 *
 * Only the montage rows use these series — the topography/connectome/ESI snapshot takes its
 * own average at the clicked sample (see useTimepointSnapshot).
 *
 * @param {{ referenceMode: 'average'|'median'|null }[]} displayRows - from buildMontageDisplayRows.
 * @returns {{ needsAverage: boolean, needsMedian: boolean }}
 */
export function getNeededReferenceSeries(displayRows) {
  return {
    // needsAverage (boolean): needed only when any row references Avg
    needsAverage: displayRows.some((row) => row.referenceMode === 'average'),
    // needsMedian (boolean): needed only when any row references Med
    needsMedian: displayRows.some((row) => row.referenceMode === 'median'),
  };
}

// Reference values a montage row can carry besides a real channel name — resolved against
// computeReferenceSeriesByType's shared series, not a channel index (see deriveMontageRowSamples).
const REFERENCE_LABELS = { average: 'Avg', median: 'Med' };
export const SPECIAL_REFERENCES = Object.keys(REFERENCE_LABELS);

/**
 * Whether a montage row can be drawn for this recording: its channel exists, and so does its
 * reference, unless that's referential (none) or an average/median. Exact name comparison —
 * see remapMontageToRecording for loading a montage spelled differently from the recording.
 *
 * @param {{channel: string, reference: string|null}} row
 * @param {string[]} channelNames - the recording's channel names.
 * @returns {boolean}
 */
export function isMontageRowDrawable(row, channelNames) {
  return (
    channelNames.includes(row.channel) &&
    (!row.reference ||
      SPECIAL_REFERENCES.includes(row.reference) ||
      channelNames.includes(row.reference))
  );
}

/**
 * Rewrites a montage's channel names to the recording's own spelling, so a montage written
 * with `Fp1` works on a recording with `FP1` or `EEG Fp1-Ref`. Everything after this point
 * (buildMontageDisplayRows, channelSettings' keys, ...) compares names exactly, so this is the
 * one conversion needed when a montage enters the app. Unambiguous, because a recording whose
 * names collide after normalizeChannelName is rejected at load (findDuplicateChannelNames).
 * Names not in the recording stay as they are, for the "recording is missing" warning.
 *
 * @param {{rows: Array<{channel: string, reference: string|null}>, channelTypes: Object}} montage
 *   a parsed montage, see parseMontageText.
 * @param {string[]} channelNames - the recording's channel names.
 * @param {Object<string, string>} [tenTwentyToChannel] - the recording's name for each 10-20
 *   name a montage uses, when the recording names it differently, e.g. `{ F8: 'E2' }`.
 * @returns {{rows: Array, channelTypes: Object}} the same montage in the recording's spelling.
 */
export function remapMontageToRecording(
  { rows, channelTypes },
  channelNames,
  tenTwentyToChannel = {}
) {
  // normalise the recording channel names
  const recordingNames = new Map(channelNames.map((name) => [normalizeChannelName(name), name]));
  // the aliases' names are normalised here, so a table can use the normal spelling ({ F8: 'E2' })
  const aliases = new Map(
    Object.entries(tenTwentyToChannel).map(([name, alias]) => [normalizeChannelName(name), alias])
  );

  // finds the recording's spelling of a montage name; returns the name unchanged if there's no match
  function toRecordingName(name) {
    const normalizedName = normalizeChannelName(name);
    // 1. the recording has the name itself?
    const recordingName = recordingNames.get(normalizedName);
    if (recordingName !== undefined) return recordingName;

    // 2. otherwise: does the name have an alias?
    const alias = aliases.get(normalizedName);
    if (alias !== undefined) {
      // 3. if so: does the recording have that alias?
      return recordingNames.get(normalizeChannelName(alias)) ?? name;
    }
    // if not, just return name
    return name;
  }
  // resolve the montage row name to that of the recording name (if possible)
  // this excludes direct matches with the SPECIAL_REFERENCES
  const remappedRows = rows.map((row) => ({
    ...row,
    channel: toRecordingName(row.channel),
    reference:
      row.reference && !SPECIAL_REFERENCES.includes(row.reference)
        ? toRecordingName(row.reference)
        : row.reference,
  }));

  return {
    rows: remappedRows,
    channelTypes: Object.fromEntries(
      Object.entries(channelTypes).map(([name, type]) => [toRecordingName(name), type])
    ),
  };
}

/**
 * Turns the montages saved in a recording (provider.montages, only TRC files have them, see
 * loadEegTrc) into montage dropdown entries, like useMontageTemplates does for the bundled
 * ones: in the recording's spelling, and only those with at least one row that can be drawn.
 * Unlike the bundled templates they're also offered for SEEG: they were made for this recording.
 *
 * @param {Array<{name: string, rows: Array, channelTypes: Object}>|undefined} montages
 * @param {string[]} channelNames - the recording's channel names.
 * @returns {Array<{id: string, name: string, rows: Array, channelTypes: Object}>} `id` is
 *   'recording-montage-<position in montages>', so it doesn't change when others are left out.
 */
export function buildRecordingMontageTemplates(montages = [], channelNames) {
  return montages
    .map((montage, i) => ({
      id: `recording-montage-${i}`,
      name: montage.name,
      ...remapMontageToRecording(montage, channelNames),
    }))
    .filter(({ rows }) => rows.some((row) => isMontageRowDrawable(row, channelNames)));
}

/**
 * Builds the rows to render in the EEG channel-plot area, resolving channel/reference
 * indices for deriveMontageRowSamples. Drops rows that are bad, or (only reachable via a
 * loaded montage file) name a channel not in channelNames — indexOf would return -1 there,
 * which deriveMontageRowSamples would crash on.
 *
 * A row with the average or median as its reference is shown without one when its channel's type
 * has none (see getReferenceChannelsByType), such as Other.
 *
 * Also resolves each row's effective filters (see resolveRowFilters): a montage row's own
 * highPass/lowPass/notch value wins, and every unset one (all of them, for the fallback rows
 * without a montage) comes from the global filters of the row's channel type. A bipolar row
 * uses its channel's type, not its reference's.
 *
 * @param {string[]} channelNames - the recording's channel names.
 * @param {Object.<string, {bad?: boolean, type?: string}>} channelSettings - per-channel
 *   settings, keyed by channel name; `bad` drops rows, `type` picks the global filters
 *   (eeg when unset).
 * @param {{
 *   id,
 *   channel: string,
 *   reference: string|null,
 *   color: string|null,
 *   highPass?: number|null,
 *   lowPass?: number|null,
 *   notch?: number|null
 * }[]} montageChannels - the configured montage rows, or `[]` to fall back to one row per
 *   non-bad channel. A `null`/missing filter value means "follow the global filter".
 * @param {Object.<string, {highPass: number|null, lowPass: number|null, notch: number|null}>} [globalFilters] -
 *   the global filters per channel type (see DEFAULT_GLOBAL_FILTERS, the default: all off).
 * @param {Object<string, string>} [channelToTenTwenty] - 10-20 name per recording channel, shown
 *   in brackets after the channel's name in the montage rows (see useMontageTemplates).
 * @returns {{
 *   id: string,
 *   name: string,
 *   channelIndex: number,
 *   referenceIndex: number|null,
 *   referenceMode: 'average'|'median'|null,
 *   channelType: string,
 *   color: string|null,
 *   highPass: number|null,
 *   lowPass: number|null,
 *   notch: number|null
 * }[]} the display rows; `highPass`/`lowPass`/`notch` are the effective settings in Hz
 *   (`null` = off), ready for filterMontageRows.
 */
export function buildMontageDisplayRows(
  channelNames,
  channelSettings,
  montageChannels,
  globalFilters = DEFAULT_GLOBAL_FILTERS,
  channelToTenTwenty = {}
) {
  // channel name with its 10-20 name in brackets, when it has one: 'E37 (Fp1)'
  const withTenTwentyName = (name) =>
    channelToTenTwenty[name] ? `${name} (${channelToTenTwenty[name]})` : name;

  // No montage set => return all non-bad channel names
  if (montageChannels.length === 0) {
    return channelNames
      .map((name, index) => ({
        id: name, // unique id of this channel
        name: name, // name to display the display row with in uPlot
        channelIndex: index, // channel index
        referenceIndex: null, // channel index of the reference (if reference not n/a, average or median)
        referenceMode: null, // if reference is average / median, this field will indicate so
        channelType: channelSettings[name]?.type ?? 'eeg', // eeg when unset
        color: null, // without montage the channels don't have a colour set
        // no montage row, so nothing overrides the global filters: they apply for this channel's type (eeg when unset)
        ...resolveRowFilters(
          { highPass: null, lowPass: null, notch: null },
          globalFilters[channelSettings[name]?.type ?? 'eeg']
        ),
      }))
      .filter(({ name }) => !channelSettings[name]?.bad);
  }

  // Montage is set:
  // the types whose channels can have the average / median as their reference
  const referenceChannelsByType = getReferenceChannelsByType(
    channelNames.map((name) => channelSettings[name]?.type),
    channelNames.map((name) => !!channelSettings[name]?.bad)
  );
  return (
    montageChannels
      // - filter out bad channels and bad references
      // note: channelSettings[row.reference] is simply undefined when reference is null/''
      .filter((row) => !channelSettings[row.channel]?.bad && !channelSettings[row.reference]?.bad)
      // filter out rows with channel/reference not present in the current recording
      .filter((row) => isMontageRowDrawable(row, channelNames))
      // - create new names: [channel] - [ref] if there is a reference, else: row.channel
      //   if row.reference === 'average'/'median': [channel] - Avg / Med
      //   each channel name followed by its 10-20 name, if it has one: E37 (Fp1) - E18 (F7)
      .map((row) => {
        const type = channelSettings[row.channel]?.type ?? 'eeg'; // the channel's type (not the reference's), default to eeg when unset
        const isSpecialReference = SPECIAL_REFERENCES.includes(row.reference);
        // no average / median for this type (e.g. Other): show the channel without a reference
        const reference =
          isSpecialReference && !referenceChannelsByType[type] ? null : row.reference;
        return {
          id: row.id,
          name: reference
            ? `${withTenTwentyName(row.channel)} - ${REFERENCE_LABELS[reference] ?? withTenTwentyName(reference)}`
            : withTenTwentyName(row.channel),
          channelIndex: channelNames.indexOf(row.channel),
          referenceIndex: reference && !isSpecialReference ? channelNames.indexOf(reference) : null,
          referenceMode: isSpecialReference ? reference : null,
          channelType: type,
          color: row.color,
          // effective highPass/lowPass/notch (Hz, null = off): the row's own value, else the global one for its type
          ...resolveRowFilters(row, globalFilters[type]),
        };
      })
  );
}

/**
 * Derives one display row's raw sample series from the raw (un-montaged) channel buffer —
 * the channel's own samples minus its reference's, or the channel as-is when the row has no
 * reference.
 *
 * @param {number[][]} channels - one array of samples per channel.
 * @param {{channelIndex: number, referenceIndex: number|null, referenceMode: string|null, channelType: string}} row -
 *   one row from buildMontageDisplayRows.
 * @param {Object<string, {average: number[]|null, median: number[]|null}>|null} [referenceSeries] -
 *   from computeReferenceSeriesByType; resolves rows whose reference is 'average'/'median'. A
 *   channel-name reference instead looks the other channel up directly via `referenceIndex`.
 * @returns {number[]} the row's re-referenced samples, or the raw channel samples when
 *   there's no reference to apply (or no series available for the row's referenceMode).
 */
export function deriveMontageRowSamples(channels, row, referenceSeries) {
  const channelSamples = channels[row.channelIndex];
  // if no reference channel and no reference mode is selected: return the channelSamples as they are
  if (row.referenceIndex === null && row.referenceMode === null) return channelSamples;

  // if reference mode is set (average / median), substract the corresponding referenceSeries from the channel
  if (row.referenceMode) {
    const series = referenceSeries?.[row.channelType]?.[row.referenceMode];
    if (!series) return channelSamples; // no channels to reference against — fall back to raw
    return channelSamples.map((v, i) => v - series[i]);
  }

  // else: substract the reference channel from the channel
  const referenceSamples = channels[row.referenceIndex];
  return channelSamples.map((v, i) => v - referenceSamples[i]);
}

/**
 * Derives (see deriveMontageRowSamples) and filters every display row's full buffered signal.
 * Filtering a big montage takes seconds, so there are two ways to keep the app responsive:
 * - Web Workers (see filterRowsInWorkers): used whenever the environment has them, which is every
 *   current browser. Rows are filtered a few at a time, outside the main thread.
 * - Main thread: the fallback, used where `Worker` doesn't exist (such as the jsdom tests) or when a
 *   worker fails (e.g. its file can't be loaded). It then filters all rows again, one at a time, and
 *   pauses (see yieldToMain) whenever it has worked `frameBudgetMs` without a break.
 *
 * @param {Float32Array[]} channels - the raw buffered samples, one array per channel.
 * @param {{ id: string, highPass: number|null, lowPass: number|null, notch: number|null }[]} displayRows -
 *   from buildMontageDisplayRows.
 * @param {Object<string, {average: number[]|null, median: number[]|null}>|null} referenceSeries -
 *   from computeReferenceSeriesByType.
 * @param {number} fs - sampling frequency in Hz.
 * @param {{ signal?: AbortSignal, frameBudgetMs?: number }} [options] - `signal` cancels the pass:
 *   workers stop right away, the main thread stops at its next pause. `frameBudgetMs` is how long
 *   the main thread works before pausing, also for the unfiltered rows when workers are used.
 * @returns {Promise<Map<string, Float32Array|Float64Array|number[]>>} each row's filtered samples,
 *   keyed by row id. A row without a filter keeps its derived samples as-is (no copy).
 * @throws {DOMException} an AbortError when `signal` is aborted.
 * @throws {Error} when the filtering itself fails on the main thread too.
 */
export async function filterMontageRows(
  channels,
  displayRows,
  referenceSeries,
  fs,
  { signal, frameBudgetMs = FILTER_FRAME_BUDGET_MS } = {}
) {
  signal?.throwIfAborted();

  // ── With Web Workers ──
  if (typeof Worker !== 'undefined') {
    const samplesByRowIndex = new Array(displayRows.length); // by index, to keep the display order
    const jobs = []; // the rows that go to the workers

    // only rows with a filter go to a worker; the others just need their reference subtracted,
    // which is done here first. Without any filter, no worker is started at all
    let burstStart = performance.now(); // when the current burst started, for the time budget
    for (let index = 0; index < displayRows.length; index++) {
      const row = displayRows[index];
      if (row.highPass !== null || row.lowPass !== null || row.notch !== null) {
        jobs.push({ index, row });
      } else {
        samplesByRowIndex[index] = deriveMontageRowSamples(channels, row, referenceSeries);
      }

      // pause after working too long without a break, same as in the main-thread loop below
      const isLastRow = index === displayRows.length - 1;
      if (!isLastRow && performance.now() - burstStart >= frameBudgetMs) {
        await yieldToMain();
        signal?.throwIfAborted();
        burstStart = performance.now();
      }
    }

    try {
      const filteredByIndex = await filterRowsInWorkers(
        jobs,
        // the reference is subtracted on the main thread, when a worker is ready for the row
        ({ row }) => deriveMontageRowSamples(channels, row, referenceSeries),
        fs,
        { signal }
      );
      signal?.throwIfAborted();

      // put the filtered rows between the unfiltered ones, then key everything by row id
      for (const [index, samples] of filteredByIndex) samplesByRowIndex[index] = samples;
      return new Map(displayRows.map((row, index) => [row.id, samplesByRowIndex[index]]));
    } catch (error) {
      signal?.throwIfAborted(); // cancelled on purpose: stop here, don't filter on the main thread
      console.warn('EEG filter workers failed, filtering on the main thread instead:', error);
    }
  }

  // ── Without Web Workers, or after one failed: the original filtering, on the main thread ──
  // one Tukey window shared by every row (they all have the buffer's length), only built when
  // some row actually has a filter to apply it to
  const hasAnyFilter = displayRows.some(
    (row) => row.highPass !== null || row.lowPass !== null || row.notch !== null
  );
  const window = hasAnyFilter ? getTukeyWindow(channels[0].length + fs, 0.1) : undefined;

  const samplesByRowId = new Map();
  let burstStart = performance.now(); // when the current burst started, for the time budget
  for (let iRow = 0; iRow < displayRows.length; iRow++) {
    const row = displayRows[iRow];
    const raw = deriveMontageRowSamples(channels, row, referenceSeries);
    samplesByRowId.set(row.id, applyMontageRowFilter(raw, row, fs, window));

    // worked long enough without a break: pause, then stop here if a newer pass replaced this one
    // (no pause after the last row — there's nothing left to do, so just finish)
    const isLastRow = iRow === displayRows.length - 1;
    if (!isLastRow && performance.now() - burstStart >= frameBudgetMs) {
      await yieldToMain();
      signal?.throwIfAborted();
      burstStart = performance.now();
    }
  }

  return samplesByRowId;
}

/**
 * Picks a y-scale that fits the given rows' amplitudes — used once on file load so
 * recordings with very different gains all open at a readable zoom level. Takes each row's
 * max absolute voltage, then the median of those, so a single artifact-heavy channel can't
 * shrink every other channel to a flat line.
 *
 * A plain loop rather than Math.max(...samples): spreading a buffer of hundreds of thousands
 * of samples into function arguments exceeds the engine's argument limit and throws.
 *
 * @param {(number[]|Float32Array|Float64Array)[]} rows - one array of samples per display row.
 * @returns {number|null} the y-scale, or null when there's no signal to fit (no rows, or
 *   all empty/zero), in which case the caller should keep its current scale.
 */
export function computeAutoYScale(rows) {
  // find the max absolute voltage in each channel
  const maxAbsPerRow = [];
  for (const samples of rows) {
    if (samples.length === 0) continue;
    let maxAbs = 0;
    for (let i = 0; i < samples.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(samples[i]));
    }
    maxAbsPerRow.push(maxAbs);
  }
  // take the median maxAbs to avoid high outliers in a channel to determine the auto Yscale
  maxAbsPerRow.sort((a, b) => a - b);
  const median = maxAbsPerRow[Math.floor(maxAbsPerRow.length / 2)];
  return median > 0 ? median : null;
}

/**
 * Compares two channel names for display ordering. Contact-shaped names ("E1", "E9", "b'7")
 * sort by their electrode group (case-insensitive prefix, apostrophe included) and then
 * numerically by contact number — so "E9" sorts before "E99" and "E100", where a plain string
 * compare would put "E100" and "E99" ahead of "E9". Falls back to plain localeCompare when
 * either name isn't contact-shaped (e.g. "ECG"), so non-electrode channels still sort somewhere
 * sensible instead of the comparator throwing or treating them as equal.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} negative/zero/positive, suitable for Array.prototype.sort.
 */
export function compareChannelNamesNaturally(a, b) {
  const parsedA = parseElectrodeContactName(a);
  const parsedB = parseElectrodeContactName(b);
  // one of them doesn't fit the SEEG electrode name pattern: do normal string compare
  if (!parsedA || !parsedB) return a.localeCompare(b);
  // else first compare groups and if the same group then compare numberInGroup
  return parsedA.group !== parsedB.group
    ? parsedA.group.localeCompare(parsedB.group)
    : parsedA.numberInGroup - parsedB.numberInGroup;
}

/**
 * Builds one bipolar reference per SEEG channel — contact N takes contact N+1 of its own
 * electrode group (matching prefix, so e.g. "B" and "B'" never cross-pair) as its reference,
 * only when that exact next contact exists (a gap is never bridged — see the "never skips a
 * missing contact" test). A contact with no such next-in-group partner comes back in
 * `monopolar` instead of `references`, for the caller to decide whether to keep it
 * unreferenced or drop it. EEG/Other-typed channels, and SEEG channels whose name isn't
 * contact-shaped (parseElectrodeContactName returns null), are left out of both entirely —
 * the former were never eligible, the latter have nothing to pair on.
 *
 * @param {string[]} channelNames - the recording's channel names.
 * @param {Object.<string, {type?: string}>} channelSettings - per-channel settings, keyed
 *   by channel name; a missing entry is treated as 'eeg' (never SEEG).
 * @returns {{ references: Map<string, string>, monopolar: string[] }} `references` maps
 *   each paired SEEG contact name to its N+1 reference; `monopolar` lists SEEG contacts
 *   with no such partner.
 */
export function buildSeegBipolarReferences(channelNames, channelSettings) {
  function isSeeg(name) {
    const type = channelSettings[name]?.type ?? 'eeg'; // fall back to 'eeg' when no type is set
    return type === 'seeg'; // channel type equal to 'seeg'?
  }

  // Index every SEEG contact by group and number up front: group -> Map(numberInGroup ->
  // channel name). channelNames isn't guaranteed to list contacts in numeric order, so a
  // single forward pass couldn't reliably answer "does B2 exist?" while standing on B1 —
  // this index lets the second pass below look that up in one step, in any channel order.
  const groups = new Map();
  for (const name of channelNames) {
    if (!isSeeg(name)) continue; // EEG/Other channels never enter the index

    const parsed = parseElectrodeContactName(name); // parse SEEG channel name, 'B1' in to group: 'B' and numberInGroup: '1'
    if (!parsed) continue; // not SEEG shaped name (e.g. "GND") — nothing to index it under => skip
    if (!groups.has(parsed.group)) groups.set(parsed.group, new Map()); // if new group is spotted, add a new inner map for the numberInGroup

    const group = groups.get(parsed.group); // get inner map of the group
    if (!group.has(parsed.numberInGroup)) group.set(parsed.numberInGroup, name); // if the group doesn't have this channel number add it, if not skip it => first name wins on a duplicate number
  }

  // Use the groups to find the adjecent channels (only the N+1 channel) within a group to set as ref
  const references = new Map();
  const monopolar = [];
  for (const name of channelNames) {
    if (!isSeeg(name)) continue; // EEG/Other channels: skip entirely, not even added to monopolar

    const parsed = parseElectrodeContactName(name); // again parse the SEEG channel name into group and numberInGroup
    if (!parsed) {
      monopolar.push(name); // SEEG but not contact-shaped — nothing to pair it on
      continue;
    }
    const nextName = groups.get(parsed.group)?.get(parsed.numberInGroup + 1); // exact N+1 in the same group, or undefined
    if (nextName)
      references.set(name, nextName); // paired: N references N+1
    else monopolar.push(name); // no exact N+1 in this group — last contact, or a gap
  }

  return { references, monopolar };
}

/**
 * Resolves the 3D position a display row's channel-name label should move the NiiVue
 * crosshair to when clicked. A plain (unreferenced, or average/median-referenced) row
 * jumps to its own channel's electrode position; a bipolar row (referenced to another
 * real channel) jumps to the midpoint between the two electrodes instead.
 *
 * @param {{channelIndex: number, referenceIndex: number|null}} row - one row from
 *   buildMontageDisplayRows.
 * @param {{channelIdx: number, name: string, pos: {x:number,y:number,z:number}}[]} matched -
 *   from matchChannelsToPositions.
 * @returns {{x:number,y:number,z:number}|null} the position to move the crosshair to, or
 *   null when the row's own channel has no matched electrode position (a reference
 *   channel with no matched position just falls back to the primary channel's own
 *   position, rather than returning null).
 */
export function getRowCrosshairPosition(row, matched) {
  const channel = matched.find((channel) => channel.channelIdx === row.channelIndex);
  const reference = matched.find((channel) => channel.channelIdx === row.referenceIndex);

  if (channel === undefined) return null; // if channel is empty, return null
  const channelPos = channel.pos;

  if (reference === undefined) {
    // if reference is empty, then return the channel position
    return channelPos;
  }

  const referencePos = reference.pos;
  return {
    // if both channel and reference are in matched, then return the midpoint between the two electrodes
    x: (channelPos.x + referencePos.x) / 2,
    y: (channelPos.y + referencePos.y) / 2,
    z: (channelPos.z + referencePos.z) / 2,
  };
}

/**
 * Formats a timeline position for the scrubber's hover tooltip. Under a minute it stays in
 * seconds with one decimal (`42.3 s`), matching the x-axis. From one minute on it switches to
 * a clock (`2:05`, `1:33:50`) — far easier to place in a long recording than `5630 s` — and
 * keeps the whole seconds as a separate part so the value still lines up with the x-axis after
 * a jump. The parts are returned separately so the tooltip can show the seconds dimmed.
 * @param {number} seconds - timeline position in seconds (≥ 0).
 * @returns {{time: string, seconds: string|null}} e.g. `{time: '42.3 s', seconds: null}`,
 *   `{time: '2:05', seconds: '125 s'}`, `{time: '1:33:50', seconds: '5630 s'}`.
 */
export function formatTimelineTime(seconds) {
  // Decide the format on the rounded value, so 59.96 s becomes "1:00" rather than "60.0 s"
  const tenths = Math.round(seconds * 10) / 10;
  if (tenths < 60) return { time: `${tenths.toFixed(1)} s`, seconds: null };

  // Clock and whole seconds share one rounded value, so they always agree
  // (and 3599.6 s carries into "1:00:00" instead of "59:60").
  const whole = Math.round(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = String(whole % 60).padStart(2, '0');
  const clock =
    hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
  return { time: clock, seconds: `${whole} s` };
}

/**
 * Where to center a tooltip so it stays within a bar's ends: on the cursor while it fits, and
 * stopped at either end once it would stick out past it. A tooltip wider than the bar is
 * aligned with the bar's start.
 * @param {number} center - the cursor's x position, in px.
 * @param {number} width - the tooltip's width, in px.
 * @param {number} min - x position of the bar's start, in px (same coordinate space as center).
 * @param {number} max - x position of the bar's end, in px.
 * @returns {number} the x position to center the tooltip on, in px.
 */
export function clampTooltipCenter(center, width, min, max) {
  const half = width / 2;
  return Math.max(min + half, Math.min(max - half, center));
}
