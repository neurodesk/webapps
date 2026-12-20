import { describe, it, expect } from 'vitest';
import { getSavedMontage } from '@/utils/savedMontage';
import { parseMontageText } from '@/loaders/parseMontageText';
import { clearGlobalRowFilters } from '@/utils/eegFilters';
import { DEFAULT_GLOBAL_FILTERS } from '@/utils/channelTypes';

const CHANNELS = ['A', 'B', 'C'];
const settings = (types = {}) =>
  Object.fromEntries(CHANNELS.map((name) => [name, { type: types[name] ?? 'eeg', bad: false }]));
const row = (channel, reference = null, changes = {}) => ({
  id: `${channel}-${reference}`,
  channel,
  reference,
  color: null,
  highPass: null,
  lowPass: null,
  notch: null,
  ...changes,
});
const BIPOLAR = { id: 'bipolar', rows: [row('A', 'B'), row('B', 'C')], channelTypes: { A: 'eeg' } };
const save = (params) =>
  getSavedMontage({
    rows: [],
    channelNames: CHANNELS,
    channelSettings: settings(),
    globalFilters: DEFAULT_GLOBAL_FILTERS,
    defaultType: 'eeg',
    templates: [BIPOLAR],
    ...params,
  });

describe('getSavedMontage', () => {
  it('gives nothing without a montage and with the default channel types', () => {
    expect(save({})).toEqual({ montage: null, channelTypes: undefined });
  });

  it('names an unedited template, and Common Average Reference', () => {
    expect(save({ rows: BIPOLAR.rows }).montage).toEqual({ template: 'bipolar' });
    const car = CHANNELS.map((name) => row(name, 'average'));
    expect(save({ rows: car }).montage).toEqual({ template: 'average' });
  });

  it('gives the text of a montage file once the template is edited in any way', () => {
    const [first, second] = BIPOLAR.rows;
    const edits = [
      [first],
      [second, first], // the order of the traces
      [{ ...first, color: 'red' }, second],
      [{ ...first, highPass: 1 }, second], // a row's own filter
    ];
    for (const rows of edits) {
      const { montage } = save({ rows });
      expect(montage).toEqual({ text: expect.any(String) });
      expect(parseMontageText(montage.text).rows).toEqual(
        rows.map(({ channel, reference, color, highPass, lowPass, notch }) => ({
          channel,
          reference,
          color,
          highPass,
          lowPass,
          notch,
        }))
      );
    }
  });

  it('gives back the same rows when it is loaded with the global filters of the scene', () => {
    const eeg = { highPass: 0.5, lowPass: 70, notch: 50, notchHarmonics: true };
    const globalFilters = { ...DEFAULT_GLOBAL_FILTERS, eeg };
    const rows = [row('A', 'B'), row('B', null, { highPass: 1 })];
    const { rows: loaded } = parseMontageText(save({ rows, globalFilters }).montage.text);
    expect(loaded[0]).toMatchObject({ highPass: 0.5, lowPass: 70, notch: 50 }); // the effective ones
    const cleared = clearGlobalRowFilters(loaded, settings(), globalFilters);
    expect(cleared.map((r) => ({ ...r, id: `${r.channel}-${r.reference}` }))).toEqual(rows);
  });

  it('gives the channel types that loading would not give', () => {
    const channelSettings = settings({ B: 'other', C: 'seeg' });
    expect(save({ channelSettings }).channelTypes).toEqual({ B: 'other', C: 'seeg' });
    // The montage file holds the types of its own rows
    expect(save({ channelSettings, rows: [row('B')] }).channelTypes).toEqual({ C: 'seeg' });
    // A template sets its channels to its own types
    const template = { ...BIPOLAR, channelTypes: { A: 'other', B: 'other' } };
    expect(
      save({ channelSettings, rows: template.rows, templates: [template] }).channelTypes
    ).toEqual({ A: 'eeg', C: 'seeg' });
  });
});
