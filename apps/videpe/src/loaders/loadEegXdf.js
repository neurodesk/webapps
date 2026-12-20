import { createFrameBudget } from '@/utils/frameBudget';

// XDF (Extensible Data Format) is written by LabRecorder, which records Lab Streaming Layer
// streams. A stream is one data source: an EEG amplifier, a marker/event sender, an eye tracker, ...
// One file can hold several streams, each with its own channels, sampling rate and clock.
//
// The file is the magic code 'XDF:' followed by a list of chunks. A chunk is one block of bytes,
// not a stream: LabRecorder writes whatever arrives as it arrives, so the chunks of all streams
// are mixed in the file. The stream id in a chunk (1, 2, 3, ... numbered by LabRecorder, only
// meaningful inside this file) says which stream it belongs to. E.g. with an EEG and a marker stream:
// ┌──────────────────────────────┐
// │ 'XDF:'            4 bytes    │  magic code: identifies the file as XDF
// ├──────────────────────────────┤
// │ file header                  │  once
// │ stream header  id 1          │  what stream 1 is: EEG, 64 channels, 1024 Hz, ...
// │ stream header  id 2          │  what stream 2 is: Markers, text, irregular rate
// │ samples        id 1          │  ~0.5 s of EEG
// │ samples        id 2          │  one marker, e.g. 'stimulus onset'
// │ samples        id 1          │  the next ~0.5 s of EEG
// │ clock offset   id 1          │  every ~5 s per stream
// │ boundary                     │  every ~10 s, belongs to no stream
// │ ...                          │
// │ stream footer  id 1          │  once per stream, at the end
// │ stream footer  id 2          │
// └──────────────────────────────┘
//
// Every chunk has the same wrapper, so a reader can skip chunks it doesn't need:
//   [length][tag (uint16)][content]
// - length: bytes of tag + content, as a variable-length number: [byte count (1, 4 or 8)][the number]
// - tag:    a 2-byte number right after the length that says what kind of chunk it is:
//             Tag  Kind
//             1    file header
//             2    stream header
//             3    samples
//             4    clock offset
//             5    boundary
//             6    stream footer
// All numbers are little-endian.
//
// Chunk content, per tag
// - 1 file header:   XML — format version, recording date
// - 2 stream header: uint32 stream id + XML — name, type (e.g. 'EEG', 'Markers'), channel_count,
//                    channel_format (e.g. 'float32'), nominal_srate (0 = irregular), and
//                    optionally <desc><channels> with each channel's label and unit
// - 3 samples:       uint32 stream id + sample count (variable-length) + the samples, each one
//                    [timestamp byte count (0 or 8)][timestamp (float64)?][one value per channel]
// - 4 clock offset:  uint32 stream id + collection time + offset (both float64) — the difference
//                    between that device's clock and the recording computer's clock
// - 5 boundary:      a fixed 16-byte signature — a reader that hits corrupt bytes searches for
//                    it to find the next readable chunk
// - 6 stream footer: uint32 stream id + XML — first/last timestamp, sample count, clock offsets
// Only stream headers and samples are read.
//
// Things that differ from BrainVision, EDF and TRC
// 1. A file can hold several streams (EEG, markers, other devices): the EEG stream is shown
//    (see pickStream), the others are skipped.
// 2. Samples sit in chunks of varying size, between other chunks, so their place in the file can't
//    be computed from the sample index: the loader first walks all chunk headers once to index
//    where each samples chunk starts and how many samples it holds.
// 3. Samples are stored as their physical value (no gain/offset), in the stream's channel_format.
// 4. Each sample can carry its own timestamp (LabRecorder stamps about half of them). Like MNE's
//    XDF example, which reads the file with pyxdf, the timestamps are ignored: time is
//    sample / nominal_srate. pyxdf also dejitters timestamps and synchronizes clocks across
//    streams — only needed to line up several streams, while VIDEPE shows one.

// ─── File layout ──────────────────────────────────────────────────────────────

const MAGIC = 'XDF:';
// Tag values: the number after a chunk's length that says what kind of chunk it is (see the
// list at the top). Only these two kinds are read; chunks with any other tag are skipped.
const TAG_STREAM_HEADER = 2;
const TAG_SAMPLES = 3;

// Bytes read at a time while walking the chunk headers: the small chunks between two samples
// chunks (clock offsets, boundaries) then come out of the same read
const READ_WINDOW_BYTES = 64 * 1024;
// Bytes from a chunk's start up to its first sample, at most: length (1 + 8), tag (2),
// stream id (4), sample count (1 + 8)
const MAX_CHUNK_START_BYTES = 24;

// ─── Sample decoding ──────────────────────────────────────────────────────────

// Bytes per value and how to read one, per channel_format (string streams, e.g. markers, can't
// be plotted and are not listed). Samples aren't aligned to their size (the timestamp byte count
// sits in between), so values are read with a DataView rather than a typed array.
const VALUE_FORMATS = {
  float32: { bytes: 4, read: (view, at) => view.getFloat32(at, true) },
  double64: { bytes: 8, read: (view, at) => view.getFloat64(at, true) },
  int8: { bytes: 1, read: (view, at) => view.getInt8(at) },
  int16: { bytes: 2, read: (view, at) => view.getInt16(at, true) },
  int32: { bytes: 4, read: (view, at) => view.getInt32(at, true) },
  int64: { bytes: 8, read: (view, at) => Number(view.getBigInt64(at, true)) },
};

// Factor converting each voltage unit (lowercased) to µV, the unit VIDEPE plots in. LSL writes
// units spelled out (e.g. 'microvolts'), devices often abbreviated (e.g. 'uV'). Signals in any
// other unit (or none) are not voltages and are kept in their own unit.
const MICROVOLTS_PER_UNIT = {
  nv: 1e-3,
  nanovolts: 1e-3,
  uv: 1,
  µv: 1, // micro sign (µ)
  μv: 1, // Greek mu (μ)
  microvolts: 1,
  mv: 1e3,
  millivolts: 1e3,
  v: 1e6,
  volts: 1e6,
};

// Samples between frame-budget checks (see createFrameBudget) — checking after every single one
// would waste time
const DEMUX_CLOCK_CHECK_INTERVAL = 1000;

// ─── Byte readers ─────────────────────────────────────────────────────────────

const utf8 = new TextDecoder('utf-8');

/**
 * Reads a variable-length number: [byte count (1, 4 or 8)][the number, little-endian].
 *
 * @param {DataView} view - a piece of the file (not the whole file).
 * @param {number} at - where the number starts, counted from the start of `view`.
 * @param {number} filePosition - where the number starts, counted from the start of the file —
 *   the same byte as `at`, only used in the error message.
 * @returns {{ value: number, end: number }|null} the number and the offset just after it, or
 *   null when `view` ends before the number does (a file cut off there).
 * @throws {Error} when the byte count isn't 1, 4 or 8 — the file is corrupt there.
 */
function readVarLen(view, at, filePosition) {
  if (at >= view.byteLength) return null;
  const nBytes = view.getUint8(at);
  if (nBytes !== 1 && nBytes !== 4 && nBytes !== 8) {
    throw new Error(`XDF: the file is corrupt at byte ${filePosition} (invalid length field)`);
  }
  if (at + 1 + nBytes > view.byteLength) return null;
  let value;
  if (nBytes === 1) value = view.getUint8(at + 1);
  else if (nBytes === 4) value = view.getUint32(at + 1, true);
  else value = Number(view.getBigUint64(at + 1, true));
  return { value, end: at + 1 + nBytes };
}

/**
 * Returns a read(start, end) function that reads bytes [start, end) of the file through a small
 * read-ahead buffer: every read from the file fetches at least READ_WINDOW_BYTES (64 KB) and keeps
 * them in memory (the "window"). A next request that falls inside the window is served from
 * memory, which is much faster than reading the file again. The buffer holds one window at a
 * time: a request outside it replaces it with a new one.
 *
 * Why: walking the chunks asks for many small ranges (~24 bytes at each chunk start), and each
 * read from the file is slow compared to the bytes it returns. Small chunks often sit right
 * after each other (e.g. a clock offset and a boundary after a samples chunk), so one 64 KB read
 * covers several of them:
 *
 *   read(1000, 1024)    → not in memory: read bytes 1000–66536 from the file, return 1000–1024
 *   read(1200, 1224)    → inside 1000–66536: returned from memory, no file read
 *   read(700000, 700024) → outside: read bytes 700000–765536 from the file, ...
 *
 * A range larger than 64 KB (e.g. a long stream header) is read whole. Ranges past the end of the
 * file are cut off there.
 */
function createWindowedReader(file) {
  let windowStart = 0; // where the bytes in memory start in the file
  let windowBytes = new ArrayBuffer(0); // the bytes in memory
  return async function read(start, end) {
    const clampedEnd = Math.min(end, file.size);
    // not (fully) in memory: read a new window starting at `start`
    if (start < windowStart || clampedEnd > windowStart + windowBytes.byteLength) {
      windowStart = start;
      const windowEnd = Math.min(
        file.size,
        start + Math.max(clampedEnd - start, READ_WINDOW_BYTES)
      );
      windowBytes = await file.slice(windowStart, windowEnd).arrayBuffer();
    }
    return new DataView(windowBytes, start - windowStart, clampedEnd - start);
  };
}

// ─── Stream headers ───────────────────────────────────────────────────────────

// Direct child elements of `parent` with tag `name` (none when parent is missing)
const childElements = (parent, name) =>
  parent ? Array.from(parent.children).filter((el) => el.tagName === name) : [];
const childText = (parent, name) => childElements(parent, name)[0]?.textContent.trim() ?? '';

/**
 * Reads a stream header's XML.
 *
 * @param {string} xml
 * @returns {{ name: string, type: string, channelCount: number, format: string, srate: number,
 *   channels: Array<{ label: string, unit: string }> }} `channels` is the description
 *   (<desc><channels>), which can list fewer channels than channelCount, or none.
 */
function parseStreamHeader(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('XDF: a stream header could not be read (invalid XML)');
  }
  const info = doc.documentElement;
  const description = childElements(childElements(info, 'desc')[0], 'channels')[0];
  return {
    name: childText(info, 'name'),
    type: childText(info, 'type'),
    channelCount: Number(childText(info, 'channel_count')),
    format: childText(info, 'channel_format'),
    srate: Number(childText(info, 'nominal_srate')),
    channels: childElements(description, 'channel').map((channel) => ({
      label: childText(channel, 'label'),
      unit: childText(channel, 'unit'),
    })),
  };
}

// ─── Chunk index ──────────────────────────────────────────────────────────────

/**
 * Walks every chunk header once, reading the stream headers and indexing the samples chunks.
 * Stops at a chunk cut off by the end of the file (e.g. a recording that crashed), so the data
 * before it can still be shown.
 *
 * @param {File} file
 * @returns {Promise<Map<number, { header?: Object, nSamples: number, chunks: Array<{
 *   firstSample: number, nSamples: number, dataStart: number, end: number }> }>>} per stream id,
 *   in the order the streams first appear: its header (see parseStreamHeader), its sample count,
 *   and per samples chunk the index of its first sample in the stream, its sample count, and the
 *   byte range of its samples [dataStart, end).
 * @throws {Error} when a chunk's length field is invalid (the file is corrupt).
 */
async function indexChunks(file) {
  const read = createWindowedReader(file);
  const streams = new Map();
  const getStream = (id) => {
    if (!streams.has(id)) streams.set(id, { nSamples: 0, chunks: [] });
    return streams.get(id);
  };

  // the first chunk starts right after the magic code; each loop step jumps to the next chunk
  let position = MAGIC.length;
  while (position < file.size) {
    const start = await read(position, position + MAX_CHUNK_START_BYTES);
    const length = readVarLen(start, 0, position);
    if (!length) break; // cut off
    const chunkEnd = position + length.end + length.value;
    if (chunkEnd > file.size) break; // cut off
    // the tag (2 bytes) is part of the length; a samples chunk also holds the stream id and count
    if (length.value < 2) {
      throw new Error(`XDF: the file is corrupt at byte ${position} (chunk too short)`);
    }
    // the kind of chunk (1 to 6: file header, stream header, samples, ...), right after the length
    const tag = start.getUint16(length.end, true);
    const contentStart = position + length.end + 2;

    if (tag === TAG_STREAM_HEADER) {
      // stream header: [stream id (uint32)][XML] — store the parsed XML under its stream id
      const content = await read(contentStart, chunkEnd);
      const xmlBytes = new Uint8Array(
        content.buffer,
        content.byteOffset + 4,
        content.byteLength - 4
      );
      getStream(content.getUint32(0, true)).header = parseStreamHeader(utf8.decode(xmlBytes));
    } else if (tag === TAG_SAMPLES) {
      // samples: [stream id (uint32)][sample count][samples] — note where they sit, don't read them
      const idAt = length.end + 2;
      const count = readVarLen(start, idAt + 4, contentStart + 4);
      const dataStart = position + (count?.end ?? Infinity);
      if (!count || dataStart > chunkEnd) {
        throw new Error(`XDF: the file is corrupt at byte ${position} (samples chunk too short)`);
      }
      const stream = getStream(start.getUint32(idAt, true));
      if (count.value > 0) {
        stream.chunks.push({
          firstSample: stream.nSamples,
          nSamples: count.value,
          dataStart,
          end: chunkEnd,
        });
        stream.nSamples += count.value;
      }
    }
    // other chunks are skipped (VIDEPE doesn't need them):
    // - file header: contain format version and recording date => not shown
    // - clock offset: lines up several streams => VIDEPE shows one (time = sample / fs)
    // - boundary: for recovering from corrupt bytes => chunks are found by their length here
    // - stream footer: missing after a crash and can be off by one => samples are counted instead
    position = chunkEnd;
  }
  return streams;
}

/**
 * Picks the stream to show: the first one typed EEG (case-insensitive), or else the first that
 * can be plotted at all — a regular sampling rate, numeric samples, and at least one sample.
 * Marker streams (irregular rate, text samples) are never picked.
 *
 * @returns {Object|undefined} the stream (see indexChunks), or undefined when none can be shown.
 */
function pickStream(streams) {
  const showable = [...streams.values()].filter(
    ({ header, nSamples }) =>
      header &&
      header.srate > 0 &&
      header.channelCount > 0 &&
      VALUE_FORMATS[header.format] &&
      nSamples > 0
  );
  return showable.find((s) => s.header.type.toLowerCase() === 'eeg') ?? showable[0];
}

// Index of the chunk holding `sample` — the last chunk whose first sample is at or before it
function findChunk(chunks, sample) {
  let lo = 0;
  let hi = chunks.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (chunks[mid].firstSample <= sample) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ─── Samples: demuxing ────────────────────────────────────────────────────────

/**
 * Decodes samples [startSample, endSample) from the samples chunks first..last, read from the
 * file as one byte range starting at `base`, into one array per channel in µV.
 *
 * Runs in bursts, pausing between them (see createFrameBudget) so demuxing a large buffered chunk
 * doesn't block the main thread in one shot. If `abortSignal` is aborted during a pause, stops and
 * throws an AbortError instead of finishing work whose result would be thrown away.
 */
async function demuxXdf({
  view,
  base,
  chunks,
  first,
  last,
  startSample,
  endSample,
  valueFormat,
  factors,
  fs,
  abortSignal,
}) {
  const nSamples = endSample - startSample;
  const nChannels = factors.length;
  const { bytes: valueBytes, read: readValue } = valueFormat;
  const sampleValuesBytes = nChannels * valueBytes;

  // Absolute timestamps from the sample index (the file's own timestamps are not used, see the top)
  const timestamps = new Float32Array(nSamples);
  for (let t = 0; t < nSamples; t++) timestamps[t] = (startSample + t) / fs;

  const channels = Array.from({ length: nChannels }, () => new Float32Array(nSamples));

  // initialise frame budget that allows for UI update pauses while loading the buffer
  const pauseIfOverBudget = createFrameBudget();

  for (let k = first; k <= last; k++) {
    const chunk = chunks[k];
    const chunkEnd = chunk.end - base;
    let at = chunk.dataStart - base;
    // walk the chunk's samples from its start: their size varies with the timestamp, so a sample
    // can only be found by stepping over the ones before it
    for (let s = 0; s < chunk.nSamples; s++) {
      const iSample = chunk.firstSample + s;
      if (iSample >= endSample) break;

      const timestampBytes = at < chunkEnd ? view.getUint8(at) : -1;
      const valuesAt = at + 1 + timestampBytes;
      if (
        (timestampBytes !== 0 && timestampBytes !== 8) ||
        valuesAt + sampleValuesBytes > chunkEnd
      ) {
        throw new Error(`XDF: the file is corrupt at byte ${base + at} (invalid sample)`);
      }

      if (iSample >= startSample) {
        const t = iSample - startSample;
        for (let ch = 0; ch < nChannels; ch++) {
          channels[ch][t] = readValue(view, valuesAt + ch * valueBytes) * factors[ch];
        }
        // every DEMUX_CLOCK_CHECK_INTERVAL samples (and only if there's more to do):
        // pause if this burst has used up its time budget
        const isClockCheck = (t + 1) % DEMUX_CLOCK_CHECK_INTERVAL === 0 && t + 1 < nSamples;
        if (isClockCheck) await pauseIfOverBudget(abortSignal);
      }
      at = valuesAt + sampleValuesBytes;
    }
  }

  return { timestamps, channels };
}

// ─── Loader ───────────────────────────────────────────────────────────────────

/**
 * Loads an XDF recording's metadata and returns a chunk-loading provider for its EEG stream. Takes
 * a File only — demo recordings are fetched and wrapped as Files by useDemoData first.
 *
 * Loading walks every chunk header once (see indexChunks), without reading the samples.
 *
 * @param {File} file - the .xdf file.
 * @returns {Promise<{
 *   channelNames: string[],
 *   fs: number,
 *   tMax: number,
 *   getChunk: (startTime: number, endTime: number, signal?: AbortSignal) =>
 *     Promise<{ timestamps: Float32Array, channels: Float32Array[] }>
 * }>} the provider:
 *   - `channelNames`: the labels from the stream description. When the description doesn't list
 *     every channel its labels can't be matched to the data, so all channels are named Ch1…ChN;
 *     a channel without a label is named Ch<its number> too.
 *   - `fs`: the stream's nominal sampling rate in Hz.
 *   - `tMax`: total recording duration in seconds (samples in the stream / fs).
 *   - `getChunk(startTime, endTime, signal)`: loads one time range (in seconds, clamped to
 *     [0, tMax]). Resolves to `channels[i]`, the samples of channel i in µV (or in its own unit,
 *     for non-voltage signals, or as stored when the description doesn't list every channel), and
 *     `timestamps`, absolute times in seconds (so `timestamps[0]` is the chunk's real start time).
 *     The optional `signal` (from an AbortController) cancels the request: once aborted, getChunk
 *     stops at its next check and rejects with an AbortError.
 * @throws {Error} when the file isn't an XDF file, is corrupt, or holds no stream that can be
 *   shown (a regular sampling rate, numeric samples, and at least one sample).
 */
export async function loadEegXdf(file) {
  // check magic code => read first 4 bytes, if not 'XDF:' => throw error
  const magic = utf8.decode(await file.slice(0, MAGIC.length).arrayBuffer());
  if (magic !== MAGIC) {
    throw new Error("XDF: not an XDF file (it doesn't start with 'XDF:')");
  }

  // index where every stream's samples sit in the file, then pick the stream to show (EEG first)
  const stream = pickStream(await indexChunks(file));
  if (!stream) {
    throw new Error(
      'XDF: the file holds no stream VIDEPE can show (one with a regular sampling rate and numeric samples, e.g. EEG)'
    );
  }
  const { header, chunks, nSamples } = stream;
  const { channelCount, srate: fs } = header;

  // The description's labels and units are only used when it lists exactly channel_count channels.
  // Otherwise nothing says which description belongs to which data channel (e.g. an eego file
  // describing 65 of 177 channels, with 'TRIGGER' on the 65th, which holds EEG), so the whole
  // description is ignored: all channels are named Ch1…ChN and shown as stored (no µV conversion).
  const described = header.channels.length === channelCount;
  const channelNames = Array.from(
    { length: channelCount },
    (_, i) => (described && header.channels[i].label) || `Ch${i + 1}`
  );
  // factor per channel converting its values to µV — 1 for non-voltages or unknown units
  const factors = Array.from({ length: channelCount }, (_, i) =>
    described ? (MICROVOLTS_PER_UNIT[header.channels[i].unit.toLowerCase()] ?? 1) : 1
  );

  // recording duration (s): all samples counted in the stream's chunks, at the nominal rate
  const tMax = nSamples / fs;

  // getChunk is the core of this loader:
  // it maps a requested time range to the samples chunks holding it, reads those in one go,
  // and decodes the requested samples. The returned timestamps are absolute (not relative to the
  // chunk) so they can be compared across chunks.
  const getChunk = async (startTime, endTime, abortSignal) => {
    abortSignal?.throwIfAborted(); // already cancelled before it started

    // Clamp requested times to recording duration, convert to sample indices
    const clampedStart = Math.max(0, Math.min(startTime, tMax));
    const clampedEnd = Math.max(0, Math.min(endTime, tMax));
    const startSample = Math.floor(clampedStart * fs);
    const endSample = Math.max(startSample, Math.min(nSamples, Math.ceil(clampedEnd * fs)));
    if (endSample === startSample) {
      return {
        timestamps: new Float32Array(0),
        channels: channelNames.map(() => new Float32Array(0)),
      };
    }

    // The samples chunks covering the range, read as one byte range (it can include other
    // streams' chunks lying in between, which are stepped over)
    const first = findChunk(chunks, startSample);
    const last = findChunk(chunks, endSample - 1);
    const base = chunks[first].dataStart;
    const buffer = await file.slice(base, chunks[last].end).arrayBuffer();
    abortSignal?.throwIfAborted(); // cancelled while the file was being read

    return demuxXdf({
      view: new DataView(buffer),
      base,
      chunks,
      first,
      last,
      startSample,
      endSample,
      valueFormat: VALUE_FORMATS[header.format],
      factors,
      fs,
      abortSignal,
    });
  };

  return { channelNames, fs, tMax, getChunk };
}
