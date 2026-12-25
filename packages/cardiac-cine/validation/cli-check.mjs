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
const prefix = values.executable ? [] : [join(pkgRoot, 'bin', 'cardiac-cine.js')];

function runCli(args) {
  return execFileSync(command, [...prefix, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function make4dNiftiGz(data, [nx, ny, nz, nt], isUint16 = false) {
  const n = nx * ny * nz * nt;
  const bytesPer = isUint16 ? 2 : 4;
  const buf = Buffer.alloc(352 + n * bytesPer);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(4, 40);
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
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(8, 88);
  buf.writeFloatLE(0.05, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeUInt8(2 | 8, 123); // mm + seconds
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(8, 320);
  buf.write('n+1\u0000', 344, 'latin1');
  for (let i = 0; i < n; i += 1) {
    if (isUint16) buf.writeUInt16LE(data[i], 352 + i * 2);
    else buf.writeFloatLE(data[i], 352 + i * 4);
  }
  return gzipSync(buf);
}

const work = mkdtempSync(join(tmpdir(), 'cardiac-cine-cli-'));
try {
  const sc = JSON.parse(runCli(['self-check']));
  assert.equal(sc.ok, true);
  assert.ok(sc.selfCheckEfPct > 45 && sc.selfCheckEfPct < 65);

  const nx = 24;
  const ny = 24;
  const nz = 4;
  const nt = 2;
  const nSlice = nx * ny;
  const nVol = nSlice * nz;
  const cine = new Float32Array(nVol * nt).fill(500);
  const mask = new Uint16Array(nVol * nt);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  for (let t = 0; t < nt; t += 1) {
    const rEndo = t === 0 ? 6 : 4;
    const rEpi = t === 0 ? 9 : 8;
    for (let z = 0; z < nz; z += 1) {
      const off = t * nVol + z * nSlice;
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          const r = Math.hypot(x - cx, y - cy);
          if (r <= rEndo) mask[off + y * nx + x] = 300;
          else if (r <= rEpi) mask[off + y * nx + x] = 301;
        }
      }
    }
  }

  const cinePath = join(work, 'cine.nii.gz');
  const maskPath = join(work, 'mask.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  writeFileSync(cinePath, make4dNiftiGz(cine, [nx, ny, nz, nt], false));
  writeFileSync(maskPath, make4dNiftiGz(mask, [nx, ny, nz, nt], true));

  // Use custom labels 300/301 to verify uint16 label preservation in ed_segmentation
  runCli([
    cinePath,
    maskPath,
    outDir,
    '--label-convention',
    'custom',
    '--lv-label',
    '300',
    '--myo-label',
    '301',
    '--rv-label',
    '0',
    '--heart-rate-bpm',
    '60',
    '--report',
    reportPath,
  ]);

  const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.ok(rep.schemaVersion === 1 && rep.app === 'cardiac-cine' && rep.operation === 'analyze' && rep.ok === true, 'report has the scanner envelope');
  const byRole = new Map(rep.artifacts.map((a) => [a.role, a.path]));
  for (const role of ['ed_segmentation', 'wall_thickness_ed', 'wall_thickness_es', 'metrics', 'slices', 'sectors', 'time_volume', 'provenance']) {
    assert.ok(byRole.has(role), `missing ${role}`);
  }
  const edSegVol = readNifti4d(readFileSync(byRole.get('ed_segmentation')), { asFloat64: true });
  assert.deepEqual(edSegVol.dims, [nx, ny, nz]);
  const uniq = new Set(Array.from(edSegVol.data));
  assert.ok(uniq.has(300) && uniq.has(301), `expected uint16 labels 300 & 301 preserved, got ${[...uniq].join(',')}`);
  const metricsLines = readFileSync(byRole.get('metrics'), 'utf8').trim().split('\n');
  const efRow = metricsLines.find((l) => l.startsWith('ef_pct,'));
  assert.ok(efRow, 'missing ef_pct row');
  const efVal = Number(efRow.split(',')[1]);
  assert.ok(efVal > 45 && efVal < 65, `unexpected EF in CSV: ${efVal}`);
  console.log('cardiac-cine CLI validation passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
