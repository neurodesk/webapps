/**
 * Strict multi-channel sEMG table ingestion supporting .csv, .tsv, .txt, and gzipped
 * .csv.gz / .tsv.gz inputs in both Browser and Node.js.
 */

const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_CHANNELS = 64;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INDEX_HEADER_RE = /^(?:frame|index|sample|sample_idx|row)$/i;
const TIME_EXACT_RE =
  /^(?:(?:time|t|sec|seconds|time_s|time_sec|time_ms|timestamp)(?:\s*[([]\s*(?:s|sec|seconds|ms|msec|milliseconds)\s*[)\]])?|x\s*[([]\s*(?:s|sec|seconds|ms|msec|milliseconds)\s*[)\]])$/i;
const TIME_BRACKETED_SUFFIX_RE =
  /^(?:time|t|sec|seconds|time_s|time_sec|time_ms|timestamp|x)\s*[([]\s*(?:s|sec|seconds|ms|msec|milliseconds)\s*[)\]](?:[._]\d+)$/i;
const TIME_WORD_SUFFIX_RE = /^(?:time|timestamp|time_s|time_sec|time_ms)(?:[._]\d+)$/i;
const TIME_MS_RE = /(?:_ms|[([]\s*(?:ms|msec|milliseconds)\s*[)\]])(?:[._]\d+)?$/i;
const MAX_ROUNDED_GRID_RES_RATIO = 0.005;
const HEADER_BRACKET_UNIT_RE =
  /[([]\s*(uV|µV|μV|mV|V|microvolts?|millivolts?|volts?)\s*[)\]](?:[._]\d+)?$/i;
const HEADER_SUFFIX_UNIT_RE = /_(uV|µV|μV|mV)(?:[._]\d+)?$/i;
const NONFINITE_TOKEN_RE = /^[+-]?(?:nan|inf|infinity)$/i;

export function parseHeaderVoltageUnit(header) {
  const text = String(header ?? '').trim();
  if (!text) return null;
  const match = text.match(HEADER_BRACKET_UNIT_RE) ?? text.match(HEADER_SUFFIX_UNIT_RE);
  if (!match) return null;
  const token = match[1].toLowerCase();
  if (token === 'uv' || token === 'µv' || token === 'μv' || token.startsWith('microvolt')) {
    return 'uV';
  }
  if (token === 'mv' || token.startsWith('millivolt')) {
    return 'mV';
  }
  if (token === 'v' || token.startsWith('volt')) {
    return 'V';
  }
  return null;
}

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

function decodeTextStrict(bytes, warnings = []) {
  if (bytes.length === 0) {
    throw new Error('Input sEMG file is empty');
  }
  // UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    try {
      return {
        text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3)),
        usedFallbackEncoding: false,
      };
    } catch {
      warnings.push('Input had a UTF-8 BOM but contained invalid UTF-8 bytes; decoded using Windows-1252 (Latin-1).');
      return {
        text: new TextDecoder('windows-1252').decode(bytes.subarray(3)),
        usedFallbackEncoding: true,
      };
    }
  }
  // UTF-16 LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      text: new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2)),
      usedFallbackEncoding: false,
    };
  }
  // UTF-16 BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      text: new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2)),
      usedFallbackEncoding: false,
    };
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
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      usedFallbackEncoding: false,
    };
  } catch {
    warnings.push('Input was not valid UTF-8; decoded using Windows-1252 (Latin-1).');
    return {
      text: new TextDecoder('windows-1252').decode(bytes),
      usedFallbackEncoding: true,
    };
  }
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

function parseStrictNumber(token, rowNumber, colIndex, usedFallbackEncoding = false) {
  if (token === '' || !STRICT_NUMBER_RE.test(token)) {
    const encNote =
      usedFallbackEncoding && /[^\x20-\x7e]/.test(token)
        ? ' (non-UTF-8 byte decoded via Windows-1252)'
        : '';
    throw new Error(
      `Invalid numeric value "${token}" at data row ${rowNumber}, column ${colIndex + 1}${encNote}`,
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

function decimalPlacesOfToken(token) {
  const s = token.trim();
  const expIdx = s.search(/[eE]/);
  const mantissa = expIdx >= 0 ? s.slice(0, expIdx) : s;
  const exp = expIdx >= 0 ? parseInt(s.slice(expIdx + 1), 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  const fracDigits = dotIdx >= 0 ? mantissa.length - dotIdx - 1 : 0;
  return Math.max(0, Math.min(12, fracDigits - (Number.isFinite(exp) ? exp : 0)));
}

function looksLikeHeader(tokens) {
  return tokens.some((tok) => !STRICT_NUMBER_RE.test(tok) && !NONFINITE_TOKEN_RE.test(tok));
}

function medianOfSorted(sorted) {
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function inferSampleRateFromTime(timeSec, timeQuantumSec = 0, { allowCoarseRounded = false } = {}) {
  const n = timeSec.length;
  if (n < 2) {
    throw new Error('At least 2 samples are required to infer sampling rate from time column');
  }
  const diffs = new Float64Array(n - 1);
  let zeroStepRow = -1;
  for (let i = 0; i < n - 1; i += 1) {
    const dt = timeSec[i + 1] - timeSec[i];
    if (!Number.isFinite(dt) || dt < 0) {
      throw new Error(
        `Time column must be strictly increasing (row ${i + 2}: ${timeSec[i]} -> ${timeSec[i + 1]})`,
      );
    }
    if (dt === 0 && zeroStepRow < 0) {
      zeroStepRow = i;
    }
    diffs[i] = dt;
  }

  const totalSpan = timeSec[n - 1] - timeSec[0];
  if (!(totalSpan > 0) || !Number.isFinite(totalSpan)) {
    throw new Error('Time column must span a positive duration');
  }

  const sorted = Float64Array.from(diffs).sort();
  const medDt = medianOfSorted(sorted);
  let maxRelJitter = 0;
  if (medDt > 0) {
    for (let i = 0; i < diffs.length; i += 1) {
      const rel = Math.abs(diffs[i] - medDt) / medDt;
      if (rel > maxRelJitter) {
        maxRelJitter = rel;
      }
    }
  } else {
    maxRelJitter = Infinity;
  }

  // Fast path: unrounded regular grid within 1% step tolerance (identical to prior behavior)
  if (zeroStepRow < 0 && maxRelJitter <= 0.01) {
    const rawFs = (n - 1) / totalSpan;
    const nearestInt = Math.round(rawFs);
    const snapped = nearestInt > 0 && Math.abs(rawFs - nearestInt) / rawFs <= 1e-6;
    const sampleRateHz = snapped ? nearestInt : rawFs;
    return { sampleRateHz, rawFs, snapped, maxRelJitter, roundedGrid: false };
  }

  // Rounded-timestamp uniform grid test: if timestamps were rounded to printed decimal resolution q,
  // residuals r[i] = t[i] - dtFit * i lie inside an interval of width <= q (plus tiny OLS bias margin),
  // and every step lies within [max(0, dtFit - q), dtFit + q].
  if (timeQuantumSec > 0 && n >= 3) {
    const meanI = (n - 1) / 2;
    let meanT = 0;
    for (let i = 0; i < n; i += 1) {
      meanT += timeSec[i];
    }
    meanT /= n;
    let sxx = 0;
    let sxt = 0;
    for (let i = 0; i < n; i += 1) {
      const di = i - meanI;
      sxx += di * di;
      sxt += di * (timeSec[i] - meanT);
    }
    const dtFit = sxx > 0 ? sxt / sxx : 0;
    if (dtFit > 0 && Number.isFinite(dtFit)) {
      let rMin = Infinity;
      let rMax = -Infinity;
      let stepsWithinQuantum = true;
      const minStep = Math.max(0, dtFit - timeQuantumSec - 1e-9);
      const maxStep = dtFit + timeQuantumSec + 1e-9;
      for (let i = 0; i < n; i += 1) {
        const r = timeSec[i] - dtFit * i;
        if (r < rMin) rMin = r;
        if (r > rMax) rMax = r;
        if (i < n - 1 && (diffs[i] < minStep || diffs[i] > maxStep)) {
          stepsWithinQuantum = false;
        }
      }
      const residualSpread = rMax - rMin;
      if (stepsWithinQuantum && residualSpread <= 1.05 * timeQuantumSec + 1e-9) {
        if (!allowCoarseRounded && timeQuantumSec / totalSpan > MAX_ROUNDED_GRID_RES_RATIO) {
          throw new Error(
            `Time column resolution (${timeQuantumSec} s over ${totalSpan.toFixed(2)} s) is too coarse to infer sampling rate reliably; enter an explicit positive sampling rate (Hz).`,
          );
        }
        const rawFs = 1 / dtFit;
        const nearestInt = Math.round(rawFs);
        const snapped = nearestInt > 0 && Math.abs(rawFs - nearestInt) / rawFs <= 1e-6;
        const sampleRateHz = snapped ? nearestInt : rawFs;
        return { sampleRateHz, rawFs, snapped, maxRelJitter, roundedGrid: true, timeQuantumSec };
      }
    }
  }

  if (zeroStepRow >= 0) {
    throw new Error(
      `Time column must be strictly increasing (row ${zeroStepRow + 2}: ${timeSec[zeroStepRow]} -> ${timeSec[zeroStepRow + 1]})`,
    );
  }
  throw new Error(
    `Irregular sampling interval detected (max step deviation ${(maxRelJitter * 100).toFixed(2)}% > 1%). Resample to a uniform grid first.`,
  );
}

/**
 * Parse raw sEMG input (Uint8Array, ArrayBuffer, or string) into typed channel arrays.
 * @param {Uint8Array | ArrayBuffer | string} input
 * @param {{ filename?: string, inputUnit?: 'auto'|'uV'|'mV'|'V'|'au', fallbackInputUnit?: 'uV'|'mV'|'V'|'au', sampleRateHz?: number|'auto'|null }} [options]
 */
export async function parseEmgInput(input, options = {}) {
  const requestedUnit = options.inputUnit;
  const isAutoUnit =
    requestedUnit === undefined || requestedUnit === null || requestedUnit === 'auto';
  if (!isAutoUnit && !Object.prototype.hasOwnProperty.call(UNIT_SCALES, requestedUnit)) {
    throw new Error(`Unsupported inputUnit "${requestedUnit}". Expected one of: auto, uV, mV, V, au`);
  }
  const fallbackUnit = options.fallbackInputUnit ?? 'uV';
  if (!Object.prototype.hasOwnProperty.call(UNIT_SCALES, fallbackUnit)) {
    throw new Error(`Unsupported fallbackInputUnit "${fallbackUnit}". Expected one of: uV, mV, V, au`);
  }

  const warnings = [];
  let text;
  let wasGzip = false;
  let usedFallbackEncoding = false;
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
      const decoded = decodeTextStrict(decompressed, warnings);
      text = decoded.text;
      usedFallbackEncoding = decoded.usedFallbackEncoding;
    } else {
      if (options.filename && /\.gz$/i.test(options.filename)) {
        throw new Error(`File "${options.filename}" ends in .gz but does not have valid gzip magic bytes`);
      }
      const decoded = decodeTextStrict(rawBytes, warnings);
      text = decoded.text;
      usedFallbackEncoding = decoded.usedFallbackEncoding;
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

  // Classify columns:
  // - Exact time headers and bracketed-unit suffixed headers (e.g. "X [s].1") are always time.
  // - Bare-word suffixed headers without a bracketed unit (e.g. "time.1", "time_s.1") are only
  //   treated as time if their parsed values increase steadily; otherwise they remain channels.
  // - Bare "T_1", "T.1", "sec_1", "x.1" are never treated as time columns.
  const colKind = new Array(colCount).fill('channel');
  let indexCol = -1;
  if (hasHeader) {
    for (let c = 0; c < colCount; c += 1) {
      if (TIME_EXACT_RE.test(headers[c]) || TIME_BRACKETED_SUFFIX_RE.test(headers[c])) {
        colKind[c] = 'time_certain';
      } else if (TIME_WORD_SUFFIX_RE.test(headers[c])) {
        colKind[c] = 'time_maybe';
      } else if (indexCol < 0 && INDEX_HEADER_RE.test(headers[c])) {
        indexCol = c;
        colKind[c] = 'index';
      }
    }
  }

  const nonIndexCols = [];
  for (let c = 0; c < colCount; c += 1) {
    if (c !== indexCol) nonIndexCols.push(c);
  }
  const certainTimeCount = nonIndexCols.filter((c) => colKind[c] === 'time_certain').length;
  const maxPossibleChannels = nonIndexCols.length - certainTimeCount;
  if (maxPossibleChannels === 0) {
    throw new Error('No EMG signal columns found after separating time/index metadata columns');
  }

  // Parse all non-index columns so candidate suffixed time columns can be checked by data monotonicity
  const parsedCols = new Map();
  const colMaxDecimals = new Map();
  for (const c of nonIndexCols) {
    parsedCols.set(c, new Float64Array(nSamples));
    if (colKind[c] === 'time_certain' || colKind[c] === 'time_maybe') {
      colMaxDecimals.set(c, 0);
    }
  }

  for (let r = 0; r < nSamples; r += 1) {
    const tokens = splitDelimitedLine(lines[startRow + r], delimiter);
    if (tokens.length !== colCount) {
      throw new Error(
        `Ragged table at data row ${r + 1}: expected ${colCount} columns, got ${tokens.length}`,
      );
    }
    if (indexCol >= 0) {
      parseStrictNumber(tokens[indexCol], r + 1, indexCol, usedFallbackEncoding);
    }
    for (const c of nonIndexCols) {
      const tok = tokens[c];
      const val = parseStrictNumber(tok, r + 1, c, usedFallbackEncoding);
      parsedCols.get(c)[r] = val;
      if (colMaxDecimals.has(c)) {
        const dec = decimalPlacesOfToken(tok);
        if (dec > colMaxDecimals.get(c)) colMaxDecimals.set(c, dec);
      }
    }
  }

  // Finalize time columns vs signal channels
  const timeCols = [];
  const channelCols = [];
  const channelNames = [];
  for (const c of nonIndexCols) {
    const isMs = TIME_MS_RE.test(headers[c]);
    if (colKind[c] === 'time_certain') {
      timeCols.push({ col: c, isMs, name: headers[c] });
    } else if (colKind[c] === 'time_maybe') {
      const raw = parsedCols.get(c);
      const sec = isMs ? Float64Array.from(raw, (v) => v / 1000) : raw;
      const qSec = 10 ** -(colMaxDecimals.get(c) ?? 0) * (isMs ? 1e-3 : 1);
      let isSteadyTime = false;
      try {
        inferSampleRateFromTime(sec, qSec, { allowCoarseRounded: true });
        isSteadyTime = true;
      } catch {
        isSteadyTime = false;
      }
      if (isSteadyTime) {
        timeCols.push({ col: c, isMs, name: headers[c] });
      } else {
        channelCols.push(c);
        channelNames.push(headers[c]);
      }
    } else {
      channelCols.push(c);
      channelNames.push(headers[c]);
    }
  }

  if (channelCols.length === 0) {
    throw new Error('No EMG signal columns found after separating time/index metadata columns');
  }
  if (channelCols.length > MAX_CHANNELS) {
    throw new Error(`Found ${channelCols.length} EMG channels; maximum supported is ${MAX_CHANNELS}`);
  }

  const timeCol = timeCols.length > 0 ? timeCols[0].col : -1;
  const timeIsMs = timeCols.length > 0 ? timeCols[0].isMs : false;
  const extraTimeCols = timeCols.slice(1);
  const maxTimeDecimals = timeCol >= 0 ? (colMaxDecimals.get(timeCol) ?? 0) : 0;

  let timeValues = null;
  const extraTimeMaxDiffs = extraTimeCols.map(() => 0);
  if (timeCol >= 0) {
    const rawPrimary = parsedCols.get(timeCol);
    timeValues = timeIsMs ? Float64Array.from(rawPrimary, (v) => v / 1000) : rawPrimary;
    for (let k = 0; k < extraTimeCols.length; k += 1) {
      const extra = extraTimeCols[k];
      const rawExtra = parsedCols.get(extra.col);
      let maxDiff = 0;
      for (let r = 0; r < nSamples; r += 1) {
        const extraSec = extra.isMs ? rawExtra[r] / 1000 : rawExtra[r];
        const diff = Math.abs(extraSec - timeValues[r]);
        if (diff > maxDiff) maxDiff = diff;
      }
      extraTimeMaxDiffs[k] = maxDiff;
    }
  }

  const rawChannels = channelCols.map((c) => parsedCols.get(c));

  // Detect voltage units declared in EMG channel headers (e.g. "[V]", "(mV)", "(µV)", "_mV").
  // Apply automatically ONLY when every signal channel declares the same unit; if only some
  // channels declare a unit (e.g. an auxiliary "Trigger (V)" alongside unlabelled EMG), keep
  // the fallback/selected unit and warn.
  const labelledChannels = [];
  const headerUnits = new Set();
  for (const name of channelNames) {
    const unit = parseHeaderVoltageUnit(name);
    if (unit) {
      labelledChannels.push({ name, unit });
      headerUnits.add(unit);
    }
  }
  let detectedInputUnit = null;
  const allChannelsLabelled = labelledChannels.length === channelNames.length;
  if (allChannelsLabelled && headerUnits.size === 1) {
    [detectedInputUnit] = headerUnits;
  }

  const inputUnit = isAutoUnit ? (detectedInputUnit ?? fallbackUnit) : requestedUnit;
  const inputUnitSource = isAutoUnit
    ? detectedInputUnit
      ? 'header'
      : 'default'
    : 'explicit';
  const unitDisplay = inputUnit === 'uV' ? 'µV' : inputUnit === 'au' ? 'a.u.' : inputUnit;

  if (headerUnits.size > 1) {
    warnings.push(
      `Channel headers declare mixed voltage units (${[...headerUnits].join(', ')}); the setting ${unitDisplay} is used for all channels.`,
    );
  } else if (labelledChannels.length > 0 && !allChannelsLabelled) {
    const namesPreview = labelledChannels.slice(0, 6).map((x) => x.name).join(', ');
    const more = labelledChannels.length > 6 ? ` and ${labelledChannels.length - 6} more` : '';
    const verb = labelledChannels.length === 1 ? 'declares' : 'declare';
    warnings.push(
      `Only ${namesPreview}${more} ${verb} a unit; the setting ${unitDisplay} is used for all channels.`,
    );
  } else if (!isAutoUnit && detectedInputUnit && inputUnit !== detectedInputUnit) {
    warnings.push(
      `Column headers indicate "${detectedInputUnit}" but Input unit is set to "${inputUnit}"; verify the unit setting.`,
    );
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
    const timeQuantumSec = 10 ** -maxTimeDecimals * (timeIsMs ? 1e-3 : 1);
    timeOriginSec = timeValues[0];
    if (isAutoFs) {
      const inferred = inferSampleRateFromTime(timeValues, timeQuantumSec);
      maxRelJitter = inferred.maxRelJitter;
      sampleRateHz = inferred.sampleRateHz;
      sampleRateSource = 'time_column';
      if (inferred.roundedGrid) {
        warnings.push(
          `Time column appears rounded to ${timeQuantumSec} s resolution; inferred ${sampleRateHz.toFixed(2)} Hz from linear fit.`,
        );
      }
    } else {
      const explicitFs = Number(requestedFs);
      if (!Number.isFinite(explicitFs) || explicitFs <= 0) {
        throw new Error(`Sampling rate must be a positive finite number, got "${requestedFs}"`);
      }
      sampleRateHz = explicitFs;
      sampleRateSource = 'user_override';
      try {
        const inferred = inferSampleRateFromTime(timeValues, timeQuantumSec);
        maxRelJitter = inferred.maxRelJitter;
        const relDiff = Math.abs(explicitFs - inferred.sampleRateHz) / inferred.sampleRateHz;
        if (relDiff > 0.01) {
          warnings.push(
            `User sampling rate (${explicitFs} Hz) differs from time column (${inferred.sampleRateHz.toFixed(2)} Hz) by ${(relDiff * 100).toFixed(1)}%.`,
          );
        }
      } catch (err) {
        warnings.push(
          `Using explicit sample rate (${explicitFs} Hz); time column check failed (${err instanceof Error ? err.message : String(err)}).`,
        );
      }
    }

    if (extraTimeCols.length > 0) {
      const agreeTol = Math.max(timeQuantumSec, 1e-3, 0.5 / sampleRateHz);
      const agreed = [];
      for (let k = 0; k < extraTimeCols.length; k += 1) {
        const extra = extraTimeCols[k];
        if (extraTimeMaxDiffs[k] > agreeTol) {
          warnings.push(
            `Excluded duplicate time column "${extra.name}" (max difference from "${headers[timeCol]}": ${extraTimeMaxDiffs[k].toFixed(4)} s).`,
          );
        } else {
          agreed.push(extra.name);
        }
      }
      if (agreed.length > 0) {
        warnings.push(`Excluded ${agreed.length} duplicate time column(s) (${agreed.join(', ')}).`);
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
    extraTimeColumnNames: extraTimeCols.map((t) => t.name),
    indexColumnName: indexCol >= 0 ? headers[indexCol] : null,
    timeOriginSec,
    maxRelJitter,
    inputUnit,
    detectedInputUnit,
    inputUnitSource,
    outputUnit,
    unitScaleFactor: factor,
    channelNames,
    channels,
    rawChannels,
    warnings,
  };
}
