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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'b1-b0-mapping.js')];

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
  buf.writeFloatLE(2, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2, 123);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let i = 0; i < data.length; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'b1-b0-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(Math.abs(sc.selfCheckB1Relative - 0.9) < 1e-3);

  const dims = [6, 6, 4];
  const n = dims[0] * dims[1] * dims[2];
  const tr1 = 20;
  const tr2 = 100;
  const nom = 60;
  const trueScale = 1.05;
  const alpha = (nom * trueScale * Math.PI) / 180;
  const ratio = (1 + (tr2 / tr1) * Math.cos(alpha)) / ((tr2 / tr1) + Math.cos(alpha));
  const data = new Float32Array(n * 2);
  data.fill(1000, 0, n);
  data.fill(1000 * ratio, n, 2 * n);

  const imgPath = join(work, 'afi.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(imgPath, make4dNiftiGz(data, [...dims, 2]));

  assert.throws(() => runCli([imgPath, outDir]), /--nominal-flip-deg/);
  assert.throws(() => runCli([imgPath, outDir, '--mode', 'b0_dual_echo']), /--delta-te-ms/);
  writeFileSync(join(work, 'afi.json'), JSON.stringify({ FlipAngle: nom, RepetitionTimeExcitation: [0.02, 0.1] }));
  runCli([imgPath, outDir, '--tr1-ms', '0', '--tr2-ms', '0', '--report', reportPath]);
  const auto = JSON.parse(readFileSync(reportPath, 'utf8'));
  const map = auto.artifacts.find((a) => a.role === 'b1_relative');
  assert.ok(Math.abs(readNifti4d(readFileSync(map.path)).data[0] - trueScale) < 1e-3);
  runCli([imgPath, outDir, '--mode', 'b1_afi', '--nominal-flip-deg', '60', '--tr1-ms', '20', '--tr2-ms', '100', '--smoothing-fwhm-mm', '0', '--report', reportPath]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(rep.schemaVersion === 1 && rep.app === 'b1-b0-mapping' && rep.operation === 'analyze', 'report includes standard scanner envelope');
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['b1_relative', 'b1_raw', 'usable_mask', 'validity_mask', 'metrics', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const b1Vol = readNifti4d(readFileSync(byRole.get('b1_relative')));
  assert.deepEqual(b1Vol.dims, dims);
  assert.ok(Math.abs(b1Vol.data[0] - trueScale) < 1e-3);
  const csvRow = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n')[1].split(',');
  assert.ok(Math.abs(Number(csvRow[5]) - trueScale) < 1e-3);
  console.log('b1-b0-mapping CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
