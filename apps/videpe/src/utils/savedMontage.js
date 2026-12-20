import { toAnyWaveMontage } from '@/loaders/toMontageAnyWave';
import { clearGlobalRowFilters } from '@/utils/eegFilters';

// What has to be the same for two montage rows to look the same
const ROW_FIELDS = ['channel', 'reference', 'color', 'highPass', 'lowPass', 'notch'];

// Whether both have the same rows in the same order
const hasSameRows = (rows, otherRows) =>
  rows.length === otherRows.length &&
  rows.every((row, i) =>
    ROW_FIELDS.every((field) => (row[field] ?? null) === (otherRows[i][field] ?? null))
  );

/**
 * How a scene saves the montage and the channel types, so that loading them gives the same again.
 *
 * @param {Object} params
 * @param {Array} params.rows - the montage rows (see useMontageChannels), [] without a montage.
 * @param {string[]} params.channelNames - the recording's channel names.
 * @param {Record<string, {type: string}>} params.channelSettings - per-channel settings.
 * @param {Object} params.globalFilters - the global filters per channel type.
 * @param {'eeg'|'seeg'} params.defaultType - the type the recording's channels start with.
 * @param {Array<{id: string, rows: Array, channelTypes: Object}>} params.templates - the bundled
 *   templates for this recording (see useMontageTemplates).
 * @returns {{ montage: {template: string} | {text: string} | null, channelTypes: Object|undefined }}
 *   - `montage`: the id of a template that wasn't edited ('average' for Common Average Reference),
 *     else the text of a montage file. Null without a montage.
 *   - `channelTypes`: the types, by channel name, that the recording and the montage don't give by
 *     themselves. Undefined when there are none.
 */
export function getSavedMontage({
  rows,
  channelNames,
  channelSettings,
  globalFilters,
  defaultType,
  templates,
}) {
  let montage = null;
  let montageTypes = {}; // the channel types that loading the montage sets
  if (rows.length > 0) {
    const averageTemplate = {
      id: 'average',
      rows: channelNames.map((channel) => ({ channel, reference: 'average' })),
      channelTypes: {},
    };
    // The template that loads as these rows. One with an edited row isn't the template any more
    const template = [...templates, averageTemplate].find((candidate) =>
      hasSameRows(rows, clearGlobalRowFilters(candidate.rows, channelSettings, globalFilters))
    );
    if (template) {
      montage = { template: template.id };
      montageTypes = template.channelTypes;
    } else {
      montage = { text: toAnyWaveMontage(rows, channelSettings, globalFilters) };
      montageTypes = Object.fromEntries(
        rows.map(({ channel }) => [channel, channelSettings[channel]?.type])
      );
    }
  }

  const changedTypes = channelNames
    .map((name) => [name, channelSettings[name]?.type])
    .filter(([name, type]) => type && type !== (montageTypes[name] ?? defaultType));
  return {
    montage,
    channelTypes: changedTypes.length > 0 ? Object.fromEntries(changedTypes) : undefined,
  };
}
