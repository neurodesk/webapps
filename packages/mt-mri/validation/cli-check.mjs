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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'mt-mri.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function make3dNiftiGz(val, [nx, ny, nz]) {
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n * 4);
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
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let i = 0; i < n; i += 1) buf.writeFloatLE(val, 352 + i * 4);
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'mt-mri-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckMtrPct - 40) < 1e-4);

  const dims = [4, 4, 2];
  const mtwPath = join(work, 'mtw.nii.gz');
  const pdwPath = join(work, 'pdw.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(mtwPath, make3dNiftiGz(650, dims));
  writeFileSync(pdwPath, make3dNiftiGz(1000, dims));

  runCli([mtwPath, pdwPath, outDir, '--mode', 'mtr', '--report', reportPath]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(rep.schemaVersion === 1 && rep.app === 'mt-mri' && rep.operation === 'analyze' && rep.ok === true, 'report has the scanner envelope');
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['mtr', 'valid_mask', 'metrics', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const mtrVol = readNifti4d(readFileSync(byRole.get('mtr')));
  assert.deepEqual(mtrVol.dims, dims);
  assert.ok(Math.abs(mtrVol.data[0] - 35) < 1e-3);
  const csvRow = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n')[1].split(',');
  assert.ok(Math.abs(Number(csvRow[5]) - 35) < 1e-3);
  const t1wPath = join(work, 't1w.nii.gz');
  writeFileSync(t1wPath, make3dNiftiGz(560, dims));
  const args = [mtwPath, pdwPath, outDir, '--t1w', t1wPath, '--report', reportPath];
  assert.throws(() => runCli(args), /--mt-flip-deg.*sidecar/);
  for (const [name, angle, tr] of [['mtw', 6, 0.028], ['pdw', 6, 0.028], ['t1w', 20, 0.018]]) {
    writeFileSync(join(work, name + '.json'), JSON.stringify({ FlipAngle: angle, RepetitionTimeExcitation: tr }));
  }
  writeFileSync(join(work, 'mtw.json'), JSON.stringify({ FlipAngle: 6, RepetitionTimeExcitation: 28, RepetitionTime: 0.028 }));
  assert.throws(() => runCli(args), /MTw TR/);
  writeFileSync(join(work, 'mtw.json'), JSON.stringify({ FlipAngle: 6, RepetitionTime: 0.028 }));
  runCli(args);
  const mtsat = JSON.parse(readFileSync(reportPath, 'utf8')).artifacts.find((a) => a.role === 'mtsat');
  assert.ok(readNifti4d(readFileSync(mtsat.path)).data[0] > 0);
  console.log('mt-mri CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
