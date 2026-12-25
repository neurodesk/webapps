// Validation check for the packaged GlioMODA portable CLI.
// Exercises self-check (including SRI24 + SynthStrip assets), negative controls (--preprocess never
// off-grid refusal), and an offline single-pass inference run on an atlas-grid phantom.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const exeIdx = process.argv.indexOf('--executable');
if (exeIdx < 0) throw new Error('usage: cli-check.mjs --executable PATH');
const executable = resolve(process.argv[exeIdx + 1]);

function run(args, timeout = 120000) {
  const res = spawnSync(executable, args, { encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024 });
  if (res.error) throw res.error;
  return res;
}

function makeSyntheticNifti(dims, spacing = [1, 1, 1]) {
  const [nx, ny, nz] = dims;
  const voxels = nx * ny * nz;
  const buf = new ArrayBuffer(352 + voxels * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 16, true);
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, spacing[0], true);
  dv.setFloat32(84, spacing[1], true);
  dv.setFloat32(88, spacing[2], true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, 2);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, spacing[0], true);
  dv.setFloat32(300, spacing[1], true);
  dv.setFloat32(320, spacing[2], true);
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
  const data = new Float32Array(buf, 352, voxels);
  const cx = nx / 2;
  const cy = ny / 2;
  const cz = nz / 2;
  for (let z = 0; z < nz; z++) {
    const dz = (z - cz) / 50;
    if (dz * dz > 1) continue;
    for (let y = 0; y < ny; y++) {
      const dy = (y - cy) / 60;
      if (dy * dy + dz * dz > 1) continue;
      for (let x = 0; x < nx; x++) {
        const dx = (x - cx) / 50;
        if (dx * dx + dy * dy + dz * dz <= 1) {
          data[x + nx * (y + ny * z)] = 400 + 200 * Math.exp(-((x - cx - 12) ** 2 + (y - cy) ** 2 + (z - cz) ** 2) / 140);
        }
      }
    }
  }
  return gzipSync(new Uint8Array(buf));
}

const work = await mkdtemp(join(tmpdir(), 'gliomoda-cli-check-'));
try {
  const sc = run(['self-check']);
  assert.equal(sc.status, 0, sc.stderr);
  const scJson = JSON.parse(sc.stdout);
  assert.equal(scJson.app, 'gliomoda');
  assert.ok(scJson.executable);
  assert.equal(scJson.models.length, 6);
  assert.equal(scJson.models.every((m) => m.present), true, 'all 6 bundled ONNX models must be present');
  assert.equal(scJson.preprocessAssets.length, 2, 'SRI24 template and SynthStrip must be checked');
  assert.equal(scJson.preprocessAssets.every((a) => a.present), true, 'SRI24 and SynthStrip assets must be bundled');

  const wrongGrid = join(work, 'wrong.nii.gz');
  await writeFile(wrongGrid, makeSyntheticNifti([32, 32, 20]));
  const wrongRes = run([wrongGrid, join(work, 'wrong-out'), '--preprocess', 'never', '--no-mirror', '--offline']);
  assert.notEqual(wrongRes.status, 0);
  assert.match(wrongRes.stderr, /240 × 240 × 155/);

  const phantom = join(work, 'phantom_t1c.nii.gz');
  const outDir = join(work, 'results');
  const reportFile = join(work, 'report.json');
  await writeFile(phantom, makeSyntheticNifti([240, 240, 155]));
  const okRes = run([phantom, outDir, '--no-mirror', '--offline', '--threads', '2', '--report', reportFile], 300000);
  assert.equal(okRes.status, 0, okRes.stderr);
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  assert.equal(report.app, 'gliomoda');
  assert.equal(report.summary.preprocessed, false);
  assert.equal(report.artifacts.length, 3);
  for (const art of report.artifacts) {
    assert.equal(existsSync(art.path), true, `missing artifact ${art.path}`);
  }
  const segRaw = gunzipSync(await readFile(report.artifacts[0].path));
  assert.equal(new DataView(segRaw.buffer, segRaw.byteOffset, 4).getInt32(0, true), 348);
  console.log('PASS gliomoda portable CLI self-check, negative controls, and offline inference');
} finally {
  await rm(work, { recursive: true, force: true });
}
