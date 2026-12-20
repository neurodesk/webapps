#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const defaultBin = resolve(here, '..', 'bin', 'emg-explorer.js');

const { values } = parseArgs({
  options: {
    executable: { type: 'string' },
  },
  strict: true,
});

function runCli(args) {
  if (values.executable) {
    return execFileSync(values.executable, args, { encoding: 'utf8' });
  }
  return execFileSync(process.execPath, [defaultBin, ...args], { encoding: 'utf8' });
}

const workDir = mkdtempSync(join(tmpdir(), 'emg-explorer-cli-check-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(typeof sc.executable === 'string' && sc.executable.length > 0);
  assert.ok(typeof sc.node === 'string' && sc.node.startsWith('v'));

  // Synthesize a 2-channel 1000 Hz recording with 50 Hz mains interference + 2 bursts + fatigue chirp
  const fs = 1000;
  const durationSec = 14;
  const n = fs * durationSec;
  let state = 123456789;
  const nextRand = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0xffffffff - 0.5;
  };
  const lines = ['time_s,biceps_uV,triceps_uV'];
  for (let i = 0; i < n; i += 1) {
    const t = i / fs;
    const base1 = 15.0 * nextRand();
    const base2 = 15.0 * nextRand();
    const mains = 40.0 * Math.sin(2 * Math.PI * 50 * t);
    // Biceps: clean 120 Hz burst from 2.0..4.5 s and 6.0..8.5 s
    const b1 = t >= 2.0 && t < 4.5 ? 240.0 * Math.sin(2 * Math.PI * 120 * t) : 0;
    const b2 = t >= 6.0 && t < 8.5 ? 240.0 * Math.sin(2 * Math.PI * 120 * t) : 0;
    // Triceps: linear downward chirp from 180 Hz -> 80 Hz across 2.0..12.0 s
    let tri = 0;
    if (t >= 2.0 && t < 12.0) {
      const tau = t - 2.0;
      const phase = 2 * Math.PI * (180 * tau - 5 * tau * tau);
      tri = 220.0 * Math.sin(phase);
    }
    lines.push(`${t.toFixed(4)},${(base1 + mains + b1 + b2).toFixed(4)},${(base2 + tri).toFixed(4)}`);
  }
  const inputCsv = join(workDir, 'synthetic_emg.csv');
  writeFileSync(inputCsv, `${lines.join('\n')}\n`, 'utf8');

  const outDir = join(workDir, 'out');
  const reportPath = join(workDir, 'report.json');
  runCli([inputCsv, '-o', outDir, '--notch', '50', '--report', reportPath]);

  assert.ok(existsSync(reportPath), 'report.json must exist');
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(report.ok, true);
  assert.equal(report.tool, 'emg-explorer');
  assert.equal(report.summary.metadata.nChannels, 2);
  assert.equal(report.summary.metadata.sampleRateHz, 1000);

  const biceps = report.summary.channels[0];
  const triceps = report.summary.channels[1];
  assert.equal(biceps.name, 'biceps_uV');
  assert.equal(biceps.summary.burstCount, 2);
  assert.ok(Math.abs(biceps.summary.wholeMdfHz - 120) < 2.0, `Expected biceps MDF ~120 Hz, got ${biceps.summary.wholeMdfHz}`);
  assert.equal(triceps.name, 'triceps_uV');
  assert.equal(triceps.fatigue.status, 'ok');
  assert.ok(triceps.fatigue.mdf.slopePerSec < -7.0 && triceps.fatigue.mdf.slopePerSec > -13.0,
    `Expected triceps fatigue slope ~-10 Hz/s, got ${triceps.fatigue.mdf.slopePerSec}`);

  // Verify channels.csv has non-blank channel names and numeric values
  const csvLines = readFileSync(report.outputs.channelsCsv, 'utf8').trim().split('\n');
  assert.equal(csvLines.length, 3);
  const row1 = csvLines[1].split(',');
  assert.equal(row1[1], 'biceps_uV');
  assert.ok(Number.isFinite(Number(row1[10])) && Math.abs(Number(row1[10]) - 120) < 2.0);
  const row2 = csvLines[2].split(',');
  assert.equal(row2[1], 'triceps_uV');
  assert.ok(Number.isFinite(Number(row2[17])) && Number(row2[17]) < -7.0);

  // Verify bursts.csv, fatigue.csv, envelopes.csv, summary.json, provenance.json exist
  for (const key of ['channelsCsv', 'burstsCsv', 'fatigueCsv', 'envelopesCsv', 'summaryJson', 'provenance']) {
    assert.ok(existsSync(report.outputs[key]), `Missing output ${key}`);
  }

  process.stdout.write('emg-explorer CLI validation passed\n');
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
