import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadEegXdf } from '@/loaders/loadEegXdf';
import { yieldToMain } from '@/utils/yieldToMain';

// The decode pauses between bursts via yieldToMain — replaced with an instant pause so tests
// can count pauses and run code (e.g. cancel) exactly during one.
vi.mock('@/utils/yieldToMain', () => ({ yieldToMain: vi.fn(() => Promise.resolve()) }));

// Round expected values to float32 precision, matching Float32Array storage
const f32 = (values) => Array.from(new Float32Array(values));

// Chunk tags, as in the XDF spec
const TAG = {
  FILE_HEADER: 1,
  STREAM_HEADER: 2,
  SAMPLES: 3,
  CLOCK_OFFSET: 4,
  BOUNDARY: 5,
  STREAM_FOOTER: 6,
};

const encoder = new TextEncoder();

// Bytes per value and the DataView setter, per channel_format
const VALUE_WRITERS = {
  float32: [4, (view, at, v) => view.setFloat32(at, v, true)],
  double64: [8, (view, at, v) => view.setFloat64(at, v, true)],
  int8: [1, (view, at, v) => view.setInt8(at, v)],
  int16: [2, (view, at, v) => view.setInt16(at, v, true)],
  int32: [4, (view, at, v) => view.setInt32(at, v, true)],
  int64: [8, (view, at, v) => view.setBigInt64(at, BigInt(v), true)],
};

// Concatenates byte arrays into one
function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// A variable-length number: [byte count (1, 4 or 8)][the number, little-endian]
function varLen(n, nBytes = n < 256 ? 1 : 4) {
  const out = new DataView(new ArrayBuffer(1 + nBytes));
  out.setUint8(0, nBytes);
  if (nBytes === 1) out.setUint8(1, n);
  else if (nBytes === 4) out.setUint32(1, n, true);
  else out.setBigUint64(1, BigInt(n), true);
  return new Uint8Array(out.buffer);
}

const uint16 = (n) => new Uint8Array(new Uint16Array([n]).buffer);
const uint32 = (n) => new Uint8Array(new Uint32Array([n]).buffer);

// One chunk: [length][tag (uint16)][content] — the length counts the tag and the content
function chunk(tag, content, lengthBytes) {
  return concat([varLen(2 + content.length, lengthBytes), uint16(tag), content]);
}

// The stream header's XML; `channels` (label/unit per channel) becomes <desc><channels>, and is
// left out when not given
function streamHeaderXml({ name, type, channelCount, format, srate, channels }) {
  const desc = channels
    ? `<desc><channels>${channels
        .map(
          (c) =>
            `<channel><label>${c.label ?? ''}</label><type>${type}</type><unit>${c.unit ?? 'microvolts'}</unit></channel>`
        )
        .join('')}</channels></desc>`
    : '';
  return (
    `<?xml version="1.0"?><info><name>${name}</name><type>${type}</type>` +
    `<channel_count>${channelCount}</channel_count><channel_format>${format}</channel_format>` +
    `<nominal_srate>${srate}</nominal_srate>${desc}</info>`
  );
}

/**
 * A samples chunk: [stream id][sample count][samples], each sample [timestamp byte count (0 or 8)]
 * [timestamp?][one value per channel]. Like LabRecorder, only some samples carry a timestamp —
 * here every other one, starting with the first, unless `stamped` says otherwise.
 */
function samplesChunk(streamId, format, samples, firstTimestamp, srate, stamped) {
  const parts = [uint32(streamId), varLen(samples.length)];
  samples.forEach((values, i) => {
    const hasTimestamp = stamped === 'all' || (stamped !== 'none' && i % 2 === 0);
    if (hasTimestamp) {
      const ts = new DataView(new ArrayBuffer(9));
      ts.setUint8(0, 8);
      ts.setFloat64(1, firstTimestamp + i / (srate || 1), true);
      parts.push(new Uint8Array(ts.buffer));
    } else {
      parts.push(new Uint8Array([0]));
    }
    if (format === 'string') {
      values.forEach((text) => {
        const bytes = encoder.encode(text);
        parts.push(varLen(bytes.length), bytes);
      });
    } else {
      const [size, write] = VALUE_WRITERS[format];
      const view = new DataView(new ArrayBuffer(values.length * size));
      values.forEach((v, ch) => write(view, ch * size, v));
      parts.push(new Uint8Array(view.buffer));
    }
  });
  return chunk(TAG.SAMPLES, concat(parts));
}

/**
 * Builds an XDF file in memory: the magic code and file header, every stream's header, then the
 * samples chunks of all streams taken in turns (chunk 0 of each stream, then chunk 1, ...), with
 * a clock offset and a boundary chunk between rounds, then every stream's footer.
 *
 * @param {Object} options
 * @param {Array<{ id?: number, name?: string, type?: string, format?: string, srate?: number,
 *   channelCount?: number, channels?: Array<{ label?: string, unit?: string }>,
 *   chunks: Array<Array<Array<number|string>>> }>} options.streams
 *   `chunks[k][s]` holds the values of sample s in chunk k, one per channel. `channelCount`
 *   defaults to the first sample's length; `channels` (the description) is left out when not given.
 * @param {'all'|'none'|'alternate'} [options.stamped='alternate'] - which samples carry a timestamp.
 * @param {string} [options.magic='XDF:']
 * @returns {{ file: File, samplesChunks: Array<{ streamId: number, start: number, end: number }> }}
 *   the file, and the byte range of every samples chunk in it, in file order.
 */
function buildXdf({ streams, stamped = 'alternate', magic = 'XDF:' }) {
  const parts = [encoder.encode(magic)];
  let at = magic.length;
  const samplesChunks = [];
  const push = (bytes, streamId) => {
    if (streamId !== undefined) samplesChunks.push({ streamId, start: at, end: at + bytes.length });
    parts.push(bytes);
    at += bytes.length;
  };

  const xml = '<?xml version="1.0"?><info><version>1.0</version></info>';
  push(chunk(TAG.FILE_HEADER, encoder.encode(xml)));

  const all = streams.map((s, i) => ({
    id: i + 1,
    name: `Stream ${i + 1}`,
    type: 'EEG',
    format: 'float32',
    srate: 4,
    channelCount: s.chunks[0]?.[0]?.length ?? 1,
    ...s,
  }));

  for (const s of all) {
    push(chunk(TAG.STREAM_HEADER, concat([uint32(s.id), encoder.encode(streamHeaderXml(s))])));
  }

  const nRounds = Math.max(...all.map((s) => s.chunks.length));
  for (let round = 0; round < nRounds; round++) {
    for (const s of all) {
      const samples = s.chunks[round];
      if (!samples) continue;
      const firstSample = s.chunks.slice(0, round).reduce((sum, c) => sum + c.length, 0);
      const t0 = 1000 + firstSample / (s.srate || 1);
      push(samplesChunk(s.id, s.format, samples, t0, s.srate, stamped), s.id);
    }
    // between rounds: a clock offset (stream id, collection time, offset) and a boundary (16 bytes)
    const offset = new DataView(new ArrayBuffer(20));
    offset.setUint32(0, all[0].id, true);
    offset.setFloat64(4, 1000 + round, true);
    offset.setFloat64(12, -0.5, true);
    push(chunk(TAG.CLOCK_OFFSET, new Uint8Array(offset.buffer)));
    push(chunk(TAG.BOUNDARY, new Uint8Array(16).fill(7)));
  }

  for (const s of all) {
    const footer = '<?xml version="1.0"?><info><sample_count>0</sample_count></info>';
    push(chunk(TAG.STREAM_FOOTER, concat([uint32(s.id), encoder.encode(footer)])));
  }

  return { file: new File(parts, 'test.xdf'), samplesChunks };
}

const makeXdf = (options) => buildXdf(options).file;

// One EEG stream, two channels at 4 Hz, 6 samples in chunks of 2, 3 and 1:
// Fp1 = 1..6, Fp2 = 11..16
const FS = 4;
const SIX_SAMPLES = [
  [
    [1, 11],
    [2, 12],
  ],
  [
    [3, 13],
    [4, 14],
    [5, 15],
  ],
  [[6, 16]],
];
const twoChannelStream = (overrides = {}) => ({
  srate: FS,
  channels: [{ label: 'Fp1' }, { label: 'Fp2' }],
  chunks: SIX_SAMPLES,
  ...overrides,
});
const twoChannels = (overrides = {}, options = {}) =>
  makeXdf({ streams: [twoChannelStream(overrides)], ...options });

afterEach(() => {
  vi.restoreAllMocks();
  yieldToMain.mockClear();
});

describe('loadEegXdf — header', () => {
  it("returns the channel labels from the stream header's description", async () => {
    const { channelNames } = await loadEegXdf(twoChannels());
    expect(channelNames).toEqual(['Fp1', 'Fp2']);
  });

  it("names the channels Ch1…ChN when the description doesn't list every channel — its labels can't be matched to the data", async () => {
    const file = twoChannels({
      channelCount: 3,
      channels: [{ label: 'Fp1' }, { label: 'TRIGGER' }],
      chunks: [[[1, 2, 3]]],
    });
    const { channelNames } = await loadEegXdf(file);
    expect(channelNames).toEqual(['Ch1', 'Ch2', 'Ch3']);
  });

  it('names the channels Ch1…ChN when the stream header has no description', async () => {
    const { channelNames } = await loadEegXdf(twoChannels({ channels: undefined }));
    expect(channelNames).toEqual(['Ch1', 'Ch2']);
  });

  it('names a channel without a label Ch<its number>', async () => {
    const file = twoChannels({ channels: [{ label: 'Fp1' }, { label: ' ' }] });
    const { channelNames } = await loadEegXdf(file);
    expect(channelNames).toEqual(['Fp1', 'Ch2']);
  });

  it('returns fs = the nominal sampling rate', async () => {
    const { fs } = await loadEegXdf(twoChannels({ srate: 512 }));
    expect(fs).toBe(512);
  });

  it('returns tMax = samples in all chunks / fs', async () => {
    const { tMax } = await loadEegXdf(twoChannels());
    expect(tMax).toBe(6 / FS);
  });

  it('shows the EEG stream when the file holds several, and skips the samples of the others', async () => {
    const file = makeXdf({
      streams: [
        {
          name: 'Markers',
          type: 'Markers',
          format: 'string',
          srate: 0,
          chunks: [[['go']], [['stop']]],
        },
        { name: 'Accelerometer', type: 'Accel', srate: 4, chunks: [[[-1], [-2]], [[-3]]] },
        twoChannelStream({ type: 'eeg' }), // the type is matched case-insensitively
      ],
    });
    const provider = await loadEegXdf(file);
    expect(provider.channelNames).toEqual(['Fp1', 'Fp2']);
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(channels[0])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(Array.from(channels[1])).toEqual([11, 12, 13, 14, 15, 16]);
  });

  it('shows the first stream with a regular sampling rate and numeric samples when none is typed EEG', async () => {
    const file = makeXdf({
      streams: [
        { type: 'Markers', format: 'string', srate: 0, chunks: [[['go']]] },
        twoChannelStream({ type: 'ExG' }),
      ],
    });
    const { channelNames } = await loadEegXdf(file);
    expect(channelNames).toEqual(['Fp1', 'Fp2']);
  });

  it('rejects a file without the XDF: magic code', async () => {
    await expect(loadEegXdf(twoChannels({}, { magic: 'ABC:' }))).rejects.toThrow(
      /^XDF: .*not an XDF/i
    );
  });

  it('rejects a file too small to hold the magic code', async () => {
    await expect(loadEegXdf(new File(['XD'], 'bad.xdf'))).rejects.toThrow(/^XDF: .*not an XDF/i);
  });

  it('rejects a file without a stream it can show (only markers: irregular rate, text samples)', async () => {
    const file = makeXdf({
      streams: [{ type: 'Markers', format: 'string', srate: 0, chunks: [[['go']]] }],
    });
    await expect(loadEegXdf(file)).rejects.toThrow(/^XDF: .*no .*stream/i);
  });

  it('rejects a file whose EEG stream holds no samples', async () => {
    await expect(loadEegXdf(twoChannels({ chunks: [] }))).rejects.toThrow(/^XDF: .*no .*stream/i);
  });

  it('rejects a chunk whose length is not stored in 1, 4 or 8 bytes — the file is corrupt', async () => {
    const { file, samplesChunks } = buildXdf({ streams: [twoChannelStream()] });
    const bytes = new Uint8Array(await file.arrayBuffer());
    bytes[samplesChunks[1].start] = 3;
    await expect(loadEegXdf(new File([bytes], 'corrupt.xdf'))).rejects.toThrow(/^XDF: .*corrupt/i);
  });

  it('ignores a chunk cut off at the end of the file (e.g. a recording that crashed)', async () => {
    const { file, samplesChunks } = buildXdf({ streams: [twoChannelStream()] });
    // cut the file in the middle of its last samples chunk (the single sample [6, 16])
    const last = samplesChunks[samplesChunks.length - 1];
    const truncated = new File([file.slice(0, last.end - 3)], 'truncated.xdf');
    const provider = await loadEegXdf(truncated);
    expect(provider.tMax).toBe(5 / FS);
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(channels[0])).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('loadEegXdf — values', () => {
  const singleChannel = (format, values, channel = {}) =>
    makeXdf({
      streams: [
        { format, channels: [{ label: 'Cz', ...channel }], chunks: [values.map((v) => [v])] },
      ],
    });

  it.each([
    ['float32', [1.5, -2.25]],
    ['double64', [1.5, -2.25]],
    ['int8', [-128, 127]],
    ['int16', [-32768, 32767]],
    ['int32', [-2147483648, 2147483647]],
    ['int64', [-5000000000, 5000000000]],
  ])('reads %s samples', async (format, values) => {
    const provider = await loadEegXdf(singleChannel(format, values));
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(channels[0])).toEqual(f32(values));
  });

  it.each([
    ['nanovolts', 1e-3],
    ['microvolts', 1],
    ['uV', 1],
    ['µV', 1],
    ['millivolts', 1e3],
    ['mV', 1e3],
    ['volts', 1e6],
    ['V', 1e6],
  ])("converts unit '%s' to µV (×%d)", async (unit, factor) => {
    const provider = await loadEegXdf(singleChannel('float32', [2, 3], { unit }));
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(channels[0])).toEqual(f32([2 * factor, 3 * factor]));
  });

  it('keeps non-voltage signals (e.g. unit %) in their own unit', async () => {
    const provider = await loadEegXdf(singleChannel('float32', [97, 98], { unit: '%' }));
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(channels[0])).toEqual([97, 98]);
  });

  it.each(['all', 'none'])(
    'reads samples whether they carry their own timestamp or not (stamped: %s)',
    async (stamped) => {
      const provider = await loadEegXdf(twoChannels({}, { stamped }));
      const { channels } = await provider.getChunk(0, provider.tMax);
      expect(Array.from(channels[0])).toEqual([1, 2, 3, 4, 5, 6]);
      expect(Array.from(channels[1])).toEqual([11, 12, 13, 14, 15, 16]);
    }
  );
});

describe('loadEegXdf — getChunk', () => {
  it('returns the full recording when requesting [0, tMax]', async () => {
    const provider = await loadEegXdf(twoChannels());
    const { timestamps, channels } = await provider.getChunk(0, provider.tMax);
    expect(Array.from(timestamps)).toEqual(f32([0, 1, 2, 3, 4, 5].map((i) => i / FS)));
    expect(Array.from(channels[0])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(Array.from(channels[1])).toEqual([11, 12, 13, 14, 15, 16]);
  });

  it('extracts a chunk across chunk borders with absolute timestamps', async () => {
    const provider = await loadEegXdf(twoChannels());
    // samples 1..4: the last of the first chunk, the whole second chunk
    const { timestamps, channels } = await provider.getChunk(1 / FS, 5 / FS);
    expect(Array.from(timestamps)).toEqual(f32([1, 2, 3, 4].map((i) => i / FS)));
    expect(Array.from(channels[0])).toEqual([2, 3, 4, 5]);
    expect(Array.from(channels[1])).toEqual([12, 13, 14, 15]);
  });

  it('reads only the chunks covering the requested range via File.slice', async () => {
    const { file, samplesChunks } = buildXdf({ streams: [twoChannelStream()] });
    const sliceSpy = vi.spyOn(file, 'slice');
    const provider = await loadEegXdf(file);
    await provider.getChunk(3 / FS, 5 / FS); // samples 3 and 4, both in the second chunk
    const [start, end] = sliceSpy.mock.lastCall;
    expect(start).toBeGreaterThan(samplesChunks[1].start);
    expect(end).toBe(samplesChunks[1].end);
  });

  it('clamps out-of-range requests to [0, tMax]', async () => {
    const provider = await loadEegXdf(twoChannels());
    const { timestamps, channels } = await provider.getChunk(-5, 1000);
    expect(timestamps).toHaveLength(6);
    expect(Array.from(channels[0])).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe('loadEegXdf — getChunk (large chunks and cancelling)', () => {
  // 1 channel × 25,000 samples in chunks of 1,000; values are 0, 1, 2, ...
  const N_LARGE = 25000;
  const setupLarge = () =>
    makeXdf({
      streams: [
        {
          channels: [{ label: 'Cz' }],
          chunks: Array.from({ length: N_LARGE / 1000 }, (_, k) =>
            Array.from({ length: 1000 }, (_, i) => [k * 1000 + i])
          ),
        },
      ],
    });

  // Fake clock for the decode's time budget: every read advances it by `msPerRead`, so a test
  // decides whether the budget runs out (pause) or never does (no pause).
  const useFakeClock = (msPerRead) => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += msPerRead));
  };

  it('decodes correctly when it pauses many times along the way', async () => {
    const provider = await loadEegXdf(setupLarge());
    useFakeClock(10); // every check is past the time budget → pause as often as possible
    const { channels } = await provider.getChunk(0, provider.tMax);
    expect(yieldToMain.mock.calls.length).toBeGreaterThan(2);
    expect(channels[0]).toHaveLength(N_LARGE);
    for (const t of [0, 1, 999, 1000, 4999, 5000, N_LARGE - 1]) {
      expect(channels[0][t]).toBe(t);
    }
  });

  it('does not pause when the whole chunk fits within the time budget', async () => {
    const provider = await loadEegXdf(setupLarge());
    useFakeClock(0);
    await provider.getChunk(0, provider.tMax);
    expect(yieldToMain).not.toHaveBeenCalled();
  });

  it('stops decoding when aborted during a pause', async () => {
    const provider = await loadEegXdf(setupLarge());
    useFakeClock(10);
    const controller = new AbortController();
    yieldToMain.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve();
    });
    await expect(provider.getChunk(0, provider.tMax, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(yieldToMain).toHaveBeenCalledTimes(1);
  });

  it('rejects with an AbortError when the signal is already aborted', async () => {
    const provider = await loadEegXdf(setupLarge());
    const controller = new AbortController();
    controller.abort();
    await expect(provider.getChunk(0, provider.tMax, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('rejects with an AbortError when aborted while loading', async () => {
    const provider = await loadEegXdf(setupLarge());
    const controller = new AbortController();
    const chunkPromise = provider.getChunk(0, provider.tMax, controller.signal);
    controller.abort();
    await expect(chunkPromise).rejects.toMatchObject({ name: 'AbortError' });
  });
});
