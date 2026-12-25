import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { analyzeT2Mapping } from '../src/index.js';
import { readNifti4d } from '../src/nifti-node.js';

const CLI = fileURLToPath(new URL('../bin/t2-mapping.js', import.meta.url));

function make4dNiftiGz(dims, frames, data) {
  const [nx, ny, nz] = dims;
  const buf = Buffer.alloc(352 + nx * ny * nz * frames * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(4, 40);
  buf.writeInt16LE(nx, 42);
  buf.writeInt16LE(ny, 44);
  buf.writeInt16LE(nz, 46);
  buf.writeInt16LE(frames, 48);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(1.5, 80);
  buf.writeFloatLE(1.5, 84);
  buf.writeFloatLE(3, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1.5, 280);
  buf.writeFloatLE(1.5, 300);
  buf.writeFloatLE(3, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < data.length; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

test('analyzeT2Mapping recovers exact synthetic T2, S0, and fit R2 and excludes sub-floor voxels', () => {
  const dims = [3, 2, 1];
  const n = 6;
  const tes = [15, 30, 45, 60, 75];
  const data = new Float32Array(n * tes.length);
  for (let k = 0; k < tes.length; k += 1) {
    // Voxels 0..3: clean exponential T2=85 ms, S0=1200; voxel 4: below floor; voxel 5: increasing (non-decay)
    for (let i = 0; i < 4; i += 1) data[k * n + i] = 1200 * Math.exp(-tes[k] / 85);
    data[k * n + 4] = 5;
    data[k * n + 5] = 100 + k * 20;
  }
  const res = analyzeT2Mapping({ data, dims, frames: tes.length, timesMs: tes, floor: 10, minR2: 0.99 });
  assert.equal(res.summary.validVoxels, 4);
  assert.equal(res.summary.excludedVoxels, 2);
  assert.ok(Math.abs(res.maps.t2[0] - 85) < 0.05);
  assert.ok(Math.abs(res.maps.s0[0] - 1200) < 1);
  assert.ok(res.maps.fit[0] > 0.9999);
  assert.equal(res.maps.valid[4], 0);
  assert.equal(res.maps.valid[5], 0);
  assert.equal(res.warnings.length, 0);

  // Unbounded T2 (> 10x last TE) is excluded and reported alongside median/IQR; echo times in seconds warn
  const dataUnbounded = new Float32Array(3 * tes.length);
  for (let k = 0; k < tes.length; k += 1) {
    dataUnbounded[k * 3 + 0] = 1000 * Math.exp(-tes[k] / 60);
    dataUnbounded[k * 3 + 1] = 1000 * Math.exp(-tes[k] / 80);
    dataUnbounded[k * 3 + 2] = 1000 * Math.exp(-tes[k] / 50000);
  }
  const unboundedRes = analyzeT2Mapping({ data: dataUnbounded, dims: [3, 1, 1], frames: tes.length, timesMs: tes, floor: 0, minR2: 0 });
  assert.equal(unboundedRes.summary.validVoxels, 2);
  assert.ok(unboundedRes.summary.medianT2Ms > 65 && unboundedRes.summary.medianT2Ms < 75);
  assert.ok(unboundedRes.warnings.some((w) => /unbounded/i.test(w)));

  const secRes = analyzeT2Mapping({
    data: dataUnbounded,
    dims: [3, 1, 1],
    frames: tes.length,
    timesMs: tes.map((t) => t / 1000),
    floor: 0,
    minR2: 0,
  });
  assert.ok(secRes.warnings.some((w) => /milliseconds.*seconds/i.test(w)));

  const customCeilingRes = analyzeT2Mapping({
    data: Float32Array.from([1000, 999, 998, 997]),
    dims: [1, 1, 1],
    frames: 4,
    timesMs: [10, 20, 30, 40],
    maxT2Ms: 250,
  });
  assert.ok(customCeilingRes.warnings.some((w) => /250\.0 ms/.test(w) && !/10× last echo time/.test(w)));
});

test('t2-mapping CLI reads BIDS EchoTimes sidecar, writes NIfTI maps and --report JSON', async () => {
  const work = await mkdtemp(join(tmpdir(), 't2-mapping-test-'));
  try {
    const dims = [3, 3, 2];
    const n = 18;
    const tesMs = [10, 25, 40, 55];
    const data = new Float32Array(n * tesMs.length);
    for (let k = 0; k < tesMs.length; k += 1) {
      data.fill(800 * Math.exp(-tesMs[k] / 52), k * n, (k + 1) * n);
    }
    const inPath = join(work, 'spin_echo.nii.gz');
    await writeFile(inPath, make4dNiftiGz(dims, tesMs.length, data));
    await writeFile(
      join(work, 'spin_echo.json'),
      JSON.stringify({ EchoTimes: tesMs.map((t) => t / 1000) }),
      'utf8',
    );
    const outDir = join(work, 'out');
    const repPath = join(work, 'report.json');
    execFileSync(process.execPath, [CLI, inPath, outDir, '--report', repPath], { encoding: 'utf8' });
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    assert.equal(rep.summary.valid_voxels, n);
    assert.ok(Math.abs(rep.summary.mean_t2_ms - 52) < 0.05);
    const t2Art = rep.artifacts.find((a) => a.role === 't2');
    const t2Vol = readNifti4d(await readFile(t2Art.path));
    assert.ok(Math.abs(t2Vol.data[0] - 52) < 0.05);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
