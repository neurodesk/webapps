import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadEegBrainVision } from '@/loaders/loadEegBrainVision';
import { yieldToMain } from '@/utils/yieldToMain';

// The demux pauses between bursts via yieldToMain — replaced with an instant pause so tests
// can count pauses and run code (e.g. cancel) exactly during one.
vi.mock('@/utils/yieldToMain', () => ({ yieldToMain: vi.fn(() => Promise.resolve()) }));

// Minimal two-channel header at 200 Hz (SamplingInterval=5000 µs)
const VHDR = `; Created by test
[Common Infos]
NumberOfChannels=2
SamplingInterval=5000

[Binary Infos]
BinaryFormat=IEEE_FLOAT_32

[Channel Infos]
Ch1=Fp1,,1
Ch2=Fp2,,1
`;

const FS = 200; // 1_000_000 / SamplingInterval(5000)

// Round expected values to float32 precision, matching Float32Array storage
const f32 = (values) => Array.from(new Float32Array(values));

// MULTIPLEXED layout: [s0_ch0, s0_ch1, s1_ch0, s1_ch1, s2_ch0, s2_ch1]
// ch0 = [1, 2, 3], ch1 = [4, 5, 6]
function makeEegBuffer(values = [1, 4, 2, 5, 3, 6]) {
  const buf = new ArrayBuffer(values.length * 4);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setFloat32(i * 4, v, true)); // little-endian
  return buf;
}

// A .vhdr header File and its .eeg data File (default: 2 channels, 3 samples)
function makeFiles(vhdr = VHDR, values = undefined) {
  const headerFile = new File([vhdr], 'test.vhdr', { type: 'text/plain' });
  const dataFile = new File([makeEegBuffer(values)], 'test.eeg');
  return [headerFile, dataFile];
}

describe('loadEegBrainVision — header parsing', () => {
  it('returns the correct channel names', async () => {
    const { channelNames } = await loadEegBrainVision(...makeFiles());
    expect(channelNames).toEqual(['Fp1', 'Fp2']);
  });

  it('ignores comment lines starting with ;', async () => {
    const { channelNames } = await loadEegBrainVision(...makeFiles());
    expect(channelNames).toHaveLength(2);
  });

  it('throws when NumberOfChannels is absent', async () => {
    const bad = VHDR.replace('NumberOfChannels=2\n', '');
    await expect(loadEegBrainVision(...makeFiles(bad))).rejects.toThrow(
      /^BrainVision: .*NumberOfChannels/
    );
  });

  it('throws when NumberOfChannels is not a number', async () => {
    const bad = VHDR.replace('NumberOfChannels=2', 'NumberOfChannels=two');
    await expect(loadEegBrainVision(...makeFiles(bad))).rejects.toThrow(
      /^BrainVision: .*NumberOfChannels/
    );
  });

  it('throws when SamplingInterval is absent', async () => {
    const bad = VHDR.replace('SamplingInterval=5000\n', '');
    await expect(loadEegBrainVision(...makeFiles(bad))).rejects.toThrow(
      /^BrainVision: .*SamplingInterval/
    );
  });

  it('throws when SamplingInterval is not a number', async () => {
    const bad = VHDR.replace('SamplingInterval=5000', 'SamplingInterval=fast');
    await expect(loadEegBrainVision(...makeFiles(bad))).rejects.toThrow(
      /^BrainVision: .*SamplingInterval/
    );
  });
});

describe('loadEegBrainVision — metadata', () => {
  it('returns fs derived from SamplingInterval', async () => {
    const { fs } = await loadEegBrainVision(...makeFiles());
    expect(fs).toBe(FS);
  });

  it('returns tMax = nSamples / fs, derived from the File size', async () => {
    // data: 24 bytes, 2ch * 4 bytes = 3 samples
    const { tMax } = await loadEegBrainVision(...makeFiles());
    expect(tMax).toBeCloseTo(3 / FS, 6);
  });

  it('does not read the data file content before getChunk is called', async () => {
    const headerFile = new File([VHDR], 'test.vhdr', { type: 'text/plain' });
    const dataFile = new File([makeEegBuffer()], 'test.eeg');
    const arrayBufferSpy = vi.spyOn(dataFile, 'arrayBuffer');
    await loadEegBrainVision(headerFile, dataFile);
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });
});

describe('loadEegBrainVision — getChunk', () => {
  const setup = (values) => {
    const headerFile = new File([VHDR], 'test.vhdr', { type: 'text/plain' });
    const dataFile = new File([makeEegBuffer(values)], 'test.eeg');
    return { headerFile, dataFile };
  };

  it('returns the full recording when requesting [0, tMax]', async () => {
    const { headerFile, dataFile } = setup();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    const { timestamps, channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(timestamps)).toEqual(f32([0, 1 / FS, 2 / FS]));
    expect(Array.from(channels[0])).toEqual([1, 2, 3]);
    expect(Array.from(channels[1])).toEqual([4, 5, 6]);
  });

  it('extracts a chunk starting mid-recording with absolute timestamps', async () => {
    const { headerFile, dataFile } = setup();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    // Request samples 1..2 (skip sample 0)
    const { timestamps, channels } = await provider.getChunk(1 / FS, 3 / FS);
    expect(Array.from(timestamps)).toEqual(f32([1 / FS, 2 / FS]));
    expect(Array.from(channels[0])).toEqual([2, 3]);
    expect(Array.from(channels[1])).toEqual([5, 6]);
  });

  it('reads only the requested byte range via File.slice', async () => {
    const { headerFile, dataFile } = setup();
    const sliceSpy = vi.spyOn(dataFile, 'slice');
    const provider = await loadEegBrainVision(headerFile, dataFile);
    await provider.getChunk(1 / FS, 3 / FS);
    // sample 1..3, nChannels=2, 4 bytes/sample => stride 8 bytes/sample-time
    expect(sliceSpy).toHaveBeenCalledWith(8, 24);
  });

  it('clamps out-of-range requests to [0, tMax]', async () => {
    const { headerFile, dataFile } = setup();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    const { timestamps, channels } = await provider.getChunk(-5, 1000);
    expect(Array.from(timestamps)).toEqual(f32([0, 1 / FS, 2 / FS]));
    expect(Array.from(channels[0])).toEqual([1, 2, 3]);
    expect(Array.from(channels[1])).toEqual([4, 5, 6]);
  });

  it('handles negative signal values', async () => {
    const { headerFile, dataFile } = setup([-1, -4, -2, -5, -3, -6]);
    const provider = await loadEegBrainVision(headerFile, dataFile);
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(channels[0])).toEqual([-1, -2, -3]);
    expect(Array.from(channels[1])).toEqual([-4, -5, -6]);
  });
});

// Number formats the .eeg file can hold, with the DataView setter that writes one value
const NUMBER_FORMATS = {
  INT_16: { bytes: 2, setter: 'setInt16' },
  INT_32: { bytes: 4, setter: 'setInt32' },
  IEEE_FLOAT_32: { bytes: 4, setter: 'setFloat32' },
};

// Files of a 2-channel recording in the given number format. `channelInfos` are the two values
// after Ch1= and Ch2=, `extraLines` are added to [Common Infos].
function makeFormatFiles({
  format = 'INT_16',
  channelInfos = ['Fp1,,1', 'Fp2,,1'],
  values = [100, -400, 200, -500, 300, -600],
  extraLines = '',
}) {
  const vhdr = `[Common Infos]
NumberOfChannels=2
SamplingInterval=5000
${extraLines}

[Binary Infos]
BinaryFormat=${format}

[Channel Infos]
Ch1=${channelInfos[0]}
Ch2=${channelInfos[1]}
`;
  const { bytes, setter } = NUMBER_FORMATS[format.toUpperCase()] ?? NUMBER_FORMATS.INT_16;
  const buffer = new ArrayBuffer(values.length * bytes);
  const view = new DataView(buffer);
  values.forEach((value, i) => view[setter](i * bytes, value, true)); // little-endian
  return [new File([vhdr], 'test.vhdr'), new File([buffer], 'test.eeg')];
}

describe('loadEegBrainVision — number formats', () => {
  it.each(['INT_16', 'INT_32', 'IEEE_FLOAT_32', 'int_16'])(
    'reads the values and duration of %s data',
    async (format) => {
      const provider = await loadEegBrainVision(...makeFormatFiles({ format }));
      expect(provider.tMax).toBeCloseTo(3 / FS, 6);
      const { channels } = await provider.getChunk(0, provider.tMax);
      expect(Array.from(channels[0])).toEqual([100, 200, 300]);
      expect(Array.from(channels[1])).toEqual([-400, -500, -600]);
    }
  );

  it('reads an INT_16 chunk that starts mid-recording', async () => {
    const provider = await loadEegBrainVision(...makeFormatFiles({ format: 'INT_16' }));
    const { timestamps, channels } = await provider.getChunk(1 / FS, 3 / FS);
    expect(Array.from(timestamps)).toEqual(f32([1 / FS, 2 / FS]));
    expect(Array.from(channels[0])).toEqual([200, 300]);
    expect(Array.from(channels[1])).toEqual([-500, -600]);
  });

  it('rejects a number format it cannot read, and names it', async () => {
    const files = makeFormatFiles({ format: 'UINT_16' });
    await expect(loadEegBrainVision(...files)).rejects.toThrow(/^BrainVision: .*UINT_16/);
  });

  it('rejects a header without a BinaryFormat', async () => {
    const bad = VHDR.replace('BinaryFormat=IEEE_FLOAT_32\n', '');
    await expect(loadEegBrainVision(...makeFiles(bad))).rejects.toThrow(
      /^BrainVision: .*BinaryFormat/
    );
  });

  it('rejects big-endian data', async () => {
    const bad = VHDR.replace('[Binary Infos]\n', '[Binary Infos]\nUseBigEndianOrder=YES\n');
    await expect(loadEegBrainVision(...makeFiles(bad))).rejects.toThrow(
      /^BrainVision: .*big-endian/
    );
  });

  it('rejects data stored as text (ASCII)', async () => {
    const files = makeFormatFiles({ extraLines: 'DataFormat=ASCII' });
    await expect(loadEegBrainVision(...files)).rejects.toThrow(/^BrainVision: .*ASCII/);
  });

  it('rejects data stored channel by channel (VECTORIZED)', async () => {
    const files = makeFormatFiles({ extraLines: 'DataOrientation=VECTORIZED' });
    await expect(loadEegBrainVision(...files)).rejects.toThrow(/^BrainVision: .*VECTORIZED/);
  });

  it('accepts a header that names the supported layout', async () => {
    const files = makeFormatFiles({ extraLines: 'DataFormat=BINARY\nDataOrientation=MULTIPLEXED' });
    await expect(loadEegBrainVision(...files)).resolves.toMatchObject({ fs: FS });
  });
});

describe('loadEegBrainVision — resolution and unit', () => {
  // The first sample of both channels, stored as 100 and -400
  const loadFirstSamples = async (options) => {
    const provider = await loadEegBrainVision(...makeFormatFiles(options));
    const { channels } = await provider.getChunk(0, provider.tMax);
    return channels.map((channel) => channel[0]);
  };

  it('multiplies each channel by its own resolution', async () => {
    const samples = await loadFirstSamples({ channelInfos: ['Fp1,,0.5,µV', 'Fp2,,0.0488281,µV'] });
    expect(samples[0]).toBeCloseTo(50, 4);
    expect(samples[1]).toBeCloseTo(-19.53124, 4);
  });

  it('applies the resolution to float data too', async () => {
    const samples = await loadFirstSamples({
      format: 'IEEE_FLOAT_32',
      channelInfos: ['Fp1,,0.5', 'Fp2,,1'],
    });
    expect(samples).toEqual([50, -400]);
  });

  it.each([
    ['nV', 0.1],
    ['µV', 100], // micro sign
    ['μV', 100], // Greek mu
    ['uV', 100],
    ['mV', 1e5],
    ['V', 1e8],
  ])('converts %s to µV', async (unit, expected) => {
    const samples = await loadFirstSamples({ channelInfos: [`Fp1,,1,${unit}`, 'Fp2,,1,µV'] });
    expect(samples[0]).toBeCloseTo(expected, 4);
    expect(samples[1]).toBe(-400);
  });

  it('keeps the unit of a channel that is not a voltage', async () => {
    const samples = await loadFirstSamples({ channelInfos: ['Temp,,0.5,C', 'Fp2,,1,µV'] });
    expect(samples[0]).toBe(50);
  });

  // Without a resolution the stored values are the physical ones, and without a unit they're µV
  it.each(['Fp1', 'Fp1,,', 'Fp1,,,', 'Fp1,,1,', 'Fp1,,,µV'])(
    'reads "%s" as a resolution of 1 µV',
    async (channelInfo) => {
      const samples = await loadFirstSamples({ channelInfos: [channelInfo, 'Fp2,,1'] });
      expect(samples[0]).toBe(100);
    }
  );

  // Older headers are written in Latin-1, where µ isn't valid UTF-8
  it('reads µV in a Latin-1 header as µV', async () => {
    const [headerFile, dataFile] = makeFormatFiles({
      channelInfos: ['Fp1,,0.5,µV', 'Fp2,,1,µV'],
    });
    const text = await headerFile.text();
    const latin1Bytes = Uint8Array.from(text, (character) => character.charCodeAt(0));
    const provider = await loadEegBrainVision(new File([latin1Bytes], 'test.vhdr'), dataFile);
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(channels[0][0]).toBe(50);
  });

  it.each(['abc', '0'])('rejects a resolution of "%s", and names the channel', async (value) => {
    const files = makeFormatFiles({ channelInfos: ['Fp1,,1', `Fp2,,${value}`] });
    await expect(loadEegBrainVision(...files)).rejects.toThrow(/^BrainVision: .*resolution.*Fp2/);
  });

  it('rejects a header that describes fewer channels than NumberOfChannels', async () => {
    const bad = VHDR.replace('Ch2=Fp2,,1\n', '');
    await expect(loadEegBrainVision(...makeFiles(bad))).rejects.toThrow(
      /^BrainVision: .*describes 1 of 2 channels/
    );
  });
});

describe('loadEegBrainVision — getChunk (large chunks and cancelling)', () => {
  // 2 channels × 25,000 time points; ch0 = 0, 1, 2, ...; ch1 = the negative of ch0.
  const N_LARGE = 25000;
  const setupLarge = () => {
    const values = [];
    for (let t = 0; t < N_LARGE; t++) values.push(t, -t);
    const headerFile = new File([VHDR], 'test.vhdr', { type: 'text/plain' });
    const dataFile = new File([makeEegBuffer(values)], 'test.eeg');
    return { headerFile, dataFile };
  };

  // Fake clock for the demux's time budget: every read advances it by `msPerRead`, so a test
  // decides whether the budget runs out (pause) or never does (no pause), independent of how
  // fast the test machine really is.
  const useFakeClock = (msPerRead) => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += msPerRead));
  };

  afterEach(() => {
    vi.restoreAllMocks();
    yieldToMain.mockClear();
  });

  it('demuxes correctly when it pauses many times along the way', async () => {
    useFakeClock(10); // every clock check is past the time budget → pause as often as possible
    const { headerFile, dataFile } = setupLarge();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(yieldToMain.mock.calls.length).toBeGreaterThan(2);
    expect(channels[0]).toHaveLength(N_LARGE);
    // spot-check both ends and values scattered across the burst boundaries
    for (const t of [0, 999, 1000, 1001, 9999, 10000, 12345, N_LARGE - 1]) {
      expect(channels[0][t]).toBe(t);
      expect(channels[1][t]).toBe(-t);
    }
  });

  it('does not pause when the whole chunk fits within the time budget', async () => {
    useFakeClock(0); // the clock never advances → the time budget never runs out
    const { headerFile, dataFile } = setupLarge();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    await provider.getChunk(0, provider.tMax);
    expect(yieldToMain).not.toHaveBeenCalled();
  });

  it('stops demuxing when aborted during a pause', async () => {
    useFakeClock(10);
    const { headerFile, dataFile } = setupLarge();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    const controller = new AbortController();
    // cancel during the first pause, like a newer reload replacing this one
    yieldToMain.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve();
    });
    await expect(provider.getChunk(0, provider.tMax, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(yieldToMain).toHaveBeenCalledTimes(1); // stopped right there, no further bursts
  });

  it('rejects with an AbortError when the signal is already aborted', async () => {
    const { headerFile, dataFile } = setupLarge();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    const controller = new AbortController();
    controller.abort();
    await expect(provider.getChunk(0, provider.tMax, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('rejects with an AbortError when aborted while loading', async () => {
    const { headerFile, dataFile } = setupLarge();
    const provider = await loadEegBrainVision(headerFile, dataFile);
    const controller = new AbortController();
    const chunkPromise = provider.getChunk(0, provider.tMax, controller.signal);
    controller.abort();
    await expect(chunkPromise).rejects.toMatchObject({ name: 'AbortError' });
  });
});
