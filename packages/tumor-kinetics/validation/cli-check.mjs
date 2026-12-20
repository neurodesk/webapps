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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'tumor-kinetics.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeSphereNiftiGz([nx, ny, nz], radius) {
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(1, 50);
  buf.writeInt16LE(1, 52);
  buf.writeInt16LE(1, 54);
  buf.writeInt16LE(2, 70);
  buf.writeInt16LE(8, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(1, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  const cz = (nz - 1) / 2;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        if ((x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2 <= radius * radius) {
          buf[352 + z * nx * ny + y * nx + x] = 1;
        }
      }
    }
  }
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'tumor-kinetics-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.equal(sc.selfCheckFinalRecist, 'PD');

  const dims = [24, 24, 24];
  const m1 = join(work, 'v1.nii.gz');
  const m2 = join(work, 'v2.nii.gz');
  const m3 = join(work, 'v3.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(m1, makeSphereNiftiGz(dims, 6));
  writeFileSync(m2, makeSphereNiftiGz(dims, 7.5));
  writeFileSync(m3, makeSphereNiftiGz(dims, 9));

  runCli([m1, m2, m3, outDir, '--timepoints', '0,60,120', '--target-labels', '1', '--report', reportPath]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['change_map', 'metrics', 'visits', 'compartments', 'kinetics', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const cm = readNifti4d(readFileSync(byRole.get('change_map')));
  assert.deepEqual(cm.dims, dims);
  const metricsText = readFileSync(byRole.get('metrics'), 'utf8');
  assert.ok(metricsText.includes('recist_1d_final,PD,category'), 'missing RECIST PD in metrics.csv');
  const sgrLine = metricsText.split('\n').find((l) => l.startsWith('endpoint_sgr_pct_per_day,'));
  assert.ok(sgrLine && Number(sgrLine.split(',')[1]) > 0, `unexpected SGR: ${sgrLine}`);
  console.log('tumor-kinetics CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
