// The types the data channels in the EEG Viewer can have.
// The type depends which options are available for those recording rows,
// e.g. (global) filtering options, if an EEG topography/3D connectome can be build from it, etc.
export const TYPE_LIST = {
  eeg: 'EEG',
  seeg: 'SEEG',
  other: 'Other',
};
// Canonical grouping order for Sort by Type — clinical convention (eeg, then seeg, then
// other), not alphabetical (which would separate seeg from eeg).
export const TYPE_ORDER = Object.keys(TYPE_LIST);

// The types that can have the average or median as their reference. Not Other: it's a mix of
// different signals (ECG, EOG, triggers), so an average of those has no meaning.
export const AVERAGE_REFERENCE_TYPES = ['eeg', 'seeg'];

// all filters off for every known channel type
export const DEFAULT_GLOBAL_FILTERS = Object.fromEntries(
  Object.keys(TYPE_LIST).map((type) => [
    type,
    { highPass: null, lowPass: null, notch: null, notchHarmonics: false },
  ])
);

/**
 * Counts the recording's channels per channel type, so the Global Filters window can show
 * which types actually have channels (a type's global filter only affects channels of that
 * type). A channel without settings counts as eeg, the same fallback the display rows use.
 *
 * @param {string[]} channelNames - The recording's channel names.
 * @param {Object<string, {type: string}>} channelSettings - Per-channel settings, keyed by
 *   channel name; entries for names not in channelNames are ignored.
 * @returns {Object<string, number>} A count for every TYPE_LIST type, 0 when it has no channels.
 */
export function countChannelsByType(channelNames, channelSettings) {
  const counts = Object.fromEntries(TYPE_ORDER.map((type) => [type, 0]));
  channelNames.forEach((name) => {
    const type = channelSettings[name]?.type ?? 'eeg';
    if (type in counts) counts[type] += 1; // skip a type not in TYPE_LIST instead of making NaN
  });
  return counts;
}

/**
 * Finds the channels that make up the average or median reference, per channel type: the good
 * channels of that type. Used for the traces and for the topography/3D electrodes/ESI snapshot.
 *
 * @param {(string|undefined)[]} channelTypes - One type per channel; undefined counts as eeg.
 * @param {boolean[]} badChannelFlags - One bad flag per channel.
 * @returns {{ eeg?: number[], seeg?: number[] }} The channel indices per type. A type that has no
 *   such reference is left out: Other, or one without good channels. Its channels are then used as
 *   they are.
 */
export function getReferenceChannelsByType(channelTypes, badChannelFlags) {
  const indicesByType = {};
  for (const type of AVERAGE_REFERENCE_TYPES) {
    const indices = channelTypes.flatMap((channelType, index) =>
      (channelType ?? 'eeg') === type && !badChannelFlags[index] ? [index] : []
    );
    if (indices.length > 0) indicesByType[type] = indices;
  }
  return indicesByType;
}
