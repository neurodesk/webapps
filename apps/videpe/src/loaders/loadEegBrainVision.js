import { createFrameBudget } from '@/utils/frameBudget';

// BrainVision EEG files come in two parts: a text header (.vhdr) and a binary data file (.eeg).
// The .eeg file is raw, uncompressed, multiplexed data (a fixed number of bytes per channel
// per sample-time), so an arbitrary time range maps directly to an arbitrary byte range —
// this lets loadEegBrainVision avoid reading the whole file for multi-hour recordings.

// The number formats the .eeg file can hold (BinaryFormat in the header), each with the array type
// that reads it. INT_16 is usual for raw recordings, IEEE_FLOAT_32 for processed ones.
const ARRAY_TYPES = {
  INT_16: Int16Array,
  INT_32: Int32Array,
  IEEE_FLOAT_32: Float32Array,
};

// Factor converting each voltage unit (lowercased) to µV, the unit VIDEPE plots in. Signals in any
// other unit (e.g. 'C') are not voltages and are kept in their own unit. No unit means µV. The µ of
// an older Latin-1 header is unreadable here, which gives a factor of 1 too, so it's still right.
const MICROVOLTS_PER_UNIT = {
  nv: 1e-3,
  uv: 1,
  µv: 1, // micro sign (µ)
  μv: 1, // Greek mu (μ)
  mv: 1e3,
  v: 1e6,
};

// Time points between frame-budget checks (see createFrameBudget) — checking after every single
// one would waste time
const DEMUX_CLOCK_CHECK_INTERVAL = 1000;

function parseVhdr(text) {
  const channelNames = []; // ordered labels parsed from [Channel Infos], e.g. ['Fp1', 'Fp2', ...]
  const scales = []; // per channel, the factor converting its stored values to µV
  // Starting values, used when the header doesn't have the line
  let dataFile = ''; // DataFile from [Common Infos]
  let nChannels = 0; // NumberOfChannels from [Common Infos]
  let samplingInterval = 0; // SamplingInterval from [Common Infos], in microseconds
  let dataFormat = 'BINARY'; // DataFormat from [Common Infos]
  let dataOrientation = 'MULTIPLEXED'; // DataOrientation from [Common Infos]
  let binaryFormat = ''; // BinaryFormat from [Binary Infos], a key of ARRAY_TYPES
  let isBigEndian = false; // UseBigEndianOrder from [Binary Infos]
  let section = ''; // name of the current [Section] header being parsed, e.g. 'Common Infos'

  for (const raw of text.split('\n')) {
    // loop over lines, prep them and detect if they contain a section header
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      section = line.slice(1, -1);
      continue;
    }

    // Split "key=value" lines on the first '=' — lines without one aren't key/value pairs, skip them.
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;
    // extract key and value from both sides of the equal sign
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1).trim();

    if (section === 'Common Infos') {
      if (key.toLowerCase() === 'datafile') dataFile = value;
      if (key === 'NumberOfChannels') nChannels = parseInt(value, 10);
      if (key === 'SamplingInterval') samplingInterval = parseFloat(value);
      if (key === 'DataFormat') dataFormat = value.toUpperCase();
      if (key === 'DataOrientation') dataOrientation = value.toUpperCase();
    }

    if (section === 'Binary Infos') {
      if (key === 'BinaryFormat') binaryFormat = value.toUpperCase();
      if (key === 'UseBigEndianOrder') isBigEndian = value.toUpperCase() === 'YES';
    }

    if (section === 'Channel Infos') {
      // Format: ChN=label,reference,resolution,unit — everything after the label can be left out
      const [label, , resolution = '', unit = ''] = value.split(',');
      channelNames.push(label);
      scales.push(computeScale(label, resolution.trim(), unit.trim()));
    }
  }

  return {
    dataFile,
    nChannels,
    samplingInterval,
    channelNames,
    scales,
    dataFormat,
    dataOrientation,
    binaryFormat,
    isBigEndian,
  };
}

// Factor that turns a channel's stored values into µV (or its own unit, for non-voltage signals).
// The resolution is how much one step of the stored number is worth, in the channel's unit.
function computeScale(label, resolution, unit) {
  const resolutionValue = resolution === '' ? 1 : Number(resolution);
  // a resolution of 0 would show the channel as a flat line
  if (!Number.isFinite(resolutionValue) || resolutionValue === 0) {
    throw new Error(`BrainVision: invalid resolution '${resolution}' for channel ${label}`);
  }
  return resolutionValue * (MICROVOLTS_PER_UNIT[unit.toLowerCase()] ?? 1);
}

// Demultiplexes a range of MULTIPLEXED samples: [s0_ch0, s0_ch1, ..., s0_chN, s1_ch0, ...]
// and converts them to µV. `stored` is one of the ARRAY_TYPES, `scales` the factor per channel.
// `sampleOffset` is the absolute sample index of stored[0], used to compute absolute timestamps
// so the returned timestamps[0] is the chunk's real start time (not 0).
//
// Runs in bursts, pausing between them (see createFrameBudget) so demuxing a large buffered
// chunk doesn't block the main thread in one shot.
// If `signal` is aborted during a pause, stops and throws an AbortError instead of finishing
// work whose result would be thrown away.
async function demuxSamples(stored, scales, nSamples, sampleOffset, fs, signal) {
  const nChannels = scales.length;
  const timestamps = new Float32Array(nSamples);
  // Compute absolute timestamps for each sample in the chunk based on the sample offset and sampling frequency.
  for (let t = 0; t < nSamples; t++) timestamps[t] = (sampleOffset + t) / fs;

  // Allocate separate arrays for each channel.
  const channels = Array.from({ length: nChannels }, () => new Float32Array(nSamples));

  // initialise frame budget that allows for UI update pauses while loading the buffer
  const pauseIfOverBudget = createFrameBudget();

  // Inner loop over channels keeps sequential reads on stored (cache-friendly)
  for (let t = 0; t < nSamples; t++) {
    const offset = t * nChannels;
    for (let ch = 0; ch < nChannels; ch++) {
      channels[ch][t] = stored[offset + ch] * scales[ch];
    }

    // every DEMUX_CLOCK_CHECK_INTERVAL time points (and only if there's more to do):
    // pause if this burst has used up its time budget
    const isClockCheck = (t + 1) % DEMUX_CLOCK_CHECK_INTERVAL === 0 && t + 1 < nSamples;
    if (isClockCheck) await pauseIfOverBudget(signal);
  }

  return { timestamps, channels };
}

/**
 * Loads a BrainVision recording's metadata and returns a chunk-loading provider. Takes Files
 * only — demo recordings are fetched and wrapped as Files by useDemoData first.
 *
 * `tMax` is derived from the data file's byte size (`File.size`) without reading its content.
 *
 * @param {File} headerFile - the .vhdr header.
 * @param {File} dataFile - the .eeg binary data.
 * @returns {Promise<{
 *   channelNames: string[],
 *   fs: number,
 *   tMax: number,
 *   getChunk: (startTime: number, endTime: number, signal?: AbortSignal) =>
 *     Promise<{ timestamps: Float32Array, channels: Float32Array[] }>
 * }>} the provider:
 *   - `channelNames`: channel labels in file order.
 *   - `fs`: sampling frequency in Hz.
 *   - `tMax`: total recording duration in seconds.
 *   - `getChunk(startTime, endTime, signal)`: loads one time range (in seconds, clamped to
 *     [0, tMax]). Resolves to `channels[i]`, the samples of channel i, and `timestamps`,
 *     absolute times in seconds (so `timestamps[0]` is the chunk's real start time). The
 *     optional `signal` (from an AbortController) cancels the request: once aborted, getChunk
 *     stops at its next check and rejects with an AbortError.
 * @throws {Error} when the header's NumberOfChannels or SamplingInterval is missing or not a
 *   positive number, when it doesn't describe every channel or has an invalid resolution, or when
 *   the data is stored in a way this loader can't read (see ARRAY_TYPES for the number formats).
 */
export async function loadEegBrainVision(headerFile, dataFile) {
  // extract header text from .vhdr file and parse it to get requirements for reading the binary file
  const headerText = await headerFile.text();
  const {
    nChannels,
    samplingInterval,
    channelNames,
    scales,
    dataFormat,
    dataOrientation,
    binaryFormat,
    isBigEndian,
  } = parseVhdr(headerText);
  // !(x > 0) also catches NaN, e.g. from an unreadable value like 'NumberOfChannels=two'
  if (!(nChannels > 0)) {
    throw new Error('BrainVision: could not parse NumberOfChannels from the header');
  }
  if (!(samplingInterval > 0)) {
    throw new Error('BrainVision: could not parse SamplingInterval from the header');
  }
  if (channelNames.length !== nChannels) {
    throw new Error(
      `BrainVision: the header describes ${channelNames.length} of ${nChannels} channels`
    );
  }

  // Data stored in another way would still load, but as wrong signals — reject it instead
  if (dataFormat !== 'BINARY') {
    throw new Error(`BrainVision: DataFormat ${dataFormat} isn't supported, only BINARY`);
  }
  if (dataOrientation !== 'MULTIPLEXED') {
    throw new Error(
      `BrainVision: DataOrientation ${dataOrientation} isn't supported, only MULTIPLEXED`
    );
  }
  if (isBigEndian) throw new Error("BrainVision: big-endian data isn't supported");
  if (!binaryFormat) throw new Error('BrainVision: the header has no BinaryFormat');
  const StoredArray = ARRAY_TYPES[binaryFormat];
  if (!StoredArray) {
    const supportedFormats = Object.keys(ARRAY_TYPES).join(', ');
    throw new Error(
      `BrainVision: BinaryFormat ${binaryFormat} isn't supported, only ${supportedFormats}`
    );
  }

  const fs = 1_000_000 / samplingInterval; // SamplingInterval is in microseconds
  const bytesPerSampleTime = nChannels * StoredArray.BYTES_PER_ELEMENT;

  // the file's size is available without reading its content
  const nSamples = Math.floor(dataFile.size / bytesPerSampleTime);
  const tMax = nSamples / fs;

  // getChunk is the core of this loader:
  // it maps a requested time range to a byte range, reads that chunk of data, and demuxes it into separate channel arrays.
  // The returned timestamps are absolute (not relative to the chunk) so they can be compared across chunks.
  const getChunk = async (startTime, endTime, signal) => {
    signal?.throwIfAborted(); // already cancelled before it started
    // Clamp requested times to recording duration, convert to sample indices, then byte offsets.
    const clampedStart = Math.max(0, Math.min(startTime, tMax));
    const clampedEnd = Math.max(0, Math.min(endTime, tMax));
    const startSample = Math.floor(clampedStart * fs);
    const endSample = Math.min(nSamples, Math.ceil(clampedEnd * fs));

    const byteStart = startSample * bytesPerSampleTime;
    const byteEnd = endSample * bytesPerSampleTime;

    // Read only the requested byte range from disk via File.slice (async)
    const buffer = await dataFile.slice(byteStart, byteEnd).arrayBuffer();
    signal?.throwIfAborted(); // cancelled while the file was being read

    // Demux the multiplexed samples into separate channel arrays, in µV.
    const stored = new StoredArray(buffer);
    return demuxSamples(stored, scales, endSample - startSample, startSample, fs, signal);
  };

  return { channelNames, fs, tMax, getChunk };
}
