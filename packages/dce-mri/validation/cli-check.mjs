#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { buildParkerAif, convolveAifAtFrames } from '../src/index.js';
import { readNifti4d } from '../src/nifti-node.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable ? resolve(values.executable) : process.execPath;
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'dce-mri.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function make4dNiftiGz(frameVals, [nx, ny, nz]) {
  const nt = frameVals.length;
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n * nt * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(4, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(nt, 48);
  buf.writeInt16LE(1, 50);
  buf.writeInt16LE(1, 52);
  buf.writeInt16LE(1, 54);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(2, 80);
  buf.writeFloatLE(2, 84);
  buf.writeFloatLE(2, 88);
  buf.writeFloatLE(5, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let t = 0; t < nt; t += 1) {
    for (let i = 0; i < n; i += 1) buf.writeFloatLE(frameVals[t], 352 + (t * n + i) * 4);
  }
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'dce-mri-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckKtrans - 0.2) < 1e-3);

  const T = 60;
  const dtS = 5;
  const timeMin = new Float64Array(T);
  const csvLines = ['time_s'];
  for (let t = 0; t < T; t += 1) {
    csvLines.push(String(t * dtS));
    timeMin[t] = (t * dtS) / 60;
  }
  const aif = buildParkerAif(timeMin, { bolusArrivalS: 20, hct: 0.42, doseScale: 1.0 });
  const conv = convolveAifAtFrames(aif, 0.25 / 0.3);
  const frameVals = Array.from({ length: T }, (_, t) => 0.04 * aif.cpAtFrames[t] + 0.25 * conv[t]);

  const dims = [3, 3, 2];
  const dcePath = join(work, 'dce.nii.gz');
  const timingPath = join(work, 'timing.csv');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(dcePath, make4dNiftiGz(frameVals, dims));
  writeFileSync(timingPath, `${csvLines.join('\n')}\n`, 'utf8');

  const spgr = [dcePath, timingPath, outDir, '--model', 'iAUC', '--signal-mode', 'spgr', '--baseline-frames', '3'];
  writeFileSync(join(work, 'dce.json'), JSON.stringify({ RepetitionTime: 0.15, FlipAngle: 12 }));
  assert.throws(() => runCli(spgr), /--tr-ms/);
  writeFileSync(join(work, 'dce.json'), JSON.stringify({ RepetitionTimeExcitation: 0.004 }));
  assert.throws(() => runCli(spgr), /--flip-angle-deg/);
  const signal = frameVals.map((c) => 100 + 20 * c);
  writeFileSync(dcePath, make4dNiftiGz(signal, dims));
  writeFileSync(join(work, 'dce.json'), JSON.stringify({ RepetitionTimeExcitation: 0.004, FlipAngle: 12 }));
  const auto = JSON.parse(runCli([...spgr, '--tr-ms', '0', '--flip-angle-deg', '0']));
  const iauc = (report) => readNifti4d(readFileSync(report.artifacts.find((a) => a.role === 'iauc').path)).data[0];
  const automatic = iauc(auto);
  assert.ok(automatic > 0);
  const explicit = JSON.parse(runCli([...spgr, '--tr-ms', '4', '--flip-angle-deg', '12']));
  assert.equal(iauc(explicit), automatic);
  writeFileSync(dcePath, make4dNiftiGz(frameVals, dims));
  runCli([
    dcePath,
    timingPath,
    outDir,
    '--model',
    'ExtendedTofts',
    '--signal-mode',
    'concentration',
    '--aif-source',
    'parker',
    '--bolus-arrival-s',
    '20',
    '--report',
    reportPath,
  ]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(rep.schemaVersion === 1 && rep.app === 'dce-mri' && rep.operation === 'analyze', 'report includes standard scanner envelope');
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['ktrans', 've', 'vp', 'kep', 'fit_r2', 'valid', 'metrics', 'curves', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const ktVol = readNifti4d(readFileSync(byRole.get('ktrans')));
  assert.deepEqual(ktVol.dims, dims);
  assert.ok(Math.abs(ktVol.data[0] - 0.25) < 0.01, `unexpected Ktrans: ${ktVol.data[0]}`);
  const csvRow = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n')[1].split(',');
  assert.ok(Math.abs(Number(csvRow[4]) - 0.25) < 0.01, `CSV Ktrans mismatch: ${csvRow[4]}`);
  console.log('dce-mri CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
