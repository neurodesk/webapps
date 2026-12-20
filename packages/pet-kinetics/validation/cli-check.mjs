#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { convolveExpLinear } from '../src/index.js';
import { readNifti4d } from '../src/nifti-node.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable ? resolve(values.executable) : process.execPath;
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'pet-kinetics.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeNiftiGz(data, [nx, ny, nz, nt], isUint16 = false) {
  const n = nx * ny * nz * nt;
  const bpp = isUint16 ? 2 : 4;
  const buf = Buffer.alloc(352 + n * bpp);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(nt > 1 ? 4 : 3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(nt, 48);
  buf.writeInt16LE(1, 50);
  buf.writeInt16LE(1, 52);
  buf.writeInt16LE(1, 54);
  buf.writeInt16LE(isUint16 ? 512 : 16, 70);
  buf.writeInt16LE(isUint16 ? 16 : 32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(2, 80);
  buf.writeFloatLE(2, 84);
  buf.writeFloatLE(2, 88);
  buf.writeFloatLE(1, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let i = 0; i < n; i += 1) {
    if (isUint16) buf.writeUInt16LE(data[i], 352 + i * 2);
    else buf.writeFloatLE(data[i], 352 + i * 4);
  }
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'pet-kinetics-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckBpNd - 1.5) < 0.02);

  const T = 24;
  const dtS = 150;
  const midMin = new Float64Array(T);
  const csvLines = ['start_s,duration_s'];
  for (let t = 0; t < T; t += 1) {
    csvLines.push(`${t * dtS},${dtS}`);
    midMin[t] = (t * dtS + 0.5 * dtS) / 60;
  }
  const refTac = Float64Array.from(midMin, (m) => 100 * (Math.exp(-0.04 * m) - Math.exp(-0.4 * m)));
  const r1 = 1.0;
  const k2 = 0.15;
  const trueBp = 1.8;
  const theta3 = k2 / (1 + trueBp);
  const conv = convolveExpLinear(refTac, midMin, theta3);
  const targetTac = Float64Array.from(refTac, (c, t) => r1 * c + (k2 - r1 * theta3) * conv[t]);

  const dims = [2, 2, 2];
  const N = 8;
  const labels = new Uint16Array([6, 6, 6, 6, 1, 1, 1, 1]);
  const pet = new Float32Array(T * N);
  for (let t = 0; t < T; t += 1) {
    for (let i = 0; i < N; i += 1) pet[t * N + i] = labels[i] === 6 ? refTac[t] : targetTac[t];
  }

  const petPath = join(work, 'pet.nii.gz');
  const labPath = join(work, 'labels.nii.gz');
  const timPath = join(work, 'timing.csv');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(petPath, makeNiftiGz(pet, [...dims, T], false));
  writeFileSync(labPath, makeNiftiGz(labels, [...dims, 1], true));
  writeFileSync(timPath, `${csvLines.join('\n')}\n`, 'utf8');

  runCli([petPath, labPath, timPath, outDir, '--model', 'SRTM', '--reference', '6', '--weighting', 'uniform', '--report', reportPath]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['bp_nd', 'r1', 'fit_r2', 'valid', 'metrics', 'tacs', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const bpVol = readNifti4d(readFileSync(byRole.get('bp_nd')));
  assert.deepEqual(bpVol.dims, dims);
  assert.ok(Math.abs(bpVol.data[4] - trueBp) < 0.03, `unexpected BPnd map: ${bpVol.data[4]}`);
  const targetCsv = readFileSync(byRole.get('metrics'), 'utf8')
    .trim()
    .split('\n')
    .find((l) => l.startsWith('1,'));
  assert.ok(targetCsv && Math.abs(Number(targetCsv.split(',')[5]) - trueBp) < 0.03, `CSV BPnd mismatch: ${targetCsv}`);
  console.log('pet-kinetics CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
