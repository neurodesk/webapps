#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { computeFatDephasing } from '../src/index.js';
import { readNifti4d } from '../src/nifti-node.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable ? resolve(values.executable) : process.execPath;
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'dixon-fat.js')];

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
  buf.writeFloatLE(1.5, 80);
  buf.writeFloatLE(1.5, 84);
  buf.writeFloatLE(2, 88);
  buf.writeFloatLE(1, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1.5, 280);
  buf.writeFloatLE(1.5, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let t = 0; t < nt; t += 1) {
    for (let i = 0; i < n; i += 1) buf.writeFloatLE(frameVals[t], 352 + (t * n + i) * 4);
  }
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'dixon-fat-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckFatFractionPct - 20) < 1e-4);

  const teMs = [1.2, 2.4, 3.6, 4.8, 6.0, 7.2];
  const teSec = teMs.map((t) => t / 1000);
  const freqMHz = 123.251;
  const deph = computeFatDephasing(teSec, freqMHz, 'ismrm-6peak');
  const W = 700;
  const F = 300; // true FF = 30%
  const r2 = 40;
  const b0Hz = 25;
  const magFrames = [];
  const phFrames = [];
  for (let e = 0; e < teSec.length; e += 1) {
    const dec = Math.exp(-r2 * teSec[e]);
    const re0 = dec * (W + F * deph.cRe[e]);
    const im0 = dec * (F * deph.cIm[e]);
    const ang = 2 * Math.PI * b0Hz * teSec[e];
    const re = re0 * Math.cos(ang) - im0 * Math.sin(ang);
    const im = re0 * Math.sin(ang) + im0 * Math.cos(ang);
    magFrames.push(Math.hypot(re, im));
    phFrames.push(Math.atan2(im, re));
  }

  const dims = [3, 3, 2];
  const magPath = join(work, 'mag.nii.gz');
  const phasePath = join(work, 'phase.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(magPath, make4dNiftiGz(magFrames, dims));
  writeFileSync(phasePath, make4dNiftiGz(phFrames, dims));

  runCli([
    magPath,
    outDir,
    '--phase',
    phasePath,
    '--echo-times',
    teMs.join(','),
    '--imaging-frequency',
    String(freqMHz),
    '--phase-sign',
    '+1',
    '--phase-units',
    'radians',
    '--report',
    reportPath,
  ]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(rep.schemaVersion === 1 && rep.app === 'dixon-fat' && rep.operation === 'analyze', 'report includes standard scanner envelope');
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['fat_fraction', 'water', 'fat', 'r2star', 'off_resonance_hz', 'explained_energy', 'valid_mask', 'metrics', 'curves', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const ffVol = readNifti4d(readFileSync(byRole.get('fat_fraction')));
  assert.deepEqual(ffVol.dims, dims);
  assert.ok(Math.abs(ffVol.data[0] - 30.0) < 0.5, `unexpected FF: ${ffVol.data[0]}`);
  const r2Vol = readNifti4d(readFileSync(byRole.get('r2star')));
  assert.ok(Math.abs(r2Vol.data[0] - 40.0) < 1.0, `unexpected R2*: ${r2Vol.data[0]}`);
  const b0Vol = readNifti4d(readFileSync(byRole.get('off_resonance_hz')));
  assert.ok(Math.abs(b0Vol.data[0] - 25.0) < 1.0, `unexpected B0: ${b0Vol.data[0]}`);
  const csvRow = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n')[1].split(',');
  assert.ok(Math.abs(Number(csvRow[5]) - 30.0) < 0.5, `CSV FF mismatch: ${csvRow[5]}`);
  console.log('dixon-fat CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
