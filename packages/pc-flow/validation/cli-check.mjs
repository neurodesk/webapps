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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'pc-flow.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeSingleSlice4dNiftiGz(data, nx, ny, nt) {
  const n = nx * ny * nt;
  const buf = Buffer.alloc(352 + n * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(4, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(1, 46);
  buf.writeInt16LE(nt, 48);
  buf.writeInt16LE(1, 50);
  buf.writeInt16LE(1, 52);
  buf.writeInt16LE(1, 54);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(5, 88);
  buf.writeFloatLE(1, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(5, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let i = 0; i < n; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'pc-flow-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckMeanFlowMlMin - 480) < 1e-4);

  const nx = 20;
  const ny = 20;
  const nt = 16;
  const nPix = nx * ny;
  const phase = new Float32Array(nPix * nt);
  const mag = new Float32Array(nPix * nt).fill(500);
  const bgOffset = 4.0; // constant 4 cm/s background offset to be removed by linear bg fit
  for (let y = 8; y < 12; y += 1) {
    for (let x = 8; x < 12; x += 1) {
      for (let t = 0; t < nt; t += 1) {
        phase[t * nPix + y * nx + x] = 60.0 + bgOffset;
      }
    }
  }
  for (let i = 0; i < nPix; i += 1) {
    const x = i % nx;
    const y = Math.floor(i / nx);
    if (x >= 8 && x < 12 && y >= 8 && y < 12) continue;
    for (let t = 0; t < nt; t += 1) phase[t * nPix + i] = bgOffset;
  }

  const phasePath = join(work, 'phase.nii.gz');
  const magPath = join(work, 'mag.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(phasePath, makeSingleSlice4dNiftiGz(phase, nx, ny, nt));
  writeFileSync(magPath, makeSingleSlice4dNiftiGz(mag, nx, ny, nt));

  runCli([
    phasePath,
    outDir,
    '--magnitude',
    magPath,
    '--phase-encoding',
    'cm_s',
    '--venc',
    '100',
    '--background-order',
    'linear',
    '--rr-interval-ms',
    '1000',
    '--report',
    reportPath,
  ]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(rep.schemaVersion === 1 && rep.app === 'pc-flow' && rep.operation === 'analyze' && rep.ok === true, 'report has the scanner envelope');
  assert.match(rep.metrics.summary, /^Mean flow 1: 57\d\.\d mL\/min$/);
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['mean_velocity', 'peak_speed', 'background_offset', 'lumen_mask', 'metrics', 'waveforms', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const velVol = readNifti4d(readFileSync(byRole.get('mean_velocity')));
  assert.deepEqual(velVol.dims, [nx, ny, 1]);
  // 16 px * 1 mm^2 * 60 cm/s * 0.6 = 576 mL/min
  const csvRow = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n')[1].split(',');
  assert.ok(Math.abs(Number(csvRow[5]) - 576.0) < 1.0, `CSV mean flow mismatch: ${csvRow[5]}`);
  console.log('pc-flow CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
