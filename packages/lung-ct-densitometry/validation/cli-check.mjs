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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'lung-ct-densitometry.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function make3dNiftiGz(data, [nx, ny, nz]) {
  const buf = Buffer.alloc(352 + data.length * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(1, 50);
  buf.writeInt16LE(1, 52);
  buf.writeInt16LE(1, 54);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(1, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeFloatLE(0, 116);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let i = 0; i < data.length; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'lung-ct-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.equal(sc.selfCheckVoxels, 64);
  assert.equal(sc.selfCheckLaa950Pct, 50);

  const dims = [8, 8, 6];
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const ct = new Float32Array(n);
  const mask = new Float32Array(n);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const i = x + nx * (y + ny * z);
        const inLung = x >= 2 && x <= 5 && y >= 2 && y <= 5 && z >= 1 && z <= 4;
        if (inLung) {
          ct[i] = x <= 3 ? -960 : -750;
          mask[i] = x <= 3 ? 1 : 2;
        } else {
          ct[i] = 40;
        }
      }
    }
  }

  const ctPath = join(work, 'synth_ct.nii.gz');
  const maskPath = join(work, 'synth_mask.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(ctPath, make3dNiftiGz(ct, dims));
  writeFileSync(maskPath, make3dNiftiGz(mask, dims));

  runCli([ctPath, outDir, '--mask', maskPath, '--aeration-preset', 'custom', '--hyper-hu', '-900', '--norm-upper-hu', '-500', '--non-aerated-hu', '-100', '--report', reportPath]);

  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(report.output && Array.isArray(report.files) && Array.isArray(report.artifacts));
  const byRole = new Map(report.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['aeration_map', 'air_fraction_map', 'lung_mask', 'metrics', 'histogram', 'provenance']) {
    assert.ok(byRole.has(role), `missing artifact role ${role}`);
  }
  const aerVol = readNifti4d(readFileSync(byRole.get('aeration_map')));
  assert.deepEqual(aerVol.dims, dims);
  assert.equal(report.provenance.roiSummary.length, 3); // Whole Lung + ROI 1 + ROI 2
  assert.ok(Math.abs(report.provenance.roiSummary[0].laa950Pct - 50) < 1e-6);
  console.log('lung-ct-densitometry CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
