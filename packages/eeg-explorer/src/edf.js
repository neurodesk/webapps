// Binary EDF / EDF+ / BDF / BDF+ parser (Kemp et al. 1992; Kemp & Olivan 2003; BioSemi BDF).
// Strictly decodes header metadata as ISO-8859-1 (Latin-1) so 0xB5 ('µ') never corrupts,
// strips patient/recording identifiers from public summaries for privacy, enforces explicit
// numeric parsing and size budgets, parses EDF+/BDF+ TAL annotations & EDF+D discontinuities,
// and supports windowed record extraction without decoding an entire multi-hour file into RAM.

import { classifyChannels, parseVoltageScaleToUv } from './montage.js';

export const MAX_INFLATED_BYTES = 128 * 1024 * 1024; // 128 MiB hard binary budget
export const MAX_DECODED_SAMPLES = 24_000_000; // ~192 MB as Float64 across channels

const ASCII_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const ASCII_INT_RE = /^[+-]?\d+$/;

function readLatin1(bytes, start, length) {
  let out = '';
  const end = start + length;
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function parseStrictNumber(raw, fieldName) {
  const s = raw.trim();
  if (!ASCII_FLOAT_RE.test(s)) {
    throw new Error(`Invalid numeric value "${s}" in EDF/BDF header field "${fieldName}".`);
  }
  const v = Number(s);
  if (!Number.isFinite(v)) {
    throw new Error(`Non-finite value in EDF/BDF header field "${fieldName}".`);
  }
  return v;
}

function parseStrictInt(raw, fieldName) {
  const s = raw.trim();
  if (!ASCII_INT_RE.test(s)) {
    throw new Error(`Invalid integer value "${s}" in EDF/BDF header field "${fieldName}".`);
  }
  const v = Number(s);
  if (!Number.isSafeInteger(v)) {
    throw new Error(`Out-of-range integer in EDF/BDF header field "${fieldName}".`);
  }
  return v;
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function decodeAnnotationText(sub) {
  try {
    return UTF8_FATAL.decode(sub);
  } catch {
    return readLatin1(sub, 0, sub.length);
  }
}

/**
 * Parse one EDF+/BDF+ Time-Stamped Annotations List (TAL) byte buffer.
 * Returns { recordOnsetSec, events: [{ onsetSec, durationSec, label }] }.
 */
export function parseTalBytes(rawBytes) {
  let recordOnsetSec = null;
  const events = [];

  let pos = 0;
  const len = rawBytes.length;
  while (pos < len) {
    // Skip leading NUL padding between TAL entries
    while (pos < len && rawBytes[pos] === 0) pos++;
    if (pos >= len) break;

    // A TAL ends at the next NUL byte (0x00)
    let end = pos;
    while (end < len && rawBytes[end] !== 0) end++;

    // Split TAL by 0x14 (DC4)
    const parts = [];
    let segStart = pos;
    for (let i = pos; i <= end; i++) {
      if (i === end || rawBytes[i] === 0x14) {
        parts.push(rawBytes.subarray(segStart, i));
        segStart = i + 1;
      }
    }

    if (parts.length >= 2) {
      // First part: onset[0x15 duration]
      const timePart = parts[0];
      let sep = -1;
      for (let i = 0; i < timePart.length; i++) {
        if (timePart[i] === 0x15) {
          sep = i;
          break;
        }
      }
      const onsetStr = readLatin1(timePart, 0, sep >= 0 ? sep : timePart.length).trim();
      const durStr = sep >= 0 ? readLatin1(timePart, sep + 1, timePart.length - sep - 1).trim() : '';
      if (ASCII_FLOAT_RE.test(onsetStr)) {
        const onsetSec = Number(onsetStr);
        const durationSec = durStr && ASCII_FLOAT_RE.test(durStr) ? Number(durStr) : 0;
        // First time-keeping TAL has an empty annotation immediately after onset+0x14
        if (recordOnsetSec === null && parts[1].length === 0) {
          recordOnsetSec = onsetSec;
          // Any additional non-empty labels in the same TAL (parts[2..]) are events at recordOnsetSec
          for (let k = 2; k < parts.length; k++) {
            if (parts[k].length > 0) {
              const label = decodeAnnotationText(parts[k]).trim();
              if (label) events.push({ onsetSec, durationSec, label });
            }
          }
        } else {
          for (let k = 1; k < parts.length; k++) {
            if (parts[k].length > 0) {
              const label = decodeAnnotationText(parts[k]).trim();
              if (label) events.push({ onsetSec, durationSec, label });
            }
          }
        }
      }
    }

    pos = end + 1;
  }

  return { recordOnsetSec, events };
}

/**
 * Parse only the EDF / EDF+ / BDF / BDF+ header (does not decode waveform samples).
 * Privacy: patientId and recordingId are intentionally omitted from the returned object.
 */
export function parseEdfHeader(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 256) {
    throw new Error('File is too small to be a valid EDF or BDF recording (< 256 bytes).');
  }
  if (bytes.byteLength > MAX_INFLATED_BYTES) {
    throw new Error(
      `Recording exceeds the ${Math.round(MAX_INFLATED_BYTES / (1024 * 1024))} MiB browser memory limit.`,
    );
  }

  const isBdf = bytes[0] === 0xff && readLatin1(bytes, 1, 7) === 'BIOSEMI';
  const versionAscii = readLatin1(bytes, 0, 8);
  const isEdf = !isBdf && versionAscii.trim() === '0';
  if (!isBdf && !isEdf) {
    throw new Error('Unsupported file header: expected an EDF/EDF+ ("0       ") or BioSemi BDF/BDF+ file.');
  }

  const format = isBdf ? 'BDF' : 'EDF';
  const bytesPerSample = isBdf ? 3 : 2;
  const startDate = readLatin1(bytes, 168, 8).trim();
  const startTime = readLatin1(bytes, 176, 8).trim();
  const headerBytes = parseStrictInt(readLatin1(bytes, 184, 8), 'headerBytes');
  const reserved = readLatin1(bytes, 192, 44).trim();
  const declaredRecords = parseStrictInt(readLatin1(bytes, 236, 8), 'numRecords');
  const recordDurationSec = parseStrictNumber(readLatin1(bytes, 244, 8), 'recordDurationSec');
  const numSignals = parseStrictInt(readLatin1(bytes, 252, 4), 'numSignals');

  if (numSignals < 1 || numSignals > 4096) {
    throw new Error(`Invalid signal count (${numSignals}) in ${format} header.`);
  }
  const expectedHeaderBytes = 256 + numSignals * 256;
  if (headerBytes !== expectedHeaderBytes) {
    throw new Error(`Header byte count mismatch: header declares ${headerBytes}, expected ${expectedHeaderBytes}.`);
  }
  if (bytes.byteLength < headerBytes) {
    throw new Error(`Truncated ${format} header: file has ${bytes.byteLength} bytes, expected at least ${headerBytes}.`);
  }
  if (recordDurationSec < 0) {
    throw new Error(`Invalid negative record duration (${recordDurationSec} s) in ${format} header.`);
  }

  const isPlus = /^(?:EDF|BDF)\+[CD]/i.test(reserved);
  const isDiscontinuous = /^(?:EDF|BDF)\+D/i.test(reserved);

  // Signal header fields (each laid out across all ns signals contiguously)
  const readSignalStrings = (offset, width) => {
    const out = new Array(numSignals);
    for (let i = 0; i < numSignals; i++) {
      out[i] = readLatin1(bytes, offset + i * width, width);
    }
    return out;
  };

  let off = 256;
  const rawLabels = readSignalStrings(off, 16);
  off += numSignals * 16;
  const transducers = readSignalStrings(off, 80);
  off += numSignals * 80;
  const physDims = readSignalStrings(off, 8);
  off += numSignals * 8;
  const physMinStr = readSignalStrings(off, 8);
  off += numSignals * 8;
  const physMaxStr = readSignalStrings(off, 8);
  off += numSignals * 8;
  const digMinStr = readSignalStrings(off, 8);
  off += numSignals * 8;
  const digMaxStr = readSignalStrings(off, 8);
  off += numSignals * 8;
  const prefilters = readSignalStrings(off, 80);
  off += numSignals * 80;
  const numSamplesStr = readSignalStrings(off, 8);

  const classified = classifyChannels(rawLabels, physDims);
  const channels = [];
  const degenerateSkipped = [];
  let recordBytes = 0;
  let sampleByteOffset = 0;

  for (let i = 0; i < numSignals; i++) {
    let cls = classified[i];
    const samplesPerRecord = parseStrictInt(numSamplesStr[i], `samplesPerRecord[${i}]`);
    if (samplesPerRecord < 0) {
      throw new Error(`Invalid samples-per-record (${samplesPerRecord}) for channel "${cls.displayLabel}".`);
    }

    let physMin = 0;
    let physMax = 1;
    let digMin = 0;
    let digMax = 1;
    let gain = 1;
    let offset = 0;

    if (cls.kind !== 'annotation') {
      if (cls.isEeg) {
        digMin = parseStrictInt(digMinStr[i], `digMin[${i}]`);
        digMax = parseStrictInt(digMaxStr[i], `digMax[${i}]`);
        if (digMax === digMin) {
          // Placeholder / separator channels (e.g. CHB-MIT "-") have digMin === digMax === 0;
          // treat them as non-EEG with a warning instead of rejecting the recording.
          degenerateSkipped.push(cls.displayLabel);
          cls = {
            ...cls,
            canonicalName: null,
            kind: 'non-eeg',
            isEeg: false,
            isBipolar: false,
            isDuplicateCanonical: false,
            coords: null,
          };
          try {
            physMin = parseStrictNumber(physMinStr[i], `physMin[${i}]`);
            physMax = parseStrictNumber(physMaxStr[i], `physMax[${i}]`);
          } catch {
            // Keep default physical bounds for degenerate non-EEG channel
          }
        } else {
          physMin = parseStrictNumber(physMinStr[i], `physMin[${i}]`);
          physMax = parseStrictNumber(physMaxStr[i], `physMax[${i}]`);
          gain = (physMax - physMin) / (digMax - digMin);
          offset = physMin - gain * digMin;
        }
      } else {
        // Non-EEG auxiliary/status channels may leave calibration headers blank or degenerate;
        // parse leniently without rejecting the recording.
        try {
          physMin = parseStrictNumber(physMinStr[i], `physMin[${i}]`);
          physMax = parseStrictNumber(physMaxStr[i], `physMax[${i}]`);
          digMin = parseStrictInt(digMinStr[i], `digMin[${i}]`);
          digMax = parseStrictInt(digMaxStr[i], `digMax[${i}]`);
          if (digMax !== digMin) {
            gain = (physMax - physMin) / (digMax - digMin);
            offset = physMin - gain * digMin;
          }
        } catch {
          // Keep default unit gain/offset for non-EEG channel
        }
      }
    }

    const physDim = physDims[i].trim();
    const scaleToUv = parseVoltageScaleToUv(physDim);
    const assumedUv = cls.isEeg && physDim === '';
    const unitScale = scaleToUv ?? (assumedUv ? 1.0 : 1.0);
    const sampleRateHz = recordDurationSec > 0 ? samplesPerRecord / recordDurationSec : 0;

    channels.push({
      ...cls,
      transducer: transducers[i].trim(),
      physDim,
      assumedUv,
      unitScaleToUv: unitScale,
      physMin,
      physMax,
      digMin,
      digMax,
      gain,
      offset,
      prefilter: prefilters[i].trim(),
      samplesPerRecord,
      sampleRateHz,
      recordByteOffset: sampleByteOffset,
      recordByteLength: samplesPerRecord * bytesPerSample,
    });

    sampleByteOffset += samplesPerRecord * bytesPerSample;
    recordBytes += samplesPerRecord * bytesPerSample;
  }

  if (recordBytes <= 0) {
    throw new Error(`${format} header declares zero sample bytes per data record.`);
  }

  const payloadBytes = bytes.byteLength - headerBytes;
  const warnings = [];
  let numRecords = declaredRecords;
  if (declaredRecords === -1) {
    if (payloadBytes < recordBytes) {
      throw new Error(
        `${format} declares unknown record count (-1), but payload (${payloadBytes} bytes) is smaller than one data record (${recordBytes} bytes).`,
      );
    }
    numRecords = Math.floor(payloadBytes / recordBytes);
    const trailingBytes = payloadBytes % recordBytes;
    if (trailingBytes > 0) {
      warnings.push(
        `Interrupted ${format} recording (numRecords = -1): ignored ${trailingBytes} trailing byte(s) of an incomplete final record.`,
      );
    }
  } else if (declaredRecords < 0) {
    throw new Error(`Invalid record count (${declaredRecords}) in ${format} header.`);
  } else if (payloadBytes < declaredRecords * recordBytes) {
    throw new Error(
      `Truncated ${format} payload: expected ${declaredRecords * recordBytes} bytes (${declaredRecords} records), found ${payloadBytes} bytes.`,
    );
  }

  if (recordDurationSec === 0) {
    throw new Error(
      `${format}+ file has recordDuration = 0 s (annotation-only recording with no regularly sampled EEG to analyze).`,
    );
  }

  const eegChannels = channels.filter((c) => c.isEeg);
  if (eegChannels.length === 0) {
    const unrecognizedDims = [
      ...new Set(
        channels
          .filter((c) => c.kind === 'non-eeg' && c.physDim !== '' && parseVoltageScaleToUv(c.physDim) === null)
          .map((c) => c.physDim),
      ),
    ];
    const details = [];
    if (unrecognizedDims.length > 0) {
      details.push(
        `unrecognized physical dimension(s): ${unrecognizedDims.slice(0, 6).map((d) => `"${d}"`).join(', ')}`,
      );
    }
    if (degenerateSkipped.length > 0) {
      details.push(`${degenerateSkipped.length} channel(s) had degenerate digital range (digMin === digMax)`);
    }
    const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
    throw new Error(`No EEG channels were detected in this ${format} file${suffix}.`);
  }

  if (degenerateSkipped.length > 0) {
    const preview = degenerateSkipped.slice(0, 6).map((l) => `"${l}"`).join(', ');
    const more = degenerateSkipped.length > 6 ? ` and ${degenerateSkipped.length - 6} more` : '';
    warnings.push(
      `Skipped ${degenerateSkipped.length} channel(s) with degenerate digital range (${preview}${more}) as non-EEG.`,
    );
  }

  const refRate = eegChannels[0].sampleRateHz;
  if (!(refRate > 0)) {
    throw new Error(`EEG channel "${eegChannels[0].displayLabel}" has zero sampling rate.`);
  }
  const mixed = eegChannels.filter((c) => Math.abs(c.sampleRateHz - refRate) > 1e-6);
  if (mixed.length > 0) {
    const detail = mixed.slice(0, 4).map((c) => `${c.displayLabel} (${c.sampleRateHz} Hz)`).join(', ');
    throw new Error(
      `Mixed EEG sampling rates are not supported: "${eegChannels[0].displayLabel}" is ${refRate} Hz while ${detail} differ.`,
    );
  }

  const durationSec = numRecords * recordDurationSec;
  const blankUnitEeg = eegChannels.filter((c) => c.assumedUv);
  if (blankUnitEeg.length > 0) {
    warnings.push(
      `${blankUnitEeg.length} EEG channel(s) had blank physical dimension headers and were assumed to be in µV.`,
    );
  }
  const dupLabels = channels.filter((c) => c.isDuplicateCanonical);
  if (dupLabels.length > 0) {
    warnings.push(
      `Duplicate canonical scalp labels (${dupLabels.map((c) => c.displayLabel).join(', ')}) were excluded from topomap mapping.`,
    );
  }

  return {
    format: isPlus ? `${format}+${isDiscontinuous ? 'D' : 'C'}` : format,
    isBdf,
    isPlus,
    isDiscontinuous,
    bytesPerSample,
    startDate,
    startTime,
    headerBytes,
    recordBytes,
    numRecords,
    recordDurationSec,
    durationSec,
    sampleRateHz: refRate,
    numSignals,
    channels,
    eegChannelIndices: eegChannels.map((c) => c.index),
    annotationChannelIndices: channels.filter((c) => c.kind === 'annotation').map((c) => c.index),
    statusChannelIndices: channels.filter((c) => c.kind === 'status').map((c) => c.index),
    nonEegChannelIndices: channels.filter((c) => c.kind === 'non-eeg').map((c) => c.index),
    warnings,
  };
}

/**
 * Decode an EDF / EDF+ / BDF / BDF+ recording into physical µV Float64Arrays for EEG channels,
 * raw digital codes for QC, unsigned 24-bit Status words (when present), and parsed TAL events.
 * Supports optional [startSec, durationSec] record windowing and EDF+D contiguous segment handling.
 */
export function parseEdf(buffer, { startSec = 0, durationSec = 0 } = {}) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const header = parseEdfHeader(bytes);
  const warnings = [...header.warnings];

  // 1. Scan TAL annotations across all records (if annotation signals exist) to recover exact
  //    record onset timestamps (critical for EDF+D / BDF+D discontinuities) and event markers.
  const recordOnsetsSec = new Float64Array(header.numRecords);
  const annotations = [];
  let firstRecordOnsetSec = 0;
  let validTalOnsetCount = 0;
  let missingTalOnsetCount = 0;

  if (header.annotationChannelIndices.length > 0) {
    const primaryAnnotIdx = header.annotationChannelIndices[0];
    for (let r = 0; r < header.numRecords; r++) {
      const recStart = header.headerBytes + r * header.recordBytes;
      let recOnset = null;
      for (const chIdx of header.annotationChannelIndices) {
        const ch = header.channels[chIdx];
        const seg = bytes.subarray(recStart + ch.recordByteOffset, recStart + ch.recordByteOffset + ch.recordByteLength);
        const parsed = parseTalBytes(seg);
        if (chIdx === primaryAnnotIdx && parsed.recordOnsetSec !== null) {
          recOnset = parsed.recordOnsetSec;
        }
        for (const ev of parsed.events) annotations.push(ev);
      }
      if (recOnset !== null) {
        validTalOnsetCount++;
        recordOnsetsSec[r] = recOnset;
      } else {
        missingTalOnsetCount++;
        recordOnsetsSec[r] = r > 0 ? recordOnsetsSec[r - 1] + header.recordDurationSec : 0;
      }
    }
    firstRecordOnsetSec = recordOnsetsSec[0];
  } else {
    for (let r = 0; r < header.numRecords; r++) {
      recordOnsetsSec[r] = r * header.recordDurationSec;
    }
  }

  // EDF+D / BDF+D requires timekeeping TAL timestamps to establish record timing.
  if (header.isDiscontinuous) {
    if (validTalOnsetCount === 0) {
      throw new Error(
        `Discontinuous ${header.format} recording is missing required timekeeping TAL timestamps and cannot be reliably segmented.`,
      );
    }
    if (missingTalOnsetCount > 0) {
      warnings.push(
        `${header.format} recording is missing timekeeping TAL timestamps on ${missingTalOnsetCount}/${header.numRecords} record(s); inferred those onsets from the preceding record.`,
      );
    }
  }

  // Trust contiguity for EDF / BDF / EDF+C / BDF+C (avoiding false splits from rounded TAL timestamps).
  // Only split into discontinuous segments for EDF+D / BDF+D.
  const halfSampleSec = 0.5 / header.sampleRateHz;
  const segments = [];
  let gapCount = 0;
  let overlapCount = 0;
  if (header.isDiscontinuous) {
    let segStartRec = 0;
    for (let r = 1; r < header.numRecords; r++) {
      const expected = recordOnsetsSec[r - 1] + header.recordDurationSec;
      const diff = recordOnsetsSec[r] - expected;
      if (diff > halfSampleSec) {
        gapCount++;
        segments.push({
          startRec: segStartRec,
          endRec: r,
          startTimeSec: recordOnsetsSec[segStartRec],
          endTimeSec: recordOnsetsSec[r - 1] + header.recordDurationSec,
        });
        segStartRec = r;
      } else if (diff < -halfSampleSec) {
        overlapCount++;
        segments.push({
          startRec: segStartRec,
          endRec: r,
          startTimeSec: recordOnsetsSec[segStartRec],
          endTimeSec: recordOnsetsSec[r - 1] + header.recordDurationSec,
        });
        segStartRec = r;
      }
    }
    segments.push({
      startRec: segStartRec,
      endRec: header.numRecords,
      startTimeSec: recordOnsetsSec[segStartRec],
      endTimeSec: recordOnsetsSec[header.numRecords - 1] + header.recordDurationSec,
    });
  } else {
    for (let r = 0; r < header.numRecords; r++) {
      recordOnsetsSec[r] = firstRecordOnsetSec + r * header.recordDurationSec;
    }
    segments.push({
      startRec: 0,
      endRec: header.numRecords,
      startTimeSec: firstRecordOnsetSec,
      endTimeSec: firstRecordOnsetSec + header.numRecords * header.recordDurationSec,
    });
  }

  // Choose contiguous record span to decode:
  // - If discontinuous and user requested a specific [startSec, durationSec] window, pick the
  //   segment containing reqStartAbs (rejecting windows that start in a gap or cross a gap).
  // - If discontinuous with default full-file request (startSec === 0 && durationSec === 0),
  //   analyze the longest contiguous segment and warn.
  const hasExplicitStart = Number.isFinite(startSec) && startSec > 0;
  const hasExplicitDuration = Number.isFinite(durationSec) && durationSec > 0;
  const hasExplicitWindow = hasExplicitStart || hasExplicitDuration;

  let activeSeg = segments[0];
  if (segments.length > 1) {
    if (hasExplicitWindow) {
      const reqStartAbs = firstRecordOnsetSec + (hasExplicitStart ? startSec : 0);
      const matching = segments.find(
        (seg) =>
          reqStartAbs >= seg.startTimeSec - halfSampleSec &&
          reqStartAbs < seg.endTimeSec - 1 / header.sampleRateHz,
      );
      if (!matching) {
        const ranges = segments
          .map((s) => `[${(s.startTimeSec - firstRecordOnsetSec).toFixed(2)}, ${(s.endTimeSec - firstRecordOnsetSec).toFixed(2)}] s`)
          .join(', ');
        throw new Error(
          `Requested window start (${(reqStartAbs - firstRecordOnsetSec).toFixed(2)} s) falls inside a recording discontinuity. Available contiguous segments: ${ranges}.`,
        );
      }
      activeSeg = matching;
      warnings.push(
        `Discontinuous recording (${gapCount} gap(s), ${overlapCount} overlap(s)); analyzing contiguous segment [${(
          activeSeg.startTimeSec - firstRecordOnsetSec
        ).toFixed(2)}, ${(activeSeg.endTimeSec - firstRecordOnsetSec).toFixed(2)}] s.`,
      );
    } else {
      for (const seg of segments) {
        if (seg.endRec - seg.startRec > activeSeg.endRec - activeSeg.startRec) activeSeg = seg;
      }
      warnings.push(
        `Discontinuous recording detected (${gapCount} gap(s), ${overlapCount} overlap(s)); analyzing the longest contiguous segment (${(
          (activeSeg.endRec - activeSeg.startRec) *
          header.recordDurationSec
        ).toFixed(2)} s starting at t = ${activeSeg.startTimeSec.toFixed(3)} s).`,
      );
    }
  }

  // Apply user-requested [startSec, durationSec] window relative to recording start (firstRecordOnsetSec)
  const segStartAbs = activeSeg.startTimeSec;
  const segEndAbs = activeSeg.endTimeSec;

  const reqStart = hasExplicitStart ? firstRecordOnsetSec + startSec : hasExplicitDuration ? firstRecordOnsetSec : segStartAbs;
  const reqEnd = hasExplicitDuration ? reqStart + durationSec : segEndAbs;

  if (segments.length > 1 && (reqStart < segStartAbs - halfSampleSec || reqEnd > segEndAbs + halfSampleSec)) {
    throw new Error(
      `Requested analysis window [${(reqStart - firstRecordOnsetSec).toFixed(2)}, ${(reqEnd - firstRecordOnsetSec).toFixed(
        2,
      )}] s spans a recording discontinuity. Choose a window inside [${(segStartAbs - firstRecordOnsetSec).toFixed(2)}, ${(
        segEndAbs - firstRecordOnsetSec
      ).toFixed(2)}] s.`,
    );
  }

  if (segments.length === 1 && hasExplicitDuration && reqEnd > segEndAbs + halfSampleSec) {
    warnings.push(
      `Requested window end (${(reqEnd - firstRecordOnsetSec).toFixed(2)} s) exceeded recording duration and was clamped to ${(
        segEndAbs - firstRecordOnsetSec
      ).toFixed(2)} s.`,
    );
  }

  const clampedStart = Math.max(segStartAbs, reqStart);
  const clampedEnd = Math.min(segEndAbs, reqEnd);
  if (!(clampedEnd > clampedStart + 1 / header.sampleRateHz)) {
    throw new Error('Requested time window is empty or outside the recording duration.');
  }

  const startRec = Math.max(
    activeSeg.startRec,
    activeSeg.startRec + Math.floor((clampedStart - segStartAbs) / header.recordDurationSec),
  );
  const endRec = Math.min(
    activeSeg.endRec,
    activeSeg.startRec + Math.ceil((clampedEnd - segStartAbs) / header.recordDurationSec),
  );
  const recCount = endRec - startRec;

  const eegCount = header.eegChannelIndices.length;
  const samplesPerEegRec = header.channels[header.eegChannelIndices[0]].samplesPerRecord;
  const totalRecSamples = recCount * samplesPerEegRec;

  // Sub-record sample trim for exact [clampedStart, clampedEnd]
  const recOriginSec = recordOnsetsSec[startRec];
  const trimStart = Math.max(0, Math.round((clampedStart - recOriginSec) * header.sampleRateHz));
  const trimEnd = Math.min(totalRecSamples, Math.round((clampedEnd - recOriginSec) * header.sampleRateHz));
  const nSamples = trimEnd - trimStart;
  const actualStartSec = recOriginSec + trimStart / header.sampleRateHz;
  const actualEndSec = actualStartSec + nSamples / header.sampleRateHz;

  if (nSamples < 16) {
    throw new Error(`Selected EEG window has too few samples (${nSamples}) for spectral analysis.`);
  }
  if (eegCount * nSamples > MAX_DECODED_SAMPLES) {
    throw new Error(
      `Decoded EEG slice (${eegCount} channels × ${nSamples} samples) exceeds the ${(
        MAX_DECODED_SAMPLES / 1e6
      ).toFixed(0)}M sample browser budget. Reduce the analysis duration window.`,
    );
  }

  // Decode EEG channels (Float64 physical µV + Int32 raw digital codes for exact flatline/clipping QC)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eegSignals = new Array(eegCount);
  const eegRawDigital = new Array(eegCount);
  const eegMeta = new Array(eegCount);

  for (let c = 0; c < eegCount; c++) {
    const ch = header.channels[header.eegChannelIndices[c]];
    const phys = new Float64Array(nSamples);
    const rawDig = new Int32Array(nSamples);
    const scale = ch.gain * ch.unitScaleToUv;
    const offUv = ch.offset * ch.unitScaleToUv;
    const ns = ch.samplesPerRecord;

    for (let r = 0; r < recCount; r++) {
      const recGlobalStartSample = r * ns;
      const sLo = Math.max(0, trimStart - recGlobalStartSample);
      const sHi = Math.min(ns, trimEnd - recGlobalStartSample);
      if (sLo >= sHi) continue;

      const base = header.headerBytes + (startRec + r) * header.recordBytes + ch.recordByteOffset;
      if (header.isBdf) {
        for (let s = sLo; s < sHi; s++) {
          const p = base + s * 3;
          let v = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
          if (v >= 0x800000) v -= 0x1000000;
          const outIdx = recGlobalStartSample + s - trimStart;
          rawDig[outIdx] = v;
          phys[outIdx] = v * scale + offUv;
        }
      } else {
        for (let s = sLo; s < sHi; s++) {
          const v = dv.getInt16(base + s * 2, true);
          const outIdx = recGlobalStartSample + s - trimStart;
          rawDig[outIdx] = v;
          phys[outIdx] = v * scale + offUv;
        }
      }
    }

    eegSignals[c] = phys;
    eegRawDigital[c] = rawDig;
    eegMeta[c] = ch;
  }

  // Trim constant trailing record padding shared by all EEG channels at the end of a segment.
  // EDF/BDF writers commonly zero-pad the final data record when the recording stops mid-record.
  let effectiveSamples = nSamples;
  let effectiveEndSec = actualEndSec;
  if (endRec === activeSeg.endRec && trimEnd === totalRecSamples && eegCount > 0 && nSamples > 16) {
    let commonTailLen = nSamples;
    for (let c = 0; c < eegCount; c++) {
      const rawDig = eegRawDigital[c];
      const lastVal = rawDig[nSamples - 1];
      let run = 1;
      while (run < commonTailLen && rawDig[nSamples - 1 - run] === lastVal) {
        run++;
      }
      commonTailLen = run;
      if (commonTailLen === 0) break;
    }
    const minPaddingSamples = Math.max(2, Math.round(0.25 * header.sampleRateHz));
    const maxPaddingSamples = Math.min(
      Math.floor(0.5 * nSamples),
      Math.max(samplesPerEegRec * 2, Math.round(2 * header.sampleRateHz)),
    );
    if (
      commonTailLen >= minPaddingSamples &&
      commonTailLen <= maxPaddingSamples &&
      nSamples - commonTailLen >= 16
    ) {
      effectiveSamples = nSamples - commonTailLen;
      effectiveEndSec = actualStartSec + effectiveSamples / header.sampleRateHz;
      for (let c = 0; c < eegCount; c++) {
        eegSignals[c] = eegSignals[c].subarray(0, effectiveSamples);
        eegRawDigital[c] = eegRawDigital[c].subarray(0, effectiveSamples);
      }
      warnings.push(
        `Trimmed ${(commonTailLen / header.sampleRateHz).toFixed(2)} s of constant trailing record padding (${effectiveEndSec.toFixed(2)}–${actualEndSec.toFixed(2)} s) shared by all EEG channels.`,
      );
    }
  }

  // Decode BioSemi Status channel trigger transitions (unsigned 24-bit words, low 16 bits = trigger code).
  // Seed prevCode from the sample immediately preceding the crop so transitions at the exact crop
  // boundary are preserved, and detect the steady-state idle code (mode, e.g. 0 or 0xFF00) so
  // return-to-idle edges are never reported as spurious triggers.
  const statusTriggers = [];
  if (header.statusChannelIndices.length > 0) {
    const stCh = header.channels[header.statusChannelIndices[0]];
    const ns = stCh.samplesPerRecord;
    const readStatusCode = (recIdx, sampleIdx) => {
      const base = header.headerBytes + recIdx * header.recordBytes + stCh.recordByteOffset;
      if (header.isBdf) {
        const p = base + sampleIdx * 3;
        return (bytes[p] | (bytes[p + 1] << 8)) & 0xffff;
      }
      return dv.getUint16(base + sampleIdx * 2, true);
    };

    const stStartOffset = Math.max(0, Math.round((actualStartSec - recOriginSec) * stCh.sampleRateHz));
    const stTotalSamples = recCount * ns;
    const stEndOffset = Math.min(stTotalSamples, Math.round((actualEndSec - recOriginSec) * stCh.sampleRateHz));

    // Seed preceding sample code across record boundaries within the same contiguous segment
    let prevCode = null;
    if (stStartOffset > 0) {
      const prevOff = stStartOffset - 1;
      const pr = startRec + Math.floor(prevOff / ns);
      const ps = prevOff % ns;
      prevCode = readStatusCode(pr, ps);
    } else if (startRec > activeSeg.startRec && ns > 0) {
      prevCode = readStatusCode(startRec - 1, ns - 1);
    }

    // Collect decoded status codes to identify the steady-state idle code (mode)
    const countMap = new Map();
    if (prevCode !== null) countMap.set(prevCode, 1);
    const decodedCount = Math.max(0, stEndOffset - stStartOffset);
    const codes = new Uint16Array(decodedCount);
    for (let i = 0; i < decodedCount; i++) {
      const off = stStartOffset + i;
      const r = startRec + Math.floor(off / ns);
      const s = off % ns;
      const code = readStatusCode(r, s);
      codes[i] = code;
      countMap.set(code, (countMap.get(code) ?? 0) + 1);
    }

    let idleCode = 0;
    let idleCount = -1;
    for (const [code, cnt] of countMap.entries()) {
      if (cnt > idleCount || (cnt === idleCount && code === 0)) {
        idleCount = cnt;
        idleCode = code;
      }
    }

    for (let i = 0; i < decodedCount; i++) {
      const code = codes[i];
      if (prevCode !== null && code !== prevCode && code !== idleCode) {
        const off = stStartOffset + i;
        const r = startRec + Math.floor(off / ns);
        const s = off % ns;
        const onsetSec = recordOnsetsSec[r] + s / stCh.sampleRateHz;
        statusTriggers.push({ onsetSec, durationSec: 0, label: `Trigger ${code}` });
      }
      prevCode = code;
    }
  }

  // Filter annotations to those overlapping the analyzed window, preserving original timestamps
  const windowAnnotations = [...annotations, ...statusTriggers]
    .filter((ev) => ev.onsetSec + ev.durationSec >= actualStartSec - 1e-6 && ev.onsetSec <= effectiveEndSec + 1e-6)
    .sort((a, b) => a.onsetSec - b.onsetSec);

  return {
    header,
    sampleRateHz: header.sampleRateHz,
    nSamples: effectiveSamples,
    windowStartSec: actualStartSec,
    windowEndSec: effectiveEndSec,
    windowDurationSec: effectiveSamples / header.sampleRateHz,
    firstRecordOnsetSec,
    discontinuities: { gapCount, overlapCount, segmentCount: segments.length },
    eegChannels: eegMeta,
    eegSignals,
    eegRawDigital,
    annotations: windowAnnotations,
    warnings,
  };
}
