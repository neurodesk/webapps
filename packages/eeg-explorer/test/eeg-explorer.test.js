import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  analyzeEegRecording,
  buildTopomapGrid,
  classifyChannels,
  computeBandMetrics,
  computeRawDigitalQc,
  computeSpectrogram,
  defaultSosPadlen,
  designButterworthSos,
  designEegFilterCascade,
  diskToSphere,
  evalSphericalSpline,
  fitSphericalSpline,
  getElectrodeCoords,
  listStandardElectrodes,
  parseEdf,
  parseEdfHeader,
  parseTalBytes,
  sosFiltFilt,
  sphereToDisk,
  welchPsd,
} from '../src/index.js';

const scipyRef = JSON.parse(
  readFileSync(new URL('./fixtures/scipy-reference.json', import.meta.url), 'utf8'),
);

function padAscii(str, len) {
  const out = new Uint8Array(len);
  out.fill(0x20);
  for (let i = 0; i < Math.min(str.length, len); i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

/**
 * Minimal synthetic EDF / EDF+ / BDF / BDF+ writer for deterministic offline unit tests.
 */
function buildSyntheticRecording({
  isBdf = false,
  reserved = '',
  numRecords = 4,
  declaredRecords = null,
  recordDurationSec = 1,
  patientId = 'PRIVATE_PATIENT_1980-01-01',
  recordingId = 'PRIVATE_HOSPITAL_ID_999',
  channels,
}) {
  const ns = channels.length;
  const bps = isBdf ? 3 : 2;
  const headerBytes = 256 + ns * 256;
  const recBytes = channels.reduce((acc, ch) => acc + ch.samplesPerRecord * bps, 0);
  const totalBytes = headerBytes + numRecords * recBytes;
  const buf = new Uint8Array(totalBytes);
  const dv = new DataView(buf.buffer);

  if (isBdf) {
    buf[0] = 0xff;
    buf.set(padAscii('BIOSEMI', 7), 1);
  } else {
    buf.set(padAscii('0', 8), 0);
  }
  buf.set(padAscii(patientId, 80), 8);
  buf.set(padAscii(recordingId, 80), 88);
  buf.set(padAscii('01.01.24', 8), 168);
  buf.set(padAscii('12.00.00', 8), 176);
  buf.set(padAscii(String(headerBytes), 8), 184);
  buf.set(padAscii(reserved, 44), 192);
  buf.set(padAscii(String(declaredRecords ?? numRecords), 8), 236);
  buf.set(padAscii(String(recordDurationSec), 8), 244);
  buf.set(padAscii(String(ns), 4), 252);

  const writeField = (off, width, getter) => {
    for (let i = 0; i < ns; i++) {
      buf.set(padAscii(String(getter(channels[i])), width), off + i * width);
    }
    return off + ns * width;
  };

  let off = 256;
  off = writeField(off, 16, (c) => c.label);
  off = writeField(off, 80, (c) => c.transducer ?? '');
  off = writeField(off, 8, (c) => c.physDim ?? 'uV');
  off = writeField(off, 8, (c) => c.physMin ?? -3276.8);
  off = writeField(off, 8, (c) => c.physMax ?? 3276.7);
  off = writeField(off, 8, (c) => c.digMin ?? (isBdf ? -8388608 : -32768));
  off = writeField(off, 8, (c) => c.digMax ?? (isBdf ? 8388607 : 32767));
  off = writeField(off, 80, (c) => c.prefilter ?? '');
  off = writeField(off, 8, (c) => c.samplesPerRecord);
  writeField(off, 32, () => '');

  let pos = headerBytes;
  for (let r = 0; r < numRecords; r++) {
    for (const ch of channels) {
      const byteLen = ch.samplesPerRecord * bps;
      if (ch.rawRecordBytes) {
        const seg = ch.rawRecordBytes(r, byteLen);
        buf.set(seg.subarray(0, byteLen), pos);
      } else {
        for (let s = 0; s < ch.samplesPerRecord; s++) {
          const val = ch.digitalSample ? ch.digitalSample(r, s) : 0;
          if (isBdf) {
            const u = val < 0 ? val + 0x1000000 : val;
            buf[pos + s * 3] = u & 0xff;
            buf[pos + s * 3 + 1] = (u >> 8) & 0xff;
            buf[pos + s * 3 + 2] = (u >> 16) & 0xff;
          } else {
            dv.setInt16(pos + s * 2, val, true);
          }
        }
      }
      pos += byteLen;
    }
  }
  return buf;
}

test('Exact offline parity with SciPy reference fixture (Butterworth BP+notch sosfiltfilt, odd-order LP padlen, non-pow2 Welch, STFT, Perrin spline)', () => {
  const { fs, n, padlen } = scipyRef;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / fs;
    x[i] =
      20000.0 +
      12.0 * Math.sin(2 * Math.PI * 10.0 * t + 0.3) +
      6.0 * Math.sin(2 * Math.PI * 22.0 * t - 0.7) +
      3.0 * Math.sin(2 * Math.PI * 2.5 * t + 1.1) +
      40.0 * Math.sin(2 * Math.PI * 50.0 * t) +
      15.0 * Math.sin(2 * Math.PI * 100.0 * t);
  }

  // 1. Combined 4th-order Butterworth 0.5-70 Hz + 50 Hz notch (Q=30, no harmonics) matches SciPy sosfiltfilt
  const { sos } = designEegFilterCascade({
    order: 4,
    highpassHz: 0.5,
    lowpassHz: 70.0,
    notchHz: 50.0,
    notchQ: 30.0,
    notchHarmonics: false,
    fs,
  });
  const y = sosFiltFilt(sos, x, { padlen });

  let l2 = 0;
  for (let i = 0; i < n; i++) l2 += y[i] * y[i];
  l2 = Math.sqrt(l2);
  assert.ok(Math.abs(l2 - scipyRef.yFiltL2) / scipyRef.yFiltL2 < 1e-10, `L2 diff: ${l2} vs ${scipyRef.yFiltL2}`);

  scipyRef.yFiltSampleIndices.forEach((idx, k) => {
    const refVal = scipyRef.yFiltSamples[k];
    assert.ok(Math.abs(y[idx] - refVal) < 1e-8, `idx ${idx}: ${y[idx]} vs ${refVal}`);
  });

  // 2. Odd-order (3rd-order) lowpass on 13-sample signal (SciPy padlen = 12, NOT 15!)
  const sosLp3 = designButterworthSos({ order: 3, highpassHz: 0, lowpassHz: 25, fs });
  assert.equal(defaultSosPadlen(sosLp3), 12);
  const yShort = sosFiltFilt(sosLp3, Float64Array.from(scipyRef.shortOrder3Lp.x));
  for (let i = 0; i < yShort.length; i++) {
    assert.ok(
      Math.abs(yShort[i] - scipyRef.shortOrder3Lp.y[i]) < 1e-9,
      `short LP3[${i}]: ${yShort[i]} vs ${scipyRef.shortOrder3Lp.y[i]}`,
    );
  }

  // 3. Welch PSD with non-power-of-2 nperseg = 1000 (tests Bluestein FFT in @neurodesk/webapp-components/fft)
  const w = welchPsd(y, fs, { nperseg: 1000, noverlap: 500 });
  scipyRef.welch.bins.forEach((bin, k) => {
    assert.equal(w.freqsHz[bin], scipyRef.welch.freqs[k]);
    const refP = scipyRef.welch.psd[k];
    const absErr = Math.abs(w.psd[bin] - refP);
    const tol = Math.max(1e-11, 1e-10 * Math.abs(refP));
    assert.ok(absErr <= tol, `Welch bin ${bin}: ${w.psd[bin]} vs ${refP} (err=${absErr})`);
  });

  // 4. STFT spectrogram matches SciPy spectrogram at 10 Hz bin
  const stft = computeSpectrogram(y, fs, { windowSec: 1.0, maxFreqHz: 50, maxFrames: 50 });
  // stft uses 75% overlap (step=125) vs SciPy fixture step=250 -> even frames match exactly
  for (let k = 0; k < scipyRef.spectrogram.times.length; k++) {
    const jsIdx = k * 2;
    assert.ok(Math.abs(stft.timesSec[jsIdx] - scipyRef.spectrogram.times[k]) < 1e-9);
    const jsPower = stft.powerUv2Hz[10 * stft.nTimes + jsIdx];
    const refPower = scipyRef.spectrogram.bin10Hz[k];
    assert.ok(Math.abs(jsPower - refPower) / Math.max(1e-9, refPower) < 1e-6);
  }

  // 5. Perrin spherical spline: lambda=0 exact interpolation, lambda=1e-8 regularized parity, constant reproduction, sum(c)=0
  const electrodes = scipyRef.perrin.siteNames.map((nm) => getElectrodeCoords(nm));
  const vals = scipyRef.perrin.values;

  const exactSpline = fitSphericalSpline(electrodes, vals, { lambda: 0 });
  const sumExactC = exactSpline.coeffs.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumExactC) < 1e-12);
  electrodes.forEach((e, i) => {
    const pred = evalSphericalSpline(exactSpline, e.x, e.y, e.z);
    assert.ok(Math.abs(pred - vals[i]) < 1e-10, `exact electrode ${e.name}: ${pred} vs ${vals[i]}`);
  });

  const regSpline = fitSphericalSpline(electrodes, vals, { lambda: 1e-8 });
  assert.ok(Math.abs(regSpline.c0 - scipyRef.perrin.reg1e8.c0) < 1e-9);
  scipyRef.perrin.reg1e8.queries.forEach((q, k) => {
    const pred = evalSphericalSpline(regSpline, q[0], q[1], q[2]);
    assert.ok(Math.abs(pred - scipyRef.perrin.reg1e8.queryVals[k]) < 1e-9);
  });

  const constSpline = fitSphericalSpline(electrodes, vals.map(() => 42.5), { lambda: 1e-8 });
  assert.ok(Math.abs(evalSphericalSpline(constSpline, 0, 0, 1) - 42.5) < 1e-10);
});

test('EDF/BDF parser handles Latin-1 µV, negative slope, numRecords=-1, 24-bit BDF + Status triggers, privacy stripping, and error guards', () => {
  const fs = 256;
  // 1. 16-bit EDF with Latin-1 0xB5 ('µV'), negative physical slope, blank unit warning, and numRecords = -1
  const edfNeg = buildSyntheticRecording({
    isBdf: false,
    numRecords: 4,
    declaredRecords: -1,
    recordDurationSec: 1,
    channels: [
      {
        label: 'Fp1',
        physDim: '\xb5V', // Latin-1 µV!
        physMin: 1000,
        physMax: -1000, // negative physical slope!
        digMin: -10000,
        digMax: 10000,
        samplesPerRecord: fs,
        digitalSample: (r, s) => Math.round(500 * Math.sin((2 * Math.PI * 10 * (r * fs + s)) / fs)),
      },
      {
        label: 'O1',
        physDim: '', // blank unit on recognized scalp label -> assumed µV with warning
        physMin: -1000,
        physMax: 1000,
        digMin: -10000,
        digMax: 10000,
        samplesPerRecord: fs,
        digitalSample: (r, s) => Math.round(1000 * Math.sin((2 * Math.PI * 10 * (r * fs + s)) / fs)),
      },
    ],
  });

  const parsedEdf = parseEdf(edfNeg);
  assert.equal(parsedEdf.header.numRecords, 4);
  assert.equal(parsedEdf.eegChannels.length, 2);
  assert.equal(parsedEdf.eegChannels[0].physDim, '\xb5V');
  assert.ok(parsedEdf.warnings.some((w) => /blank physical dimension/i.test(w)));
  // Privacy: patientId and recordingId must never appear in serialized header/output
  const jsonText = JSON.stringify(parsedEdf.header);
  assert.ok(!jsonText.includes('PRIVATE_PATIENT'));
  assert.ok(!jsonText.includes('PRIVATE_HOSPITAL'));
  // Verify negative slope inverted sign properly at sample s=6 (positive sin -> negative µV)
  assert.ok(parsedEdf.eegSignals[0][6] < 0);

  // Interrupted file with numRecords=-1 uses floor(payload / recordBytes) and warns; < 1 record throws
  const interrupted = parseEdfHeader(edfNeg.subarray(0, edfNeg.length - 5));
  assert.equal(interrupted.numRecords, 3);
  assert.ok(interrupted.warnings.some((w) => /Interrupted EDF recording/i.test(w)));
  assert.throws(() => parseEdfHeader(edfNeg.subarray(0, interrupted.headerBytes + 10)), /smaller than one data record/i);

  // 2. 24-bit BDF with negative 24-bit codes and BioSemi Status trigger transitions
  const bdfBuf = buildSyntheticRecording({
    isBdf: true,
    reserved: '24BIT',
    numRecords: 4,
    recordDurationSec: 1,
    channels: [
      {
        label: 'Oz',
        physDim: 'uV',
        physMin: -262144,
        physMax: 262143.96875,
        digMin: -8388608,
        digMax: 8388607,
        samplesPerRecord: fs,
        digitalSample: (r, s) => -100000 + Math.round(640 * Math.sin((2 * Math.PI * 10 * (r * fs + s)) / fs)),
      },
      {
        label: 'Status',
        physDim: 'Boolean',
        physMin: -8388608,
        physMax: 8388607,
        digMin: -8388608,
        digMax: 8388607,
        samplesPerRecord: fs,
        digitalSample: (r, s) => (r === 1 && s >= 10 && s < 20 ? 0x980005 : 0x980000),
      },
    ],
  });
  const parsedBdf = parseEdf(bdfBuf);
  assert.equal(parsedBdf.header.isBdf, true);
  assert.equal(parsedBdf.eegChannels.length, 1);
  assert.equal(parsedBdf.header.statusChannelIndices.length, 1);
  assert.equal(parsedBdf.annotations.length, 1);
  assert.equal(parsedBdf.annotations[0].label, 'Trigger 5');
  assert.ok(Math.abs(parsedBdf.annotations[0].onsetSec - (1 + 10 / fs)) < 1e-6);

  // Mixed EEG sampling rates rejected with channel name
  const mixedBuf = buildSyntheticRecording({
    numRecords: 2,
    channels: [
      { label: 'Fp1', samplesPerRecord: 256 },
      { label: 'Oz', samplesPerRecord: 128 },
    ],
  });
  assert.throws(() => parseEdfHeader(mixedBuf), /Mixed EEG sampling rates.*Oz/i);

  // Zero-duration EDF+ annotation-only file produces distinct outcome
  const zeroDurBuf = buildSyntheticRecording({
    reserved: 'EDF+C',
    numRecords: 1,
    recordDurationSec: 0,
    channels: [{ label: 'EDF Annotations', samplesPerRecord: 32, rawRecordBytes: (_, n) => new Uint8Array(n) }],
  });
  assert.throws(() => parseEdfHeader(zeroDurBuf), /no regularly sampled EEG/i);
});

test('EDF+ TAL parser handles UTF-8, durations, multiple labels, fractional onset, EDF+D gaps/overlaps, and gap-spanning window errors', () => {
  const enc = new TextEncoder();
  // Packed TAL with fractional onset +0.25, UTF-8 label, duration, and second event
  const tal = enc.encode('+0.25\x14\x14\x00+0.5\x151.25\x14Eyes Closed — α\x14Mark 2\x14\x00');
  const parsedTal = parseTalBytes(tal);
  assert.equal(parsedTal.recordOnsetSec, 0.25);
  assert.equal(parsedTal.events.length, 2);
  assert.equal(parsedTal.events[0].onsetSec, 0.5);
  assert.equal(parsedTal.events[0].durationSec, 1.25);
  assert.equal(parsedTal.events[0].label, 'Eyes Closed — α');
  assert.equal(parsedTal.events[1].label, 'Mark 2');

  // EDF+D discontinuous recording: records at t = 0, 1, [GAP], 10, 11, 12, 13 (longest contiguous is 4 s at t=10..14)
  const onsets = [0.25, 1.25, 10.25, 11.25, 12.25, 13.25];
  const fs = 128;
  const edfD = buildSyntheticRecording({
    reserved: 'EDF+D',
    numRecords: onsets.length,
    recordDurationSec: 1,
    channels: [
      {
        label: 'Oz',
        samplesPerRecord: fs,
        digitalSample: (r, s) => Math.round(400 * Math.sin((2 * Math.PI * 10 * (r * fs + s)) / fs)),
      },
      {
        label: 'EDF Annotations',
        samplesPerRecord: 30,
        rawRecordBytes: (r, len) => {
          const out = new Uint8Array(len);
          const msg = enc.encode(`+${onsets[r]}\x14\x14\x00+${onsets[r] + 0.1}\x14Rec_${r}\x14\x00`);
          out.set(msg.subarray(0, len));
          return out;
        },
      },
    ],
  });

  const dec = parseEdf(edfD);
  assert.equal(dec.discontinuities.gapCount, 1);
  assert.equal(dec.discontinuities.segmentCount, 2);
  assert.ok(Math.abs(dec.windowStartSec - 10.25) < 1e-6);
  assert.ok(Math.abs(dec.windowDurationSec - 4.0) < 1e-6);
  assert.ok(dec.warnings.some((w) => /Discontinuous recording/i.test(w)));

  // Window spanning across the gap must throw clearly
  assert.throws(() => parseEdf(edfD, { startSec: 0, durationSec: 12 }), /spans a recording discontinuity/i);
});

test('Montage classification, QC sustained-flatline rule, fractional band integration, and IAF prominence guard', () => {
  // 1. BioSemi A1..A32 does not confuse A1/A2 with earlobes; bipolar Fp1-F7 & duplicate T3/T7 & non-EEG handled
  const labels = ['Fp1', 'Fp1-F7', 'T3', 'T7', 'Plet', 'SaO2', 'Ana1', 'EXG1', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6'];
  const dims = labels.map(() => 'uV');
  const cls = classifyChannels(labels, dims);
  assert.equal(cls[0].canonicalName, 'Fp1');
  assert.equal(cls[1].isBipolar, true);
  assert.equal(cls[1].canonicalName, null);
  assert.equal(cls[2].canonicalName, 'T7');
  assert.equal(cls[3].isDuplicateCanonical, true);
  assert.equal(cls[3].canonicalName, null);
  assert.equal(cls[4].isEeg, false);
  assert.equal(cls[5].isEeg, false);
  assert.equal(cls[6].isEeg, false);
  assert.equal(cls[7].isEeg, false);
  assert.equal(cls[8].canonicalName, null); // A1 in BioSemi A1..A6 cap is NOT earlobe A1!

  // 2. All standard 10-10 / BioSemi electrodes sit strictly inside r < 1.0 and invert accurately
  for (const name of listStandardElectrodes()) {
    const c = getElectrodeCoords(name);
    const r = Math.hypot(c.u, c.v);
    assert.ok(r < 1.0, `${name} outside disk: r=${r}`);
    const back = diskToSphere(c.u, c.v);
    assert.ok(Math.hypot(back[0] - c.x, back[1] - c.y, back[2] - c.z) < 1e-12);
    const [u2, v2] = sphereToDisk(c.x, c.y, c.z);
    assert.ok(Math.hypot(u2 - c.u, v2 - c.v) < 1e-12);
  }

  // 3. Quantized slow wave with >25% identical consecutive codes is NOT flagged flat; 1.2s flat run IS flagged
  const fs = 1024;
  const n = 4 * fs;
  const quantized = new Int32Array(n);
  for (let i = 0; i < n; i++) quantized[i] = Math.round(100 * Math.sin((2 * Math.PI * 1.5 * i) / fs));
  const qQc = computeRawDigitalQc(quantized, { digMin: -32768, digMax: 32767 }, fs);
  assert.ok(qQc.longestFlatRunSec < 0.2, `quantized run=${qQc.longestFlatRunSec}`);

  const flat = new Int32Array(n);
  flat.fill(42, fs, fs + Math.round(1.2 * fs));
  const fQc = computeRawDigitalQc(flat, { digMin: -32768, digMax: 32767 }, fs);
  assert.ok(fQc.longestFlatRunSec >= 1.19);

  // 4. Fractional band integration sums to exactly 100% even at non-integer bin spacing (0.7s window)
  const sig = new Float64Array(2000);
  for (let i = 0; i < sig.length; i++) sig[i] = 10 * Math.sin((2 * Math.PI * 10.3 * i) / 250) + 5 * Math.sin((2 * Math.PI * 6 * i) / 250);
  const w = welchPsd(sig, 250, { nperseg: 175, noverlap: 87 });
  const m = computeBandMetrics(w.freqsHz, w.psd);
  const relSum =
    m.bands.delta.relPct + m.bands.theta.relPct + m.bands.alpha.relPct + m.bands.beta.relPct + m.bands.gamma.relPct;
  assert.ok(Math.abs(relSum - 100) < 1e-9, `band rel sum=${relSum}`);
  assert.ok(m.iafPeakHz !== null && Math.abs(m.iafPeakHz - 10.3) < 0.5);

  // 5. Pure 1/f decaying spectrum has NO interior alpha peak -> iafPeakHz must be null (CoG still computed)
  const freqs = Float64Array.from({ length: 101 }, (_, k) => k * 0.5);
  const oneOverF = Float64Array.from(freqs, (f) => (f > 0 ? 100 / Math.pow(f, 1.5) : 0));
  const m1f = computeBandMetrics(freqs, oneOverF);
  assert.equal(m1f.iafPeakHz, null);
  assert.ok(m1f.iafCogHz > 9.5 && m1f.iafCogHz < 11.0);
});

test('End-to-end analyzeEegRecording runs CAR excluding bad channels, generates topomap & SVGs, and rejects unavailable mastoid/Cz references', () => {
  const fs = 256;
  const dur = 6;
  const siteList = ['Fp1', 'Fp2', 'F3', 'F4', 'C3', 'C4', 'O1', 'O2'];
  const edf = buildSyntheticRecording({
    numRecords: dur,
    recordDurationSec: 1,
    channels: siteList.map((label, chIdx) => ({
      label,
      physDim: 'uV',
      physMin: -2000,
      physMax: 2000,
      digMin: -20000,
      digMax: 20000,
      samplesPerRecord: fs,
      digitalSample: (r, s) => {
        const t = (r * fs + s) / fs;
        if (chIdx === 0) return 0; // Fp1 completely flat -> flagged bad & excluded from CAR!
        const alphaAmp = label.startsWith('O') ? 18 : 6;
        return Math.round(10 * (alphaAmp * Math.sin(2 * Math.PI * 10.2 * t + chIdx * 0.2) + 4 * Math.sin(2 * Math.PI * 20 * t)));
      },
    })),
  });

  const res = analyzeEegRecording(edf, { reference: 'car', highpassHz: 0.5, lowpassHz: 70, notchHz: 50 });
  assert.equal(res.recording.eegChannelCount, 8);
  assert.equal(res.recording.badChannelCount, 1);
  assert.equal(res.channels[0].qc.status, 'bad');
  assert.ok(res.channels[0].qc.flags.includes('flat'));
  assert.ok(!res.preprocessing.referenceChannelsUsed.includes('Fp1'));
  assert.ok(res.topomaps?.alpha !== null);
  assert.ok(res.topomapSvg?.includes('<svg'));
  assert.ok(res.psdSvg?.includes('<svg'));
  assert.ok(res.summary.iafPeakMedianHz !== null && Math.abs(res.summary.iafPeakMedianHz - 10.2) < 0.25);

  // Unavailable linked_mastoids and cz throw explicit errors instead of silently substituting
  assert.throws(() => analyzeEegRecording(edf, { reference: 'linked_mastoids' }), /mastoid/i);
  assert.throws(() => analyzeEegRecording(edf, { reference: 'cz' }), /Cz/i);

  // < 4 recognized electrodes gracefully skips topomap with warning
  const smallEdf = buildSyntheticRecording({
    numRecords: 4,
    recordDurationSec: 1,
    channels: ['CH1', 'CH2'].map((label, idx) => ({
      label,
      physDim: 'uV',
      samplesPerRecord: fs,
      digitalSample: (r, s) => Math.round(200 * Math.sin((2 * Math.PI * (10 + idx) * (r * fs + s)) / fs)),
    })),
  });
  const smallRes = analyzeEegRecording(smallEdf, { reference: 'none', highpassHz: 0.5, lowpassHz: 70, notchHz: 0 });
  assert.equal(smallRes.topomaps, null);
  assert.equal(smallRes.topomapSvg, null);
  assert.ok(smallRes.warnings.some((w) => /topomap unavailable/i.test(w)));
});

test('Regression tests for adversarial review findings: ill-conditioned filter, montage/bipolar/non-EEG, Cz reference, bad-channel topomap guard, coarse CoG/SEF95, and EDF+ timing', () => {
  // 1. Ill-conditioned ultra-low high-pass (1e-8 Hz at 128 Hz with 20 mV DC offset) rejects cleanly instead of producing NaN
  const fs = 128;
  const badHpEdf = buildSyntheticRecording({
    numRecords: 4,
    recordDurationSec: 1,
    channels: ['Fp1', 'Fp2', 'O1', 'O2'].map((label) => ({
      label,
      physDim: 'uV',
      physMin: -25000,
      physMax: 25000,
      digMin: -25000,
      digMax: 25000,
      samplesPerRecord: fs,
      digitalSample: (r, s) => 20000 + Math.round(20 * Math.sin((2 * Math.PI * 10 * (r * fs + s)) / fs)),
    })),
  });
  assert.throws(
    () => analyzeEegRecording(badHpEdf, { highpassHz: 1e-8, lowpassHz: 40, notchHz: 0, reference: 'none' }),
    /ill-conditioned|overflowed|non-finite/i,
  );

  // 2. All-noisy or all-flat recordings NEVER build topomaps from bad channels, and constant channels return null metrics
  const allNoisyEdf = buildSyntheticRecording({
    numRecords: 4,
    recordDurationSec: 1,
    channels: ['Fp1', 'Fp2', 'O1', 'O2'].map((label, idx) => ({
      label,
      physDim: 'uV',
      physMin: -1000,
      physMax: 1000,
      digMin: -10000,
      digMax: 10000,
      samplesPerRecord: fs,
      digitalSample: (r, s) => Math.round(4000 * Math.sin((2 * Math.PI * (10 + idx) * (r * fs + s)) / fs)), // RMS ~280 µV > 150 µV
    })),
  });
  const noisyRes = analyzeEegRecording(allNoisyEdf, { reference: 'none', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 });
  assert.equal(noisyRes.recording.goodChannelCount, 0);
  assert.equal(noisyRes.topomaps, null);
  assert.equal(noisyRes.topomapSvg, null);
  assert.ok(noisyRes.warnings.some((w) => /No EEG channels passed quality control/i.test(w)));

  const allFlatEdf = buildSyntheticRecording({
    numRecords: 4,
    recordDurationSec: 1,
    channels: ['Fp1', 'Fp2', 'O1', 'O2'].map((label) => ({
      label,
      physDim: 'uV',
      samplesPerRecord: fs,
      digitalSample: () => 10,
    })),
  });
  const flatRes = analyzeEegRecording(allFlatEdf, { reference: 'none', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 });
  assert.equal(flatRes.recording.goodChannelCount, 0);
  assert.equal(flatRes.topomaps, null);
  assert.equal(flatRes.channels[0].metrics.bands.alpha.relPct, null);
  assert.equal(flatRes.channels[0].metrics.iafPeakHz, null);
  assert.equal(flatRes.channels[0].metrics.iafCogHz, null);
  assert.equal(flatRes.channels[0].metrics.sef95Hz, null);

  // 3. Bipolar midline channels (FZ-CZ, CZ-PZ, Fp1-Cz, F3-Pz) stay bipolar; uniform -Cz cap stays monopolar;
  //    EEG A1-REF..EEG A6-REF detected as BioSemi; clinical non-EEG labels excluded
  const chbLabels = [
    'FP1-F7', 'F7-T7', 'FZ-CZ', 'CZ-PZ', 'Fp1-Cz', 'F3-Pz',
    'LOC', 'ROC', 'E1-M2', 'Chin', 'Leg/L', 'PHOTIC-REF', 'DC1', 'IBI', 'BURSTS', 'SUPPR', 'VNS', 'TRIG', 'HEOR', 'HEOL',
  ];
  const chbCls = classifyChannels(chbLabels, chbLabels.map(() => 'uV'));
  for (let i = 0; i < 6; i++) {
    assert.equal(chbCls[i].isBipolar, true, `${chbLabels[i]} should be bipolar`);
    assert.equal(chbCls[i].canonicalName, null);
  }
  for (let i = 6; i < chbLabels.length; i++) {
    assert.equal(chbCls[i].isEeg, false, `${chbLabels[i]} should be non-eeg`);
  }

  const uniformCzLabels = ['Fp1-Cz', 'Fp2-Cz', 'F3-Cz', 'F4-Cz', 'O1-Cz', 'O2-Cz'];
  const uniformCzCls = classifyChannels(uniformCzLabels, uniformCzLabels.map(() => 'uV'));
  assert.deepEqual(
    uniformCzCls.map((c) => c.canonicalName),
    ['Fp1', 'Fp2', 'F3', 'F4', 'O1', 'O2'],
  );
  assert.ok(uniformCzCls.every((c) => !c.isBipolar));

  const wrappedBiosemi = ['EEG A1-REF', 'EEG A2-REF', 'EEG A3-REF', 'EEG A4-REF', 'EEG A5-REF', 'EEG A6-REF'];
  const wrappedCls = classifyChannels(wrappedBiosemi, wrappedBiosemi.map(() => 'uV'));
  assert.equal(wrappedCls[0].canonicalName, null, 'EEG A1-REF in A1..A6 cap must not map to earlobe A1');
  assert.equal(wrappedCls[1].canonicalName, null, 'EEG A2-REF in A1..A6 cap must not map to earlobe A2');

  // 4. Cz reference retains all 5 band topomaps + IAF topomap (excluding zeroed Cz), and warns when reference channel is bad
  const czSites = ['Fp1', 'Fp2', 'F3', 'F4', 'Cz', 'O1', 'O2'];
  const czEdf = buildSyntheticRecording({
    numRecords: 6,
    recordDurationSec: 1,
    channels: czSites.map((label, idx) => ({
      label,
      physDim: 'uV',
      physMin: -2000,
      physMax: 2000,
      digMin: -20000,
      digMax: 20000,
      samplesPerRecord: fs,
      digitalSample: (r, s) => {
        const t = (r * fs + s) / fs;
        return Math.round(10 * (15 * Math.sin(2 * Math.PI * 10.2 * t + idx * 0.5) + 5 * Math.sin(2 * Math.PI * 20 * t)));
      },
    })),
  });
  const czRes = analyzeEegRecording(czEdf, { reference: 'cz', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 });
  assert.equal(czRes.recording.goodChannelCount, 7);
  assert.ok(czRes.topomaps?.delta && czRes.topomaps?.theta && czRes.topomaps?.alpha && czRes.topomaps?.beta && czRes.topomaps?.gamma);
  assert.ok(czRes.topomapSvg?.includes('<svg'));

  // 5. Exact piecewise-linear CoG and SEF95 on coarse df = 10 Hz linear PSD P(f) = f / 10
  const coarseFreqs = Float64Array.from([0, 10, 20, 30, 40, 50]);
  const coarsePsd = Float64Array.from(coarseFreqs, (f) => f / 10);
  const coarseMetrics = computeBandMetrics(coarseFreqs, coarsePsd);
  assert.ok(Math.abs(coarseMetrics.iafCogHz - 3370 / 315) < 1e-10, `CoG=${coarseMetrics.iafCogHz}`);
  assert.ok(Math.abs(coarseMetrics.sef95Hz - Math.sqrt(1923.8)) < 1e-10, `SEF95=${coarseMetrics.sef95Hz}`);

  // 6. EDF+C with rounded 1 ms TAL timestamps stays 1 segment; EDF+D missing all TALs throws;
  //    EDF+D window inside first segment succeeds; sub-sample crop reports quantized origin;
  //    BDF Status crop-boundary trigger captured & non-zero idle 0xFF00 suppressed; Latin-1 annotation decoded
  const enc = new TextEncoder();
  const edfCRounded = buildSyntheticRecording({
    reserved: 'EDF+C',
    numRecords: 8,
    recordDurationSec: 0.0625,
    channels: [
      { label: 'Oz', samplesPerRecord: 128, digitalSample: (r, s) => Math.round(200 * Math.sin((2 * Math.PI * 10 * (r * 128 + s)) / 2048)) },
      {
        label: 'EDF Annotations',
        samplesPerRecord: 20,
        rawRecordBytes: (r, len) => {
          const out = new Uint8Array(len);
          const rounded = (r * 0.0625).toFixed(3); // 1 ms rounding error > half-sample at 2048 Hz
          out.set(enc.encode(`+${rounded}\x14\x14\x00`).subarray(0, len));
          return out;
        },
      },
    ],
  });
  const decC = parseEdf(edfCRounded);
  assert.equal(decC.discontinuities.segmentCount, 1);
  assert.equal(decC.nSamples, 8 * 128);

  const edfDMissingTals = buildSyntheticRecording({
    reserved: 'EDF+D',
    numRecords: 2,
    recordDurationSec: 1,
    channels: [
      { label: 'Oz', samplesPerRecord: fs, digitalSample: () => 100 },
      { label: 'EDF Annotations', samplesPerRecord: 20, rawRecordBytes: (_, len) => new Uint8Array(len) },
    ],
  });
  assert.throws(() => parseEdf(edfDMissingTals), /missing required timekeeping TAL/i);

  const segOnsets = [0, 1, 2, 3, 104, 105, 106, 107, 108, 109, 110, 111];
  const edfDTwoSeg = buildSyntheticRecording({
    reserved: 'EDF+D',
    numRecords: segOnsets.length,
    recordDurationSec: 1,
    channels: [
      { label: 'Oz', samplesPerRecord: fs, digitalSample: (r, s) => Math.round(200 * Math.sin((2 * Math.PI * 10 * (r * fs + s)) / fs)) },
      {
        label: 'EDF Annotations',
        samplesPerRecord: 24,
        rawRecordBytes: (r, len) => {
          const out = new Uint8Array(len);
          out.set(enc.encode(`+${segOnsets[r]}\x14\x14\x00`).subarray(0, len));
          return out;
        },
      },
    ],
  });
  const seg0Win = parseEdf(edfDTwoSeg, { startSec: 0.5, durationSec: 3.0 });
  assert.ok(Math.abs(seg0Win.windowStartSec - 0.5) < 1e-6);
  assert.ok(Math.abs(seg0Win.windowDurationSec - 3.0) < 1e-6);

  // Sub-sample 5 ms crop at 128 Hz reports exact quantized sample origin (1 / 128 = 0.0078125 s)
  const crop5ms = parseEdf(czEdf, { startSec: 0.005, durationSec: 2.0 });
  assert.ok(Math.abs(crop5ms.windowStartSec - 1 / fs) < 1e-12);

  // BDF Status trigger at exact crop boundary (r=1, s=0) + non-zero idle 0xFF00
  const bdfBoundary = buildSyntheticRecording({
    isBdf: true,
    reserved: '24BIT',
    numRecords: 3,
    recordDurationSec: 1,
    channels: [
      { label: 'Oz', physDim: 'uV', physMin: -1000, physMax: 1000, digMin: -10000, digMax: 10000, samplesPerRecord: fs, digitalSample: () => 50 },
      {
        label: 'Status',
        physDim: 'Boolean',
        physMin: -8388608,
        physMax: 8388607,
        digMin: -8388608,
        digMax: 8388607,
        samplesPerRecord: fs,
        digitalSample: (r, s) => (r === 1 && s >= 0 && s < 4 ? 0x98ff05 : 0x98ff00), // idle = 0xFF00, pulse = 0xFF05 at exact r=1,s=0
      },
    ],
  });
  const decBoundary = parseEdf(bdfBoundary, { startSec: 1.0, durationSec: 2.0 });
  assert.equal(decBoundary.annotations.length, 1);
  assert.equal(decBoundary.annotations[0].label, `Trigger ${0xff05}`);
  assert.ok(Math.abs(decBoundary.annotations[0].onsetSec - 1.0) < 1e-6);

  // Latin-1 TAL fallback (0xB5 = 'µ' invalid in UTF-8)
  const latinTal = Uint8Array.from([0x2b, 0x31, 0x14, 0x31, 0x30, 0xb5, 0x56, 0x14, 0x00]); // "+1\x1410µV\x14\x00"
  const parsedLatin = parseTalBytes(latinTal);
  assert.equal(parsedLatin.events[0].label, '10\xb5V');

  // Skipped notch above lowpass + unknown spectrogramChannel emit warnings
  const warnRes = analyzeEegRecording(czEdf, {
    reference: 'none',
    highpassHz: 0.5,
    lowpassHz: 30,
    notchHz: 50,
    spectrogramChannel: 'NONEXISTENT_CH',
  });
  assert.ok(warnRes.warnings.some((w) => /Skipped 50 Hz notch/i.test(w)));
  assert.ok(warnRes.warnings.some((w) => /NONEXISTENT_CH.*not found/i.test(w)));
});

test('Edge-case regressions: EDF record padding, flat-fraction QC, degenerate separators, focus channel index, UTF-8 µV, and early reference check', () => {
  const fs = 128;

  // 1. msk-ephys-01: Constant trailing record padding shared by all channels is trimmed with warning
  const paddedEdf = buildSyntheticRecording({
    numRecords: 10,
    recordDurationSec: 2,
    channels: ['Fp1', 'Fp2', 'O1', 'O2'].map((label, idx) => ({
      label,
      physDim: 'uV',
      physMin: -2000,
      physMax: 2000,
      digMin: -20000,
      digMax: 20000,
      samplesPerRecord: fs * 2,
      digitalSample: (r, s) => {
        const globalS = r * fs * 2 + s;
        // Last 1.25 s (160 samples) zero-padded across all channels
        if (globalS >= 10 * fs * 2 - 160) return 0;
        const t = globalS / fs;
        return Math.round(10 * (15 * Math.sin(2 * Math.PI * 10.2 * t + idx * 0.4) + 5 * Math.sin(2 * Math.PI * 20 * t)));
      },
    })),
  });
  const paddedRes = analyzeEegRecording(paddedEdf, { reference: 'car', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 });
  assert.equal(paddedRes.recording.goodChannelCount, 4);
  assert.ok(paddedRes.topomaps !== null);
  assert.ok(paddedRes.warnings.some((w) => /Trimmed .* constant trailing record padding/i.test(w)));

  // Single-channel brief flat run (<5% of 40 s) passes QC with warning; >=5% fails QC and names interval
  const flatFracEdf = buildSyntheticRecording({
    numRecords: 40,
    recordDurationSec: 1,
    channels: ['Fp1', 'Fp2', 'O1', 'O2'].map((label, idx) => ({
      label,
      physDim: 'uV',
      physMin: -2000,
      physMax: 2000,
      digMin: -20000,
      digMax: 20000,
      samplesPerRecord: fs,
      digitalSample: (r, s) => {
        const g = r * fs + s;
        // idx 0: 1.2 s flat (3% < 5%) -> stays good with note
        if (idx === 0 && g >= 10 * fs && g < 10 * fs + Math.round(1.2 * fs)) return 0;
        // idx 1: 4.0 s flat (10% >= 5%) -> flagged flat with interval logged
        if (idx === 1 && g >= 5 * fs && g < 9 * fs) return 0;
        const t = g / fs;
        return Math.round(10 * (15 * Math.sin(2 * Math.PI * 10 * t + idx * 0.3) + 4 * Math.sin(2 * Math.PI * 22 * t)));
      },
    })),
  });
  const flatFracRes = analyzeEegRecording(flatFracEdf, { reference: 'none', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 });
  assert.equal(flatFracRes.channels[0].qc.status, 'good');
  assert.equal(flatFracRes.channels[1].qc.status, 'bad');
  assert.ok(flatFracRes.channels[1].qc.flags.includes('flat'));
  assert.ok(flatFracRes.warnings.some((w) => /Flatline QC flagged.*Fp2.*5\.00–9\.00 s/i.test(w)));
  assert.ok(flatFracRes.warnings.some((w) => /Brief flat segment.*Fp1/i.test(w)));

  // 2. msk-ephys-02: "-" placeholder channels with digMin === digMax === 0 are skipped as non-EEG
  const chbWithDash = buildSyntheticRecording({
    numRecords: 4,
    recordDurationSec: 1,
    channels: [
      {
        label: 'FP1-F7',
        physDim: 'uV',
        samplesPerRecord: fs,
        digitalSample: (r, s) => Math.round(300 * Math.sin((2 * Math.PI * 10 * (r * fs + s)) / fs)),
      },
      {
        label: '-',
        physDim: 'uV',
        physMin: 0,
        physMax: 0,
        digMin: 0,
        digMax: 0,
        samplesPerRecord: fs,
        digitalSample: () => 0,
      },
      {
        label: 'F7-T7',
        physDim: 'uV',
        samplesPerRecord: fs,
        digitalSample: (r, s) => Math.round(250 * Math.sin((2 * Math.PI * 12 * (r * fs + s)) / fs)),
      },
    ],
  });
  const parsedDash = parseEdfHeader(chbWithDash);
  assert.equal(parsedDash.eegChannelIndices.length, 2);
  assert.equal(parsedDash.nonEegChannelIndices.length, 1);
  assert.ok(parsedDash.warnings.some((w) => /degenerate digital range.*"-"/.test(w)));

  const allDegenerate = buildSyntheticRecording({
    numRecords: 2,
    recordDurationSec: 1,
    channels: [{ label: '-', physDim: 'uV', physMin: 0, physMax: 0, digMin: 0, digMax: 0, samplesPerRecord: fs }],
  });
  assert.throws(() => parseEdfHeader(allDegenerate), /degenerate digital range/i);

  // 3. msk-ephys-03: Auto focus channel uses global eegIndex when bad channels shrink the good pool
  const focusEdf = buildSyntheticRecording({
    numRecords: 6,
    recordDurationSec: 1,
    channels: ['CH_BAD_0', 'CH_BAD_1', 'CH_LOW_2', 'CH_LOW_3', 'CH_LOW_4', 'CH_ALPHA_5'].map((label, idx) => ({
      label,
      physDim: 'uV',
      physMin: -2000,
      physMax: 2000,
      digMin: -20000,
      digMax: 20000,
      samplesPerRecord: fs,
      digitalSample: (r, s) => {
        if (idx < 2) return 0; // first 2 channels flat/bad so good pool has length 4 (global indices 2..5)
        const t = (r * fs + s) / fs;
        if (idx === 5) {
          return Math.round(10 * (25 * Math.sin(2 * Math.PI * 10 * t) + 2 * Math.sin(2 * Math.PI * 22 * t)));
        }
        return Math.round(10 * (3 * Math.sin(2 * Math.PI * 10 * t) + 20 * Math.sin(2 * Math.PI * 22 * t)));
      },
    })),
  });
  const focusRes = analyzeEegRecording(focusEdf, { reference: 'none', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 });
  assert.equal(focusRes.recording.goodChannelCount, 4);
  assert.equal(focusRes.spectrogram.channelIndex, 5);
  assert.equal(focusRes.spectrogram.channelLabel, 'CH_ALPHA_5');
  const focusFallback = analyzeEegRecording(focusEdf, {
    reference: 'none',
    highpassHz: 0.5,
    lowpassHz: 40,
    notchHz: 0,
    spectrogramChannel: 'MISSING_CH',
  });
  assert.equal(focusFallback.spectrogram.channelIndex, 5);
  assert.equal(focusFallback.spectrogram.channelLabel, 'CH_ALPHA_5');

  // 4. msk-ephys-04: UTF-8 'µV' (C2 B5 56) and 'μV' (CE BC 56) headers load cleanly; unknown units are named in error
  const utf8MuEdf = buildSyntheticRecording({
    numRecords: 2,
    recordDurationSec: 1,
    channels: [
      { label: 'Fp1', physDim: '\u00c2\u00b5V', samplesPerRecord: fs, digitalSample: (r, s) => Math.round(100 * Math.sin(s)) },
      { label: 'Fp2', physDim: '\u00ce\u00bcV', samplesPerRecord: fs, digitalSample: (r, s) => Math.round(100 * Math.cos(s)) },
    ],
  });
  const parsedUtf8Mu = parseEdfHeader(utf8MuEdf);
  assert.equal(parsedUtf8Mu.eegChannelIndices.length, 2);
  assert.equal(parsedUtf8Mu.channels[0].unitScaleToUv, 1.0);
  assert.equal(parsedUtf8Mu.channels[1].unitScaleToUv, 1.0);

  const badUnitEdf = buildSyntheticRecording({
    numRecords: 2,
    recordDurationSec: 1,
    channels: [{ label: 'S1', physDim: 'degC', samplesPerRecord: fs }],
  });
  assert.throws(() => parseEdfHeader(badUnitEdf), /unrecognized physical dimension.*"degC"/i);

  // 5. msk-ephys-05: Bipolar or single-channel EDF with CAR throws early and suggests "As recorded"
  assert.throws(
    () => analyzeEegRecording(chbWithDash, { reference: 'car', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 }),
    /As recorded/i,
  );
  const bipolarOk = analyzeEegRecording(chbWithDash, { reference: 'none', highpassHz: 0.5, lowpassHz: 40, notchHz: 0 });
  assert.equal(bipolarOk.recording.eegChannelCount, 2);
});
