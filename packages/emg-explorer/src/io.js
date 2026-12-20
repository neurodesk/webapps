/**
 * Strict multi-channel sEMG table ingestion supporting .csv, .tsv, .txt, and gzipped
 * .csv.gz / .tsv.gz inputs in both Browser and Node.js.
 */

const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_CHANNELS = 64;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INDEX_HEADER_RE = /^(?:frame|index|sample|sample_idx|row)$/i;
const TIME_HEADER_RE =
  /^(?:(?:time|t|sec|seconds|time_s|time_sec|time_ms|timestamp)(?:\s*[([]\s*(?:s|sec|seconds|ms|msec|milliseconds)\s*[)\]])?|x\s*[([]\s*(?:s|sec|seconds|ms|msec|milliseconds)\s*[)\]])$/i;
const TIME_MS_RE = /(?:_ms|[([]\s*(?:ms|msec|milliseconds)\s*[)\]])$/i;
const NONFINITE_TOKEN_RE = /^[+-]?(?:nan|inf|infinity)$/i;

export const UNIT_SCALES = {
  uV: { factor: 1, outputUnit: 'µV' },
  mV: { factor: 1000, outputUnit: 'µV' },
  V: { factor: 1e6, outputUnit: 'µV' },
  au: { factor: 1, outputUnit: 'a.u.' },
};

function isGzipBytes(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function gunzipCapped(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Gzip decompression requires DecompressionStream support');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_DECOMPRESSED_BYTES) {
        await reader.cancel();
        throw new Error(
          `Decompressed sEMG file exceeds ${MAX_DECOMPRESSED_BYTES / (1024 * 1024)} MB safety limit`,
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('safety limit')) {
      throw err;
    }
    const detail = err instanceof Error && err.message ? err.message : 'corrupt or truncated gzip stream';
    throw new Error(`Failed to decompress gzip sEMG file: ${detail}`);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decodeTextStrict(bytes) {
  if (bytes.length === 0) {
    throw new Error('Input sEMG file is empty');
  }
  // UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3));
  }
  // UTF-16 LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2));
  }
  // UTF-16 BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2));
  }
  // Reject BOM-less UTF-16 or binary NUL bytes
  const scanLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < scanLen; i += 1) {
    if (bytes[i] === 0x00) {
      throw new Error(
        'Input contains NUL bytes (unsupported binary or BOM-less UTF-16 file). Save as UTF-8 CSV/TSV.',
      );
    }
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function splitDelimitedLine(line, delimiter) {
  if (delimiter === 'whitespace') {
    if (line.includes('"')) {
      throw new Error('Malformed quote in whitespace-delimited sEMG line');
    }
    return line.trim().split(/\s+/);
  }
  const fields = [];
  let i = 0;
  const len = line.length;
  for (;;) {
    while (i < len && line[i] === ' ' && delimiter !== ' ') {
      i += 1;
    }
    if (i < len && line[i] === '"') {
      i += 1;
      let cur = '';
      let closed = false;
      while (i < len) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            cur += '"';
            i += 2;
          } else {
            closed = true;
            i += 1;
            break;
          }
        } else {
          cur += line[i];
          i += 1;
        }
      }
      if (!closed) {
        throw new Error('Unterminated quoted field in sEMG table');
      }
      while (i < len && line[i] === ' ' && delimiter !== ' ') {
        i += 1;
      }
      if (i < len && line[i] !== delimiter) {
        throw new Error('Malformed quoted field: unexpected characters after closing quote');
      }
      fields.push(cur.trim());
    } else {
      let cur = '';
      while (i < len && line[i] !== delimiter) {
        if (line[i] === '"') {
          throw new Error('Malformed quote inside unquoted CSV field');
        }
        cur += line[i];
        i += 1;
      }
      fields.push(cur.trim());
    }
    if (i >= len) {
      break;
    }
    i += 1; // skip delimiter
  }
  return fields;
}

function detectDelimiter(sampleLines) {
  const candidates = [',', '\t', ';'];
  for (const delim of candidates) {
    const counts = sampleLines.map((line) => splitDelimitedLine(line, delim).length);
    if (counts[0] >= 2 && counts.every((c) => c === counts[0])) {
      return delim;
    }
  }
  for (const delim of candidates) {
    if (splitDelimitedLine(sampleLines[0], delim).length >= 2) {
      return delim;
    }
  }
  const wsCounts = sampleLines.map((line) => line.trim().split(/\s+/).length);
  if (wsCounts[0] >= 1 && wsCounts.every((c) => c === wsCounts[0])) {
    return 'whitespace';
  }
  return ',';
}

function parseStrictNumber(token, rowNumber, colIndex) {
  if (token === '' || !STRICT_NUMBER_RE.test(token)) {
    throw new Error(
      `Invalid numeric value "${token}" at data row ${rowNumber}, column ${colIndex + 1}`,
    );
  }
  const val = Number(token);
  if (!Number.isFinite(val)) {
    throw new Error(
      `Non-finite numeric value "${token}" at data row ${rowNumber}, column ${colIndex + 1}`,
    );
  }
  return val;
}

function looksLikeHeader(tokens) {
  return tokens.some((tok) => !STRICT_NUMBER_RE.test(tok) && !NONFINITE_TOKEN_RE.test(tok));
}

function medianOfSorted(sorted) {
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function inferSampleRateFromTime(timeSec) {
  const n = timeSec.length;
  if (n < 2) {
    throw new Error('At least 2 samples are required to infer sampling rate from time column');
  }
  const diffs = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i += 1) {
    const dt = timeSec[i + 1] - timeSec[i];
    if (!(dt > 0) || !Number.isFinite(dt)) {
      throw new Error(
        `Time column must be strictly increasing (row ${i + 2}: ${timeSec[i]} -> ${timeSec[i + 1]})`,
      );
    }
    diffs[i] = dt;
  }
  const sorted = Float64Array.from(diffs).sort();
  const medDt = medianOfSorted(sorted);
  let maxRelJitter = 0;
  for (let i = 0; i < diffs.length; i += 1) {
    const rel = Math.abs(diffs[i] - medDt) / medDt;
    if (rel > maxRelJitter) {
      maxRelJitter = rel;
    }
  }
  if (maxRelJitter > 0.01) {
    throw new Error(
      `Irregular sampling interval detected (max step deviation ${(maxRelJitter * 100).toFixed(2)}% > 1%). Resample to a uniform grid first.`,
    );
  }

  const totalSpan = timeSec[n - 1] - timeSec[0];
  const rawFs = (n - 1) / totalSpan;
  const nearestInt = Math.round(rawFs);
  const snapped = nearestInt > 0 && Math.abs(rawFs - nearestInt) / rawFs <= 1e-6;
  const sampleRateHz = snapped ? nearestInt : rawFs;
  return { sampleRateHz, rawFs, snapped, maxRelJitter };
}

/**
 * Parse raw sEMG input (Uint8Array, ArrayBuffer, or string) into typed channel arrays.
 * @param {Uint8Array | ArrayBuffer | string} input
 * @param {{ filename?: string, inputUnit?: 'uV'|'mV'|'V'|'au', sampleRateHz?: number|'auto'|null }} [options]
 */
export async function parseEmgInput(input, options = {}) {
  const inputUnit = options.inputUnit ?? 'uV';
  if (!Object.prototype.hasOwnProperty.call(UNIT_SCALES, inputUnit)) {
    throw new Error(`Unsupported inputUnit "${inputUnit}". Expected one of: uV, mV, V, au`);
  }

  let text;
  let wasGzip = false;
  if (typeof input === 'string') {
    if (input.includes('\u0000')) {
      throw new Error('Input text contains NUL characters');
    }
    text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  } else {
    const rawBytes =
      input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
          ? new Uint8Array(input)
          : ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : null;
    if (!rawBytes) {
      throw new Error('parseEmgInput expects a string, Uint8Array, or ArrayBuffer');
    }
    if (isGzipBytes(rawBytes)) {
      wasGzip = true;
      const decompressed = await gunzipCapped(rawBytes);
      text = decodeTextStrict(decompressed);
    } else {
      if (options.filename && /\.gz$/i.test(options.filename)) {
        throw new Error(`File "${options.filename}" ends in .gz but does not have valid gzip magic bytes`);
      }
      text = decodeTextStrict(rawBytes);
    }
  }

  const rawLines = text.split(/\r\n|\n|\r/);
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    lines.push(trimmed);
  }
  if (lines.length < 2) {
    throw new Error('Input sEMG file must contain at least 2 non-empty rows');
  }

  const delimiter = detectDelimiter(lines.slice(0, Math.min(10, lines.length)));
  const firstTokens = splitDelimitedLine(lines[0], delimiter);
  const hasHeader = looksLikeHeader(firstTokens);
  const startRow = hasHeader ? 1 : 0;
  const colCount = firstTokens.length;
  const headers = hasHeader
    ? firstTokens.map((h, idx) => (h !== '' ? h : `Channel ${idx + 1}`))
    : Array.from({ length: colCount }, (_, idx) => `Channel ${idx + 1}`);

  const nSamples = lines.length - startRow;
  if (nSamples < 2) {
    throw new Error('Input sEMG file has fewer than 2 numeric data rows');
  }

  // Classify columns
  let timeCol = -1;
  let timeIsMs = false;
  let indexCol = -1;
  if (hasHeader) {
    for (let c = 0; c < colCount; c += 1) {
      if (timeCol < 0 && TIME_HEADER_RE.test(headers[c])) {
        timeCol = c;
        timeIsMs = TIME_MS_RE.test(headers[c]);
      } else if (indexCol < 0 && INDEX_HEADER_RE.test(headers[c])) {
        indexCol = c;
      }
    }
  }

  const channelCols = [];
  const channelNames = [];
  for (let c = 0; c < colCount; c += 1) {
    if (c === timeCol || c === indexCol) {
      continue;
    }
    channelCols.push(c);
    channelNames.push(headers[c]);
  }

  if (channelCols.length === 0) {
    throw new Error('No EMG signal columns found after separating time/index metadata columns');
  }
  if (channelCols.length > MAX_CHANNELS) {
    throw new Error(`Found ${channelCols.length} EMG channels; maximum supported is ${MAX_CHANNELS}`);
  }

  const timeValues = timeCol >= 0 ? new Float64Array(nSamples) : null;
  const rawChannels = channelCols.map(() => new Float64Array(nSamples));

  for (let r = 0; r < nSamples; r += 1) {
    const tokens = splitDelimitedLine(lines[startRow + r], delimiter);
    if (tokens.length !== colCount) {
      throw new Error(
        `Ragged table at data row ${r + 1}: expected ${colCount} columns, got ${tokens.length}`,
      );
    }
    if (timeCol >= 0) {
      const tv = parseStrictNumber(tokens[timeCol], r + 1, timeCol);
      timeValues[r] = timeIsMs ? tv / 1000 : tv;
    }
    if (indexCol >= 0) {
      parseStrictNumber(tokens[indexCol], r + 1, indexCol);
    }
    for (let ch = 0; ch < channelCols.length; ch += 1) {
      const c = channelCols[ch];
      rawChannels[ch][r] = parseStrictNumber(tokens[c], r + 1, c);
    }
  }

  // Scale into internal units (µV for voltage units, unchanged for a.u.)
  const { factor, outputUnit } = UNIT_SCALES[inputUnit];
  const channels = rawChannels.map((arr) => {
    if (factor === 1) {
      return arr;
    }
    const scaled = new Float64Array(nSamples);
    for (let i = 0; i < nSamples; i += 1) {
      scaled[i] = arr[i] * factor;
    }
    return scaled;
  });

  // Resolve sampling rate
  const warnings = [];
  const requestedFs = options.sampleRateHz;
  const isAutoFs =
    requestedFs === undefined ||
    requestedFs === null ||
    requestedFs === '' ||
    requestedFs === 'auto';

  let sampleRateHz;
  let sampleRateSource;
  let timeOriginSec = 0;
  let maxRelJitter = 0;

  if (timeValues !== null) {
    const inferred = inferSampleRateFromTime(timeValues);
    maxRelJitter = inferred.maxRelJitter;
    timeOriginSec = timeValues[0];
    if (isAutoFs) {
      sampleRateHz = inferred.sampleRateHz;
      sampleRateSource = 'time_column';
    } else {
      const explicitFs = Number(requestedFs);
      if (!Number.isFinite(explicitFs) || explicitFs <= 0) {
        throw new Error(`Sampling rate must be a positive finite number, got "${requestedFs}"`);
      }
      sampleRateHz = explicitFs;
      sampleRateSource = 'user_override';
      const relDiff = Math.abs(explicitFs - inferred.sampleRateHz) / inferred.sampleRateHz;
      if (relDiff > 0.01) {
        warnings.push(
          `User sampling rate (${explicitFs} Hz) differs from time column (${inferred.sampleRateHz.toFixed(2)} Hz) by ${(relDiff * 100).toFixed(1)}%.`,
        );
      }
    }
  } else {
    if (isAutoFs) {
      throw new Error(
        'No time column detected; an explicit positive sampling rate (Hz) is required.',
      );
    }
    const explicitFs = Number(requestedFs);
    if (!Number.isFinite(explicitFs) || explicitFs <= 0) {
      throw new Error(`Sampling rate must be a positive finite number, got "${requestedFs}"`);
    }
    sampleRateHz = explicitFs;
    sampleRateSource = 'user_specified';
  }

  return {
    filename: options.filename ?? 'signal.csv',
    wasGzip,
    delimiter,
    hasHeader,
    nSamples,
    durationSec: nSamples / sampleRateHz,
    sampleRateHz,
    sampleRateSource,
    timeColumnName: timeCol >= 0 ? headers[timeCol] : null,
    indexColumnName: indexCol >= 0 ? headers[indexCol] : null,
    timeOriginSec,
    maxRelJitter,
    inputUnit,
    outputUnit,
    unitScaleFactor: factor,
    channelNames,
    channels,
    rawChannels,
    warnings,
  };
}
