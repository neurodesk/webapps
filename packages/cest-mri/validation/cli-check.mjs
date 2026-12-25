#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { readNifti4d } from '../src/nifti-node.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable ? resolve(values.executable) : process.execPath;
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'cest-mri.js')];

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
  buf.writeFloatLE(1, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let t = 0; t < nt; t += 1) {
    for (let i = 0; i < n; i += 1) {
      buf.writeFloatLE(frameVals[t], 352 + (t * n + i) * 4);
    }
  }
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'cest-mri-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckB0Ppm - 0.2) < 0.05);

  const offsets = [-300, -5, -4, -3.5, -3, -2, -1, -0.5, 0, 0.5, 1, 2, 3, 3.5, 4, 5];
  const frameVals = offsets.map((w) => {
    if (Math.abs(w) >= 200) return 1000;
    const dw = w - 0.15;
    const water = 0.85 / (1 + (dw / 0.7) ** 2);
    const amide = 0.09 / (1 + ((dw - 3.5) / 0.8) ** 2);
    return 1000 * Math.max(0.05, 1 - water - amide);
  });

  const dims = [3, 3, 2];
  const cestPath = join(work, 'cest.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(cestPath, make4dNiftiGz(frameVals, dims));

  // Leading negative offset in --offsets-ppm tests negative-value flag normalization
  runCli([
    cestPath,
    outDir,
    '--offsets-ppm',
    offsets.join(','),
    '--b0-method',
    'smoothing_spline',
    '--smoothing-param',
    '1',
    '--target-offset-ppm',
    '3.5',
    '--report',
    reportPath,
  ]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(rep.schemaVersion === 1 && rep.app === 'cest-mri' && rep.operation === 'analyze', 'report includes standard scanner envelope');
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['mtr_asym_pct', 'mtr_rex_pct', 'b0_ppm', 'm0', 'z_target', 'metrics', 'spectra', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const b0Vol = readNifti4d(readFileSync(byRole.get('b0_ppm')));
  assert.deepEqual(b0Vol.dims, dims);
  assert.ok(Math.abs(b0Vol.data[0] - 0.15) < 0.05, `unexpected B0: ${b0Vol.data[0]}`);
  const asymVol = readNifti4d(readFileSync(byRole.get('mtr_asym_pct')));
  assert.ok(Math.abs(asymVol.data[0] - 9.0) < 1.0, `unexpected MTRasym: ${asymVol.data[0]}`);
  const csvRow = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n')[1].split(',');
  assert.equal(csvRow[0], '"Whole Mask"', `CSV region label mismatch: ${csvRow[0]}`);
  assert.ok(Math.abs(Number(csvRow[4]) - 0.15) < 0.05, `CSV B0 mismatch: ${csvRow[4]}`);
  assert.ok(Math.abs(Number(csvRow[7]) - 9.0) < 1.0, `CSV MTRasym mismatch: ${csvRow[7]}`);
  console.log('cest-mri CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
