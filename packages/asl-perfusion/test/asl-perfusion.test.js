import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { analyzeAslPerfusion, bloodFlowFactor } from '../src/index.js';
import { readNifti4d } from '../src/nifti-node.js';

const CLI = fileURLToPath(new URL('../bin/asl-perfusion.js', import.meta.url));

function make3dNiftiGz(dims, values) {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const buf = Buffer.alloc(352 + n * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(3, 80);
  buf.writeFloatLE(3, 84);
  buf.writeFloatLE(5, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(3, 280);
  buf.writeFloatLE(3, 300);
  buf.writeFloatLE(5, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < n; i += 1) buf.writeFloatLE(values[i], 352 + i * 4);
  return gzipSync(buf);
}

test('analyzeAslPerfusion computes exact single-delay pCASL CBF and applies M0 floor', () => {
  const dims = [2, 2, 1];
  const control = new Float32Array([1010, 1020, 995, 1010]);
  const label = new Float32Array([1000, 1000, 1000, 1000]);
  const m0 = new Float32Array([1000, 1000, 1000, 50]);
  const res = analyzeAslPerfusion({
    controlData: control,
    labelData: label,
    m0Data: m0,
    dims,
    voxelVolumeMm3: 45,
    delay: 1500,
    duration: 1600,
    bloodT1: 1650,
    efficiency: 0.72,
    partition: 0.9,
    floor: 100,
  });
  const f = bloodFlowFactor({ delay: 1500, duration: 1600, bloodT1: 1650, efficiency: 0.72, partition: 0.9 });
  assert.equal(res.summary.validVoxels, 3);
  assert.equal(res.summary.excludedVoxels, 1);
  assert.equal(res.summary.negativeVoxels, 1);
  assert.ok(Math.abs(res.maps.cbf[0] - f * 0.01) < 1e-3);
  assert.ok(res.maps.cbf[2] < 0);
  assert.equal(res.maps.valid[3], 0);
  assert.equal(res.warnings.length, 0);

  // Timings in seconds and swapped control/label emit clear warnings
  const badRes = analyzeAslPerfusion({
    controlData: label,
    labelData: control,
    m0Data: m0,
    dims,
    delay: 1.5,
    duration: 1.6,
    bloodT1: 1650,
    efficiency: 0.72,
    partition: 0.9,
    floor: 100,
  });
  assert.ok(badRes.warnings.some((w) => /seconds.*milliseconds/i.test(w)));
  assert.ok(badRes.warnings.some((w) => /exchanged/i.test(w)));
});

test('asl-perfusion CLI writes cbf, valid, metrics CSV and --report JSON', async () => {
  const work = await mkdtemp(join(tmpdir(), 'asl-perfusion-test-'));
  try {
    const dims = [2, 2, 2];
    const n = 8;
    const ctrlPath = join(work, 'control.nii.gz');
    const lblPath = join(work, 'label.nii.gz');
    const m0Path = join(work, 'm0.nii.gz');
    await Promise.all([
      writeFile(ctrlPath, make3dNiftiGz(dims, new Float32Array(n).fill(1012))),
      writeFile(lblPath, make3dNiftiGz(dims, new Float32Array(n).fill(1000))),
      writeFile(m0Path, make3dNiftiGz(dims, new Float32Array(n).fill(1500))),
    ]);
    const outDir = join(work, 'out');
    const repPath = join(work, 'report.json');
    execFileSync(process.execPath, [CLI, ctrlPath, lblPath, m0Path, outDir, '--floor', '100', '--report', repPath], { encoding: 'utf8' });
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    assert.equal(rep.summary.valid_voxels, n);
    const cbfArt = rep.artifacts.find((a) => a.role === 'cbf');
    const cbfVol = readNifti4d(await readFile(cbfArt.path));
    const expected = bloodFlowFactor() * (12 / 1500);
    assert.ok(Math.abs(cbfVol.data[0] - expected) < 0.05);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
