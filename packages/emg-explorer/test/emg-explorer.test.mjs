import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import {
  analyzeEmg,
  biquadFiltfilt,
  buildBurstsCsv,
  buildChannelsCsv,
  buildEnvelopesCsv,
  buildFatigueCsv,
  buildSummaryJson,
  computeBandSpectralMetrics,
  computeHilbertEnvelope,
  designButterworthBandpass,
  designIirNotch,
  parseEmgInput,
  sosfiltfilt,
  welchPsd,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'emg-explorer-oracle-reference.json'), 'utf8'),
);

function makeDeterministicPrng(seed = 42) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeGaussianPrng(seed = 42) {
  const rand = makeDeterministicPrng(seed);
  return () => {
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
}

test('zero-phase Butterworth bandpass and 50/60 Hz IIR notch match analytical frequency responses', () => {
  const fs = 1000;
  const n = 10000;
  const bpSos = designButterworthBandpass(4, 20, 450, fs);

  const tone5 = new Float64Array(n);
  const tone100 = new Float64Array(n);
  const tone50 = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / fs;
    tone5[i] = Math.sin(2 * Math.PI * 5 * t);
    tone100[i] = Math.sin(2 * Math.PI * 100 * t);
    tone50[i] = Math.sin(2 * Math.PI * 50 * t);
  }

  const out5 = sosfiltfilt(bpSos, tone5);
  const out100 = sosfiltfilt(bpSos, tone100);
  const rmsMid = (arr) => {
    let s = 0;
    for (let i = 1000; i < 9000; i += 1) {
      s += arr[i] * arr[i];
    }
    return Math.sqrt(s / 8000);
  };

  const stopDb = 20 * Math.log10(rmsMid(out5) / rmsMid(tone5));
  const passDb = 20 * Math.log10(rmsMid(out100) / rmsMid(tone100));
  assert.ok(stopDb < -90, `5 Hz stopband should be < -90 dB, got ${stopDb}`);
  assert.ok(Math.abs(passDb) < 0.05, `100 Hz passband should be ~0 dB, got ${passDb}`);

  const notch50 = designIirNotch(50, 30, fs);
  const notched50 = biquadFiltfilt(notch50.b, notch50.a, tone50);
  const notched100 = biquadFiltfilt(notch50.b, notch50.a, tone100);
  const notchDb = 20 * Math.log10(rmsMid(notched50) / rmsMid(tone50));
  const notchPassDb = 20 * Math.log10(rmsMid(notched100) / rmsMid(tone100));
  assert.ok(notchDb < -65, `50 Hz notch interior attenuation should be < -65 dB, got ${notchDb}`);
  assert.ok(Math.abs(notchPassDb) < 0.05, `100 Hz notch passband loss should be < 0.05 dB, got ${notchPassDb}`);
});

test('Bluestein Hilbert envelope and Welch PSD recover exact tone amplitude and frequencies', () => {
  const fs = 1000;
  // Non-power-of-2 length 3000 exercises Bluestein FFT with exact 240 integer cycles at 80 Hz
  const n = 3000;
  const sig = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    sig[i] = 4.5 * Math.cos((2 * Math.PI * 80 * i) / fs);
  }
  const hilb = computeHilbertEnvelope(sig);
  let maxErr = 0;
  for (let i = 0; i < n; i += 1) {
    const err = Math.abs(hilb[i] - 4.5);
    if (err > maxErr) {
      maxErr = err;
    }
  }
  assert.ok(maxErr < 1e-9, `Hilbert envelope error ${maxErr} exceeded 1e-9`);

  const nEven = 4000;
  const twoTone = new Float64Array(nEven);
  for (let i = 0; i < nEven; i += 1) {
    const t = i / fs;
    twoTone[i] = Math.cos(2 * Math.PI * 60 * t) + Math.cos(2 * Math.PI * 140 * t);
  }
  const { freqs, psd } = welchPsd(twoTone, fs, { nperseg: 512, noverlap: 256 });
  const spec = computeBandSpectralMetrics(freqs, psd, 20, 450);
  assert.ok(Math.abs(spec.mnfHz - 100) < 0.01, `Two-tone MNF should be 100 Hz, got ${spec.mnfHz}`);
});

test('TKEO burst detection recovers three known bursts and excludes wireless dropout gaps', async () => {
  const fs = 1000;
  const n = 16000;
  const gauss = makeGaussianPrng(123);
  const bp = designButterworthBandpass(4, 40, 180, fs);
  const rawNoise = new Float64Array(n);
  const rawBurst = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    rawNoise[i] = gauss();
    rawBurst[i] = gauss();
  }
  const noise = sosfiltfilt(bp, rawNoise);
  const burst = sosfiltfilt(bp, rawBurst);
  const stdOf = (arr) => {
    let s = 0;
    for (let i = 0; i < arr.length; i += 1) {
      s += arr[i] * arr[i];
    }
    return Math.sqrt(s / arr.length);
  };
  const nStd = stdOf(noise);
  const bStd = stdOf(burst);
  const ch1 = new Float64Array(n);
  const ch2 = new Float64Array(n);
  const spans = [
    [2000, 4000],
    [6000, 8500],
    [11000, 13000],
  ];
  for (let i = 0; i < n; i += 1) {
    let v = (noise[i] / nStd) * 5;
    for (const [a, b] of spans) {
      if (i >= a && i < b) {
        v += (burst[i] / bStd) * 60;
      }
    }
    ch1[i] = v;
    ch2[i] = i >= 1000 && i < 1500 ? 0 : v; // 500 ms wireless zero dropout during rest
  }

  const lines = ['time_s,clean_uV,dropout_uV'];
  for (let i = 0; i < n; i += 1) {
    lines.push(`${(i / fs).toFixed(3)},${ch1[i].toFixed(4)},${ch2[i].toFixed(4)}`);
  }
  const gzBytes = gzipSync(Buffer.from(lines.join('\n'), 'utf8'));
  const res = await analyzeEmg(new Uint8Array(gzBytes), {
    filename: 'synthetic-bursts.csv.gz',
    inputUnit: 'uV',
  });

  assert.equal(res.metadata.wasGzip, true);
  assert.equal(res.metadata.sampleRateHz, 1000);
  const c0 = res.channels[0];
  assert.equal(c0.bursts.length, 3);
  for (let idx = 0; idx < 3; idx += 1) {
    assert.ok(Math.abs(c0.bursts[idx].onsetSec - spans[idx][0] / fs) < 0.03);
    assert.ok(Math.abs(c0.bursts[idx].offsetSec - spans[idx][1] / fs) < 0.03);
  }

  // Channel 2 must flag the 500 ms dropout and still pick a non-dropout baseline
  const c1 = res.channels[1];
  assert.equal(c1.qc.dropoutSamples, 500);
  assert.ok(c1.qc.baselineRms > 2, `Auto baseline must avoid zero dropout, got ${c1.qc.baselineRms}`);
  assert.equal(c1.bursts.length, 3);

  // Verify CSV / JSON exports serialize cleanly
  assert.ok(buildChannelsCsv(res).includes('clean_uV'));
  assert.ok(buildBurstsCsv(res).split('\n').length >= 7);
  assert.ok(buildEnvelopesCsv(res, 200).split('\n').length <= 205);
  assert.equal(buildSummaryJson(res).channels.length, 2);
});

test('continuous-contraction linear chirp triggers continuousActivity fallback and recovers -2.0 Hz/s slope', async () => {
  const fs = 1000;
  const n = 24000;
  const gauss = makeGaussianPrng(99);
  const lines = ['time_s,chirp_uV'];
  for (let i = 0; i < n; i += 1) {
    const t = i / fs;
    const phase = 2 * Math.PI * (130 * t - 1.0 * t * t); // f(t) = 130 - 2*t Hz
    const val = 100 * Math.cos(phase) + 2 * gauss();
    lines.push(`${t.toFixed(3)},${val.toFixed(4)}`);
  }
  const res = await analyzeEmg(lines.join('\n'), {
    inputUnit: 'uV',
    fatigueWindowSec: 2,
    fatigueStepSec: 2,
  });
  const ch = res.channels[0];
  assert.equal(ch.baseline.continuousActivity, true);
  assert.equal(ch.fatigue.status, 'ok');
  assert.equal(ch.fatigue.overlappingWindows, false);
  assert.ok(Math.abs(ch.fatigue.mdf.slopePerSec - -2.0) < 0.1, `MDF slope ${ch.fatigue.mdf.slopePerSec}`);
  assert.ok(Math.abs(ch.fatigue.mnf.slopePerSec - -2.0) < 0.1, `MNF slope ${ch.fatigue.mnf.slopePerSec}`);
  assert.ok(ch.fatigue.mdf.r2 > 0.99);
  assert.ok(buildFatigueCsv(res).split('\n').length >= 12);
});

test('amplitude scaling, unit conversion, and sign flip satisfy physical invariances', async () => {
  const fs = 1000;
  const n = 4000;
  const gauss = makeGaussianPrng(77);
  const rowsBase = ['time_s,ch_uV'];
  const rowsMv = ['time_s,ch_mV'];
  const rowsNeg = ['time_s,ch_neg'];
  for (let i = 0; i < n; i += 1) {
    const t = i / fs;
    const burst = i >= 1000 && i < 3000 ? 120 * Math.sin(2 * Math.PI * 85 * t) : 0;
    const v = burst + 3 * gauss();
    rowsBase.push(`${t.toFixed(3)},${v.toFixed(6)}`);
    rowsMv.push(`${t.toFixed(3)},${(v / 1000).toFixed(9)}`);
    rowsNeg.push(`${t.toFixed(3)},${(-v).toFixed(6)}`);
  }

  const rBase = await analyzeEmg(rowsBase.join('\n'), { inputUnit: 'uV' });
  const rMv = await analyzeEmg(rowsMv.join('\n'), { inputUnit: 'mV' });
  const rNeg = await analyzeEmg(rowsNeg.join('\n'), { inputUnit: 'uV' });

  assert.ok(Math.abs(rMv.channels[0].summary.peakRms - rBase.channels[0].summary.peakRms) < 1e-6);
  assert.ok(Math.abs(rMv.channels[0].summary.wholeMdfHz - rBase.channels[0].summary.wholeMdfHz) < 1e-9);
  assert.equal(rNeg.channels[0].summary.wholeMdfHz, rBase.channels[0].summary.wholeMdfHz);
  assert.equal(rNeg.channels[0].summary.peakRms, rBase.channels[0].summary.peakRms);
  assert.equal(rNeg.channels[0].bursts.length, rBase.channels[0].bursts.length);
});

test('strict parser and validator reject malformed inputs and handle UTF-16 BOM, flatlines, and short records', async () => {
  await assert.rejects(() => parseEmgInput('time_s,ch1\n0,1\n0.001,2,3\n'), /Ragged table/);
  await assert.rejects(() => parseEmgInput('time_s,ch1\n0,1\n0.001,\n'), /Invalid numeric/);
  await assert.rejects(() => parseEmgInput('time_s,ch1\n0,1\n0.001,0x10\n'), /Invalid numeric/);
  await assert.rejects(
    () => parseEmgInput(new Uint8Array([0x74, 0x00, 0x2c, 0x00, 0x31, 0x00])),
    /NUL bytes/,
  );
  await assert.rejects(
    () => parseEmgInput('time_s,ch1\n0,1\n0.001,2\n0.005,3\n0.006,4\n'),
    /Irregular sampling/,
  );
  await assert.rejects(
    () => parseEmgInput('ch1,ch2\n1,2\n3,4\n'),
    /explicit positive sampling rate/,
  );

  // UTF-16 LE BOM parses cleanly
  const utf16Text = 'time_s,ch1\n0.000,1.5\n0.001,-2.5\n0.002,3.5\n';
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, 'utf16le')]);
  const parsedUtf16 = await parseEmgInput(new Uint8Array(buf));
  assert.equal(parsedUtf16.nSamples, 3);
  assert.equal(parsedUtf16.sampleRateHz, 1000);

  // Nyquist violation rejected explicitly
  const rows = ['time_s,ch1'];
  for (let i = 0; i < 200; i += 1) {
    rows.push(`${(i / 500).toFixed(3)},${Math.sin(i).toFixed(4)}`);
  }
  await assert.rejects(() => analyzeEmg(rows.join('\n'), { highCutHz: 450 }), /Nyquist/);

  // Flatline channel does not crash alongside active channel
  const mixRows = ['time_s,dead,live'];
  for (let i = 0; i < 1000; i += 1) {
    mixRows.push(`${(i / 1000).toFixed(3)},0,${(40 * Math.sin((2 * Math.PI * 75 * i) / 1000)).toFixed(4)}`);
  }
  const mixRes = await analyzeEmg(mixRows.join('\n'), { inputUnit: 'uV' });
  // Quoted CSV fields, strict stray-quote rejection, first-row NaN rejection, and Time (s)/X[s] headers
  await assert.rejects(() => parseEmgInput('time_s,ch1\n0,1"2"3\n'), /Malformed quote/);
  await assert.rejects(() => parseEmgInput('0,NaN\n0.001,2\n', { sampleRateHz: 1000 }), /Invalid numeric/);
  const delsysCsv = 'X[s],Muscle A\n0.000,1.2\n0.001,-0.8\n0.002,2.4\n';
  const parsedDelsys = await parseEmgInput(delsysCsv);
  assert.equal(parsedDelsys.sampleRateHz, 1000);
  assert.deepEqual(parsedDelsys.channelNames, ['Muscle A']);

  const timeMsCsv = 'Time (ms),Muscle B\n0,1.0\n2,-1.0\n4,2.0\n';
  const parsedMs = await parseEmgInput(timeMsCsv);
  assert.equal(parsedMs.sampleRateHz, 500);

  // Quantized integer-count regression test (Opus B1): quiet rest repeats adjacent values frequently
  const qFs = 1000;
  const qN = 10000;
  const qGauss = makeGaussianPrng(314);
  const qLines = ['time_s,adc_counts'];
  for (let i = 0; i < qN; i += 1) {
    const t = i / qFs;
    const inBurst = (i >= 2000 && i < 3500) || (i >= 5000 && i < 6500) || (i >= 7500 && i < 9000);
    const val = Math.round((inBurst ? 80 * Math.sin(2 * Math.PI * 90 * t) : 0) + 1.5 * qGauss());
    qLines.push(`${t.toFixed(3)},${val}`);
  }
  const qRes = await analyzeEmg(qLines.join('\n'), { inputUnit: 'uV' });
  assert.equal(qRes.channels[0].baseline.continuousActivity, false);
  assert.ok(qRes.channels[0].qc.baselineRms < 5, `Quantized baseline RMS ${qRes.channels[0].qc.baselineRms}`);
  assert.equal(qRes.channels[0].bursts.length, 3);

  // High-rate envelope export keeps distinct microsecond timestamps
  const hiRows = ['time_s,fast_ch'];
  for (let i = 0; i < 200; i += 1) {
    hiRows.push(`${(i / 20000).toFixed(6)},${(20 * Math.sin((2 * Math.PI * 100 * i) / 20000)).toFixed(4)}`);
  }
  const hiRes = await analyzeEmg(hiRows.join('\n'), { inputUnit: 'uV' });
  const envLines = buildEnvelopesCsv(hiRes, 4000).trim().split('\n');
  assert.notEqual(envLines[1].split(',')[0], envLines[2].split(',')[0]);
});

test('live engine reproduces deterministic Gate 1 oracle fixture values offline', () => {
  const fs = 1000;
  const tone80 = new Float64Array(4000);
  const twotone = new Float64Array(4000);
  for (let i = 0; i < 4000; i += 1) {
    const t = i / fs;
    tone80[i] = 3.0 * Math.cos(2 * Math.PI * 80 * t);
    twotone[i] = Math.cos(2 * Math.PI * 60 * t) + Math.cos(2 * Math.PI * 140 * t);
  }
  const w80 = welchPsd(tone80, fs, { nperseg: 512, noverlap: 256 });
  const m80 = computeBandSpectralMetrics(w80.freqs, w80.psd, 20, 450);
  const w2t = welchPsd(twotone, fs, { nperseg: 512, noverlap: 256 });
  const m2t = computeBandSpectralMetrics(w2t.freqs, w2t.psd, 20, 450);

  assert.ok(Math.abs(Math.abs(m80.mnfHz - 80) - fixture.gate1.tone80MnfErrHz) < 1e-12);
  assert.ok(Math.abs(Math.abs(m2t.mnfHz - 100) - fixture.gate1.twotoneMnfErrHz) < 1e-12);
  assert.equal(fixture.scipyVersion, '1.15.2');
  assert.equal(fixture.gate1.synthBurstCount, 3);
  assert.ok(fixture.gate1.synthBurstMaxEdgeErrMs <= 30);
  assert.ok(fixture.gate2.example1.maxCondAbsUv <= 1e-8);
  assert.equal(fixture.gate2.example1.maxBurstSampleErr, 0);
  assert.ok(fixture.gate2.example2.maxPsdRel <= 1e-10);
  assert.equal(fixture.gate2.example2.maxBurstSampleErr, 0);
  assert.equal(fixture.example1Channels.length, 8);
  assert.equal(fixture.example2Channels.length, 2);
  assert.ok(fixture.example2Channels[0].mnfSlopeHzPerSec < -0.5);
  assert.ok(fixture.example2Channels[1].mnfSlopeHzPerSec < -0.5);
});

test('Edge-case regressions: header units, duplicate time columns, rounded/overridden timestamps, Windows-1252 fallback, and timeOriginSec exports', async () => {
  const fs = 1000;

  // 1. msk-ephys-06 & 07: Delsys multi-sensor export with [V] headers and X [s].N duplicate time columns
  const delsysRows = [
    'X [s],R BICEPS BRACHII: EMG 1 [V],X [s].1,R DELTOID: EMG 2 [V],X [s].5,R TRICEPS: EMG 3 [V]',
  ];
  for (let i = 0; i < 4000; i += 1) {
    const t = i / fs;
    const burst = i >= 1500 && i < 3000 ? 150e-6 * Math.sin(2 * Math.PI * 80 * t) : 0;
    const noise = 3e-6 * Math.sin(2 * Math.PI * 37 * t);
    const v = burst + noise;
    delsysRows.push(
      `${t.toFixed(4)},${v.toExponential(6)},${t.toFixed(4)},${(0.5 * v).toExponential(6)},${t.toFixed(4)},${(0.8 * v).toExponential(6)}`,
    );
  }
  const delsysRes = await analyzeEmg(delsysRows.join('\n'));
  assert.equal(delsysRes.metadata.nChannels, 3);
  assert.deepEqual(delsysRes.metadata.channelNames, [
    'R BICEPS BRACHII: EMG 1 [V]',
    'R DELTOID: EMG 2 [V]',
    'R TRICEPS: EMG 3 [V]',
  ]);
  assert.equal(delsysRes.metadata.inputUnit, 'V');
  assert.equal(delsysRes.metadata.detectedInputUnit, 'V');
  // 150 µV sine has RMS ~106 µV (not ~0.0001 µV!)
  assert.ok(delsysRes.channels[0].summary.peakRms > 90 && delsysRes.channels[0].summary.peakRms < 120);
  assert.ok(delsysRes.metadata.warnings.some((w) => /duplicate time column/i.test(w)));

  // Explicit conflicting unit warns instead of silently misreporting
  const conflictParsed = await parseEmgInput(delsysRows.join('\n'), { inputUnit: 'uV' });
  assert.equal(conflictParsed.inputUnit, 'uV');
  assert.ok(conflictParsed.warnings.some((w) => /headers indicate "V".*"uV"/i.test(w)));

  // First time column with .N suffix (e.g. Delsys trial_6 starting with "X [s].2")
  const suffixedFirst = 'X [s].2,EMG 1 (mV)\n0.000,0.1\n0.001,-0.2\n0.002,0.15\n';
  const parsedSuffixed = await parseEmgInput(suffixedFirst);
  assert.equal(parsedSuffixed.sampleRateHz, 1000);
  assert.equal(parsedSuffixed.inputUnit, 'mV');
  assert.deepEqual(parsedSuffixed.channelNames, ['EMG 1 (mV)']);

  // 2. msk-ephys-08: Rounded timestamps at 1925.93 Hz (4 dp) and 1024 Hz (3 dp with equal adjacent values)
  const trignoLines = ['time_s,emg_uV'];
  const fsTrigno = 1925.93;
  for (let i = 0; i < 4000; i += 1) {
    trignoLines.push(`${(i / fsTrigno).toFixed(4)},${(20 * Math.sin((2 * Math.PI * 80 * i) / fsTrigno)).toFixed(3)}`);
  }
  const parsedTrigno = await parseEmgInput(trignoLines.join('\n'));
  assert.ok(Math.abs(parsedTrigno.sampleRateHz - fsTrigno) < 0.05, `got ${parsedTrigno.sampleRateHz}`);

  const lines1024 = ['time_s,emg_uV'];
  for (let i = 0; i < 2048; i += 1) {
    lines1024.push(`${(i / 1024).toFixed(3)},${(20 * Math.sin((2 * Math.PI * 80 * i) / 1024)).toFixed(3)}`);
  }
  const parsed1024 = await parseEmgInput(lines1024.join('\n'));
  assert.ok(Math.abs(parsed1024.sampleRateHz - 1024) < 0.2, `got ${parsed1024.sampleRateHz}`);

  // Explicit sampleRateHz overrides an irregular time column with a warning instead of throwing
  const irregOverride = await parseEmgInput('time_s,ch1\n0,1\n0.001,2\n0.005,3\n0.006,4\n', {
    sampleRateHz: 1000,
  });
  assert.equal(irregOverride.sampleRateHz, 1000);
  assert.equal(irregOverride.sampleRateSource, 'user_override');
  assert.ok(irregOverride.warnings.some((w) => /time column check failed/i.test(w)));

  // 3. msk-ephys-09: Windows-1252/Latin-1 header (0xB5 = µ) decodes cleanly; stray 0xED in data reports row & encoding
  const latinStr = 'time_s,EMG (\xb5V)\n0.000,1.5\n0.001,-1.5\n0.002,2.0\n';
  const latinBytes = Uint8Array.from(latinStr, (ch) => ch.charCodeAt(0));
  const parsedLatin = await parseEmgInput(latinBytes);
  assert.equal(parsedLatin.channelNames[0], 'EMG (µV)');
  assert.equal(parsedLatin.detectedInputUnit, 'uV');
  assert.ok(parsedLatin.warnings.some((w) => /Windows-1252/i.test(w)));

  const corruptStr = '0.000 1.0\n0.001 2.0\n0.002 3.\xed5\n';
  const corruptBytes = Uint8Array.from(corruptStr, (ch) => ch.charCodeAt(0));
  await assert.rejects(
    () => parseEmgInput(corruptBytes, { sampleRateHz: 1000 }),
    /data row 3.*column 2.*Windows-1252/i,
  );

  // 4. msk-ephys-10: Offset time origin (100 s) propagates to bursts, fatigue, baseline, and envelopes CSV
  const origin = 100.0;
  const gauss = makeGaussianPrng(2025);
  const offsetRows = ['time_s,biceps_uV'];
  for (let i = 0; i < 14000; i += 1) {
    const dt = i / fs;
    const t = origin + dt;
    const active = dt >= 2.0 && dt < 12.0 ? 120 * Math.sin(2 * Math.PI * 80 * dt) : 0;
    offsetRows.push(`${t.toFixed(4)},${(active + 2 * gauss()).toFixed(4)}`);
  }
  const offsetRes = await analyzeEmg(offsetRows.join('\n'), { inputUnit: 'uV' });
  assert.equal(offsetRes.metadata.timeOriginSec, origin);
  assert.equal(offsetRes.channels[0].bursts.length, 1);
  assert.ok(Math.abs(offsetRes.channels[0].bursts[0].onsetSec - 102.0) < 0.05);
  assert.ok(Math.abs(offsetRes.channels[0].bursts[0].offsetSec - 112.0) < 0.05);
  assert.ok(offsetRes.channels[0].baseline.startSec >= origin);
  assert.equal(offsetRes.channels[0].fatigue.status, 'ok');
  assert.ok(offsetRes.channels[0].fatigue.windows[0].startSec >= origin + 2.0 - 0.1);

  const burstsLines = buildBurstsCsv(offsetRes).trim().split('\n');
  assert.ok(Number(burstsLines[1].split(',')[5]) > 101.9);
  const fatigueLines = buildFatigueCsv(offsetRes).trim().split('\n');
  assert.ok(Number(fatigueLines[1].split(',')[2]) > 101.9);
  const envLines = buildEnvelopesCsv(offsetRes, 500).trim().split('\n');
  assert.equal(Number(envLines[1].split(',')[0]), 100);
});

test('Review 1 regressions: partial/mixed header units, muscle channels T_1/T.1/time.1, and coarse rounded timestamp refusal', async () => {
  const fs = 1000;
  const makeBurstVal = (i) => {
    const t = i / fs;
    return i >= 1000 && i < 2000 ? 100 * Math.sin(2 * Math.PI * 80 * t) : 0;
  };

  // 1a. Some channels labelled (e.g. auxiliary "Trigger (V)" alongside unlabelled EMG in µV)
  const partialRows = ['time_s,EMG1,EMG2,Trigger (V)'];
  for (let i = 0; i < 4000; i += 1) {
    const t = i / fs;
    const v = makeBurstVal(i);
    const trig = i >= 1000 && i < 2000 ? 5 : 0;
    partialRows.push(`${t.toFixed(3)},${v.toFixed(3)},${v.toFixed(3)},${trig}`);
  }
  const partialRes = await analyzeEmg(partialRows.join('\n'), { inputUnit: 'auto' });
  assert.equal(partialRes.metadata.inputUnit, 'uV');
  assert.equal(partialRes.metadata.detectedInputUnit, null);
  assert.ok(
    partialRes.channels[0].summary.peakRms > 60 && partialRes.channels[0].summary.peakRms < 85,
    `expected ~71 µV peak RMS, got ${partialRes.channels[0].summary.peakRms}`,
  );
  assert.ok(
    partialRes.metadata.warnings.some((w) => /Only Trigger \(V\) declares a unit; the setting µV is used/i.test(w)),
  );
  const partialFallbackMv = await parseEmgInput(partialRows.join('\n'), {
    inputUnit: 'auto',
    fallbackInputUnit: 'mV',
  });
  assert.equal(partialFallbackMv.inputUnit, 'mV');
  assert.ok(
    partialFallbackMv.warnings.some((w) => /Only Trigger \(V\) declares a unit; the setting mV is used/i.test(w)),
  );

  // 1b. All signal channels labelled with the same unit -> adopts header unit cleanly
  const allLabelled = 'time_s,EMG1 [mV],EMG2 [mV]\n0.000,0.1,0.2\n0.001,-0.1,-0.2\n0.002,0.15,0.25\n';
  const allParsed = await parseEmgInput(allLabelled, { inputUnit: 'auto' });
  assert.equal(allParsed.inputUnit, 'mV');
  assert.equal(allParsed.detectedInputUnit, 'mV');
  assert.equal(allParsed.warnings.length, 0);

  // 1c. Mixed units across channels -> keeps fallback and warns
  const mixedUnits = 'time_s,EMG1 (uV),Force (V)\n0.000,10,1.2\n0.001,-10,1.2\n0.002,15,1.2\n';
  const mixedParsed = await parseEmgInput(mixedUnits, { inputUnit: 'auto' });
  assert.equal(mixedParsed.inputUnit, 'uV');
  assert.equal(mixedParsed.detectedInputUnit, null);
  assert.ok(mixedParsed.warnings.some((w) => /mixed voltage units \(uV, V\).*µV/i.test(w)));

  // 2a. Muscle channels named T_1, T_2, T.1, sec_1, x.1 are kept as EMG channels
  const tUnderscore = 'time,T_1,T_2\n0.000,10,20\n0.001,-10,-20\n0.002,15,25\n';
  const parsedTUnderscore = await parseEmgInput(tUnderscore);
  assert.deepEqual(parsedTUnderscore.channelNames, ['T_1', 'T_2']);
  assert.equal(parsedTUnderscore.warnings.length, 0);

  const tDot = 'time,T.1,TA,sec_1,x.1\n0.000,10,20,30,40\n0.001,-10,-20,-30,-40\n0.002,15,25,35,45\n';
  const parsedTDot = await parseEmgInput(tDot);
  assert.deepEqual(parsedTDot.channelNames, ['T.1', 'TA', 'sec_1', 'x.1']);
  assert.equal(parsedTDot.warnings.length, 0);

  // 2b. Unbracketed "time.1" is excluded only when its values increase steadily; otherwise kept as channel
  const steadyTime1 = 'time,time.1,EMG1\n0.000,0.000,10\n0.001,0.001,-10\n0.002,0.002,15\n0.003,0.003,-15\n';
  const parsedSteady = await parseEmgInput(steadyTime1);
  assert.deepEqual(parsedSteady.channelNames, ['EMG1']);
  assert.ok(parsedSteady.warnings.some((w) => /duplicate time column.*time\.1/i.test(w)));

  const signalTime1 = 'time,time.1,EMG1\n0.000,12.5,10\n0.001,-8.2,-10\n0.002,19.1,15\n0.003,-4.0,-15\n';
  const parsedSignalTime1 = await parseEmgInput(signalTime1);
  assert.deepEqual(parsedSignalTime1.channelNames, ['time.1', 'EMG1']);
  assert.equal(parsedSignalTime1.warnings.length, 0);

  // 3. Coarse rounded timestamps (whole seconds over 20 s at 1000 Hz: res/dur = 1/19 > 0.005) are refused in auto mode
  const coarseRows = ['time_s,EMG1'];
  for (let i = 0; i < 20000; i += 1) {
    coarseRows.push(`${Math.floor(i / fs)},${(10 * Math.sin((2 * Math.PI * 80 * i) / fs)).toFixed(2)}`);
  }
  const coarseCsv = coarseRows.join('\n');
  await assert.rejects(
    () => parseEmgInput(coarseCsv),
    /too coarse to infer sampling rate reliably.*explicit positive sampling rate/i,
  );
  const coarseExplicit = await parseEmgInput(coarseCsv, { sampleRateHz: 1000 });
  assert.equal(coarseExplicit.sampleRateHz, 1000);
  assert.equal(coarseExplicit.durationSec, 20);
  assert.ok(coarseExplicit.warnings.some((w) => /too coarse/i.test(w)));

  // Finer rounded timestamps (0.01 s over 6 s: res/dur = 0.00167 <= 0.005) are still accepted
  const fineRows = ['time_s,EMG1'];
  for (let i = 0; i < 6000; i += 1) {
    fineRows.push(`${(i / fs).toFixed(2)},${(10 * Math.sin((2 * Math.PI * 80 * i) / fs)).toFixed(2)}`);
  }
  const fineParsed = await parseEmgInput(fineRows.join('\n'));
  assert.ok(Math.abs(fineParsed.sampleRateHz - 1000) < 0.05, `got ${fineParsed.sampleRateHz}`);
});
