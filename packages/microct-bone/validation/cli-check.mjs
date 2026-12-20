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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'microct-bone.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeSlabNiftiGz([nx, ny, nz], thickZ, spacingMm = 0.02) {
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
  buf.writeFloatLE(spacingMm, 80);
  buf.writeFloatLE(spacingMm, 84);
  buf.writeFloatLE(spacingMm, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(spacingMm, 280);
  buf.writeFloatLE(spacingMm, 300);
  buf.writeFloatLE(spacingMm, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  const z0 = Math.floor((nz - thickZ) / 2);
  for (let z = z0; z < z0 + thickZ; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) buf[352 + z * nx * ny + y * nx + x] = 1;
    }
  }
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'microct-bone-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckBvTvPct - 25.0) < 1e-3);

  const dims = [16, 16, 16];
  const imgPath = join(work, 'slab.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(imgPath, makeSlabNiftiGz(dims, 4, 0.02));

  runCli([imgPath, outDir, '--analysis-mode', 'trabecular', '--threshold-mode', 'auto', '--report', reportPath]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['bone_mask', 'tb_th_mm', 'tb_sp_mm', 'metrics', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const tbThVol = readNifti4d(readFileSync(byRole.get('tb_th_mm')));
  assert.deepEqual(tbThVol.dims, dims);
  const metricsLines = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n');
  const bvTvRow = metricsLines.find((l) => l.startsWith('bv_tv_pct,'));
  assert.ok(bvTvRow && Math.abs(Number(bvTvRow.split(',')[1]) - 25.0) < 1e-3, `CSV BV/TV mismatch: ${bvTvRow}`);
  const tbThRow = metricsLines.find((l) => l.startsWith('tb_th_mean_mm,'));
  assert.ok(tbThRow && Math.abs(Number(tbThRow.split(',')[1]) - 0.08) < 0.01, `CSV Tb.Th mismatch: ${tbThRow}`);
  for (const key of ['conn_d_bonej_mm_inv3', 'conn_d_odgaard_mm_inv3', 'euler_chi_raw', 'euler_chi_edge']) {
    const row = metricsLines.find((l) => l.startsWith(`${key},`));
    assert.ok(row && row.split(',')[1] !== '' && Number.isFinite(Number(row.split(',')[1])), `CSV ${key} missing or blank: ${row}`);
  }
  console.log('microct-bone CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
