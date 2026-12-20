import { describe, it, expect } from 'vitest';

import {
  TYPE_LIST,
  TYPE_ORDER,
  DEFAULT_GLOBAL_FILTERS,
  countChannelsByType,
  getReferenceChannelsByType,
} from '@/utils/channelTypes';

describe('TYPE_ORDER', () => {
  it('has the exact same entries as TYPE_LIST', () => {
    // order-insensitive: TYPE_ORDER may be reordered on purpose, but must not miss or add a type
    expect([...TYPE_ORDER].sort()).toEqual(Object.keys(TYPE_LIST).sort());
  });
});

describe('DEFAULT_GLOBAL_FILTERS', () => {
  it('has exactly one entry per TYPE_LIST type', () => {
    expect(Object.keys(DEFAULT_GLOBAL_FILTERS)).toEqual(Object.keys(TYPE_LIST));
  });

  it('defaults every type to all filters off (null), with the notch harmonics off too', () => {
    Object.keys(TYPE_LIST).forEach((type) => {
      expect(DEFAULT_GLOBAL_FILTERS[type]).toEqual({
        highPass: null,
        lowPass: null,
        notch: null,
        notchHarmonics: false, // the user turns these on deliberately
      });
    });
  });
});

describe('countChannelsByType', () => {
  it('returns 0 for every TYPE_LIST type when there are no channels', () => {
    expect(countChannelsByType([], {})).toEqual({ eeg: 0, seeg: 0, other: 0 });
  });

  it('counts the channels per type', () => {
    const channelNames = ['Fp1', 'Fp2', 'A1', 'ECG'];
    const channelSettings = {
      Fp1: { type: 'eeg' },
      Fp2: { type: 'eeg' },
      A1: { type: 'seeg' },
      ECG: { type: 'other' },
    };
    expect(countChannelsByType(channelNames, channelSettings)).toEqual({
      eeg: 2,
      seeg: 1,
      other: 1,
    });
  });

  it('counts a channel without settings as eeg', () => {
    expect(countChannelsByType(['Fp1'], {})).toEqual({ eeg: 1, seeg: 0, other: 0 });
  });

  it('ignores channels in channelSettings that are not in channelNames', () => {
    const channelSettings = { Fp1: { type: 'eeg' }, Old: { type: 'seeg' } };
    expect(countChannelsByType(['Fp1'], channelSettings)).toEqual({ eeg: 1, seeg: 0, other: 0 });
  });
});

describe('getReferenceChannelsByType', () => {
  const noneBad = [false, false, false, false, false];

  it('gives EEG and SEEG channels the good channels of their own type', () => {
    const types = ['eeg', 'seeg', 'eeg', 'seeg', 'other'];
    const { eeg, seeg } = getReferenceChannelsByType(types, noneBad);
    expect(eeg).toEqual([0, 2]);
    expect(seeg).toEqual([1, 3]);
  });

  it('leaves out bad channels', () => {
    const types = ['eeg', 'eeg', 'eeg', 'seeg', 'seeg'];
    const { eeg } = getReferenceChannelsByType(types, [false, true, false, false, false]);
    expect(eeg).toEqual([0, 2]);
  });

  it('has nothing for Other, as those channels do not measure the same kind of signal', () => {
    const types = ['eeg', 'eeg', 'other', 'other', 'other'];
    expect(getReferenceChannelsByType(types, noneBad)).not.toHaveProperty('other');
  });

  it('has nothing for a type without good channels', () => {
    const types = ['eeg', 'eeg', 'seeg', 'other', 'other'];
    const result = getReferenceChannelsByType(types, [true, true, false, false, false]);
    expect(result).toEqual({ seeg: [2] });
  });

  it('counts a channel without a type as EEG', () => {
    const types = [undefined, 'eeg', 'seeg', 'seeg', 'other'];
    expect(getReferenceChannelsByType(types, noneBad).eeg).toEqual([0, 1]);
  });
});
