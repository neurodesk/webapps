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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'dsc-mri.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function make4dNiftiGz(data, [nx, ny, nz, nt]) {
  const buf = Buffer.alloc(352 + data.length * 4);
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
  buf.writeFloatLE(4, 88);
  buf.writeFloatLE(1.5, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeFloatLE(0, 116);
  buf.writeUInt8(10, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(4, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let i = 0; i < data.length; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'dsc-mri-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(sc.selfCheckValidVoxels > 0);
  assert.ok(sc.selfCheckMedianRcbv > 0);

  const nx = 6;
  const ny = 6;
  const nz = 2;
  const nt = 36;
  const trSec = 1.5;
  const teMs = 35;
  const teSec = teMs / 1000;
  const nVox = nx * ny * nz;
  const data = new Float32Array(nVox * nt);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const v = x + nx * (y + ny * z);
        const isArt = z === 0 && x === 2 && y === 2;
        const isBrain = x >= 1 && x <= nx - 2 && y >= 1 && y <= ny - 2;
        for (let t = 0; t < nt; t += 1) {
          if (!isBrain) continue;
          const time = t * trSec;
          const dtA = Math.max(0, time - 12);
          const dtT = Math.max(0, time - 14);
          const dr2 = isArt
            ? (dtA > 0 ? 45 * Math.pow(dtA / 4, 3) * Math.exp(3 * (1 - dtA / 4)) : 0)
            : (dtT > 0 ? 12 * Math.pow(dtT / 6, 3) * Math.exp(3 * (1 - dtT / 6)) : 0);
          data[t * nVox + v] = 1000 * Math.exp(-teSec * dr2);
        }
      }
    }
  }

  const inputPath = join(work, 'synth_dsc.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(inputPath, make4dNiftiGz(data, [nx, ny, nz, nt]));
  writeFileSync(
    join(work, 'synth_dsc.json'),
    JSON.stringify({ EchoTime: teMs / 1000, RepetitionTime: trSec }),
  );

  // Verify sidecar TE/TR auto-detection (no --te-ms / --tr-sec flags passed)
  runCli([
    inputPath,
    outDir,
    '--deconvolution', 'oSVD',
    '--leakage-correction', 'bsw',
    '--aif-voxel-count', '1',
    '--report', reportPath,
  ]);

  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(report.schemaVersion === 1 && report.app === 'dsc-mri' && report.operation === 'analyze', 'report includes standard scanner envelope');
  assert.ok(report.output && Array.isArray(report.files) && Array.isArray(report.artifacts));
  assert.equal(report.provenance.parameters.teMs, teMs);
  assert.equal(report.provenance.parameters.trSec, trSec);
  const byRole = new Map(report.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['rcbv', 'rcbv_norm', 'rcbf', 'mtt', 'tmax', 'ttp', 'k2', 'svd_threshold', 'aif_mask', 'valid_mask', 'metrics', 'curves', 'provenance']) {
    assert.ok(byRole.has(role), `missing artifact role ${role}`);
  }
  const rcbvVol = readNifti4d(readFileSync(byRole.get('rcbv')));
  assert.deepEqual(rcbvVol.dims, [nx, ny, nz]);
  assert.ok(report.provenance.summary.validVoxelCount > 0);
  console.log('dsc-mri CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
