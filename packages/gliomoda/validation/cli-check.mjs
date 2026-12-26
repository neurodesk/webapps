// Validation check for the packaged GlioMODA portable CLI.
// Exercises:
//   1. self-check (all 6 bundled ONNX models, SRI24 + SynthStrip assets, Greedy/BET/MindGrab runtimes)
//   2. negative controls: missing assets, corrupt asset checksum, --preprocess never off-grid refusal,
//      and explicit --sequences missing/surplus refusal
//   3. offline atlas-bypass inference on a canonical SRI24 brain-shaped phantom
//   4. offline off-grid full-head inference (oblique 2 mm resampled SRI24 full-head MRI) verifying
//      native output geometry, nonempty brain_mask, anatomical QC metrics, and qc-report.json
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const exeIdx = process.argv.indexOf('--executable');
if (exeIdx < 0) throw new Error('usage: cli-check.mjs --executable PATH');
const executable = resolve(process.argv[exeIdx + 1]);

function run(args, timeout = 180000) {
  const res = spawnSync(executable, args, { encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024 });
  if (res.error) throw res.error;
  return res;
}

const SRI24_BRAIN_ELLIPSOIDS = [
  [118.7, 130, 82, 65, 86, 54],
  [118.7, 141, 59, 68, 76, 36],
  [117.7, 165, 35, 56, 34, 28],
  [117.7, 150, 34, 23, 25, 30],
];

function writeNifti1Float32(data, dims, affine) {
  const [nx, ny, nz] = dims;
  const buf = new ArrayBuffer(352 + data.length * 4);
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
  for (let c = 0; c < 3; c++) {
    dv.setFloat32(80 + c * 4, Math.hypot(affine[0][c], affine[1][c], affine[2][c]), true);
  }
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, 2);
  dv.setInt16(254, 1, true);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      dv.setFloat32(280 + r * 16 + c * 4, affine[r][c], true);
    }
  }
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
  new Float32Array(buf, 352, data.length).set(data);
  return gzipSync(new Uint8Array(buf));
}

function makeCanonicalAtlasBrainPhantom() {
  const dims = [240, 240, 155];
  const [nx, ny, nz] = dims;
  const data = new Float32Array(nx * ny * nz);
  const affine = [
    [-1, 0, 0, 0],
    [0, -1, 0, 239],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  let idx = 0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++, idx++) {
        for (const [cx, cy, cz, rx, ry, rz] of SRI24_BRAIN_ELLIPSOIDS) {
          const dx = (x - cx) / rx;
          const dy = (y - cy) / ry;
          const dz = (z - cz) / rz;
          if (dx * dx + dy * dy + dz * dz <= 1) {
            data[idx] = 400 + 200 * Math.exp(-((x - 135) ** 2 + (y - 125) ** 2 + (z - 80) ** 2) / 140);
            break;
          }
        }
      }
    }
  }
  return writeNifti1Float32(data, dims, affine);
}

async function makeOffGridFullHeadFromTemplate(templatePath) {
  const raw = gunzipSync(await readFile(templatePath));
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nx = dv.getInt16(42, true);
  const ny = dv.getInt16(44, true);
  const nz = dv.getInt16(46, true);
  const voxOff = Math.trunc(dv.getFloat32(108, true));
  const dtype = dv.getInt16(70, true);
  const slope = dv.getFloat32(112, true) || 1;
  const inter = dv.getFloat32(112, true) ? dv.getFloat32(116, true) : 0;
  const src = new Float32Array(nx * ny * nz);
  for (let i = 0; i < src.length; i++) {
    let val;
    if (dtype === 16) val = dv.getFloat32(voxOff + i * 4, true);
    else if (dtype === 4) val = dv.getInt16(voxOff + i * 2, true);
    else if (dtype === 2) val = raw[voxOff + i];
    else throw new Error(`unexpected template datatype ${dtype}`);
    src[i] = val * slope + inter;
  }

  const outDims = [120, 120, 78];
  const [ox, oy, oz] = outDims;
  const out = new Float32Array(ox * oy * oz);
  const deg = (8 * Math.PI) / 180;
  const c = Math.cos(deg);
  const s = Math.sin(deg);
  const outAffine = [
    [2 * c, -2 * s, 0, -238 * c],
    [2 * s, 2 * c, 0, -238 * s],
    [0, 0, 2, 0],
    [0, 0, 0, 1],
  ];
  for (let k = 0; k < oz; k++) {
    for (let j = 0; j < oy; j++) {
      for (let i = 0; i < ox; i++) {
        const xRas = outAffine[0][0] * i + outAffine[0][1] * j + outAffine[0][3];
        const yRas = outAffine[1][0] * i + outAffine[1][1] * j + outAffine[1][3];
        const zRas = outAffine[2][2] * k + outAffine[2][3];
        const sx = Math.round(-xRas);
        const sy = Math.round(239 - yRas);
        const sz = Math.round(zRas);
        if (sx >= 0 && sx < nx && sy >= 0 && sy < ny && sz >= 0 && sz < nz) {
          out[i + ox * (j + oy * k)] = src[sx + nx * (sy + ny * sz)];
        }
      }
    }
  }
  return { dims: outDims, bytes: writeNifti1Float32(out, outDims, outAffine) };
}

const work = await mkdtemp(join(tmpdir(), 'gliomoda-cli-check-'));
try {
  // 1. Positive self-check (6 models, SRI24 + SynthStrip assets, Greedy/BET/MindGrab runtimes)
  const sc = run(['self-check']);
  assert.equal(sc.status, 0, sc.stderr);
  const scJson = JSON.parse(sc.stdout);
  assert.equal(scJson.ok, true, 'self-check must report ok: true');
  assert.equal(scJson.app, 'gliomoda');
  assert.ok(scJson.executable);
  assert.equal(scJson.models.length, 6);
  assert.equal(scJson.models.every((m) => m.present), true, 'all 6 bundled ONNX models must be present');
  assert.equal(scJson.preprocessAssets.length, 2, 'SRI24 template and SynthStrip must be checked');
  assert.equal(scJson.preprocessAssets.every((a) => a.present), true, 'SRI24 and SynthStrip assets must be bundled');
  assert.deepEqual(
    scJson.preprocessRuntimes.map((r) => [r.id, r.present]),
    [['greedy', true], ['bet', true], ['mindgrab', true]],
    'Greedy, BET and MindGrab runtimes must all verify cleanly',
  );

  // 2. Negative controls: missing assets, corrupt asset checksum, --preprocess never, --sequences mismatch
  const emptyCache = join(work, 'empty-cache');
  await mkdir(emptyCache, { recursive: true });
  const missingSc = run(['self-check', '--cache-dir', emptyCache]);
  assert.notEqual(missingSc.status, 0, 'self-check must exit non-zero when bundled assets are missing');
  assert.equal(JSON.parse(missingSc.stdout).ok, false);

  const corruptCache = join(work, 'corrupt-cache');
  await mkdir(corruptCache, { recursive: true });
  for (const name of await readdir(scJson.cacheDir)) {
    await copyFile(join(scJson.cacheDir, name), join(corruptCache, name));
  }
  const corruptTarget = join(corruptCache, 'atlastImage.nii.gz');
  const tplBytes = await readFile(corruptTarget);
  tplBytes[tplBytes.length - 1] ^= 0xff;
  await writeFile(corruptTarget, tplBytes);
  const corruptSc = run(['self-check', '--cache-dir', corruptCache]);
  assert.notEqual(corruptSc.status, 0, 'self-check must exit non-zero when an asset checksum is corrupt');
  const corruptScJson = JSON.parse(corruptSc.stdout);
  assert.equal(corruptScJson.ok, false);
  const badAsset = corruptScJson.preprocessAssets.find((a) => a.filename === 'atlastImage.nii.gz');
  assert.equal(badAsset?.present, false);
  assert.match(badAsset?.error ?? '', /checksum/i);

  // Negative controls on an extracted portable archive: missing mindgrab-worker.js and corrupt brainchop-mindgrab.js glue
  const archiveRoot = dirname(executable);
  const workerRel = join('app', 'node_modules', '@neurodesk', 'node-drivers', 'src', 'mindgrab-worker.js');
  const glueRel = join('app', 'node_modules', '@brainchop', 'core', 'dist', 'brainchop-mindgrab.js');
  if (existsSync(join(archiveRoot, workerRel)) && existsSync(join(archiveRoot, glueRel))) {
    const brokenArchive = join(work, 'broken-mindgrab-archive');
    await mkdir(brokenArchive, { recursive: true });
    for (const entry of await readdir(archiveRoot, { withFileTypes: true })) {
      const src = join(archiveRoot, entry.name);
      const dst = join(brokenArchive, entry.name);
      if (entry.name === 'models' || entry.name === 'runtime') {
        await symlink(src, dst, process.platform === 'win32' && entry.isDirectory() ? 'junction' : undefined);
      } else {
        await cp(src, dst, { recursive: true });
      }
    }
    const brokenExe = join(brokenArchive, basename(executable));
    const runBroken = (args) => {
      const res = spawnSync(brokenExe, args, { encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
      if (res.error) throw res.error;
      return res;
    };

    const savedWorker = await readFile(join(brokenArchive, workerRel));
    await rm(join(brokenArchive, workerRel));
    const missingWorkerSc = runBroken(['self-check', '--cache-dir', scJson.cacheDir]);
    assert.notEqual(missingWorkerSc.status, 0, 'self-check must exit non-zero when mindgrab-worker.js is missing');
    const missingWorkerJson = JSON.parse(missingWorkerSc.stdout);
    assert.equal(missingWorkerJson.ok, false);
    assert.equal(missingWorkerJson.preprocessRuntimes.find((r) => r.id === 'mindgrab')?.present, false);

    await writeFile(join(brokenArchive, workerRel), savedWorker);
    await writeFile(join(brokenArchive, glueRel), 'export default async function () { throw new Error("corrupt mindgrab glue"); }\n');
    const corruptGlueSc = runBroken(['self-check', '--cache-dir', scJson.cacheDir]);
    assert.notEqual(corruptGlueSc.status, 0, 'self-check must exit non-zero when brainchop-mindgrab.js glue is corrupt');
    const corruptGlueJson = JSON.parse(corruptGlueSc.stdout);
    assert.equal(corruptGlueJson.ok, false);
    assert.equal(corruptGlueJson.preprocessRuntimes.find((r) => r.id === 'mindgrab')?.present, false);
  }

  const wrongGrid = join(work, 'wrong.nii.gz');
  await writeFile(wrongGrid, writeNifti1Float32(new Float32Array(32 * 32 * 20).fill(10), [32, 32, 20], [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]));
  const wrongRes = run([wrongGrid, join(work, 'wrong-out'), '--preprocess', 'never', '--no-mirror', '--offline']);
  assert.notEqual(wrongRes.status, 0);
  assert.match(wrongRes.stderr, /240 × 240 × 155/);

  const seqFail = run([wrongGrid, join(work, 'seq-out'), '--sequences', 't1c-t2f', '--no-mirror', '--offline']);
  assert.notEqual(seqFail.status, 0);
  assert.match(seqFail.stderr, /missing: t2f/);

  // 3. Offline atlas-bypass positive run (canonical SRI24 brain phantom)
  const phantom = join(work, 'phantom_t1c.nii.gz');
  const outDir = join(work, 'results');
  const reportFile = join(work, 'report.json');
  await writeFile(phantom, makeCanonicalAtlasBrainPhantom());
  const threads = String(Math.max(2, Math.min(4, availableParallelism())));
  const okRes = run([phantom, outDir, '--sequences', 't1c', '--no-mirror', '--offline', '--threads', threads, '--report', reportFile], 600000);
  assert.equal(okRes.status, 0, okRes.stderr);
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  assert.equal(report.app, 'gliomoda');
  assert.equal(report.summary.preprocessed, false);
  assert.equal(report.summary.model, 't1c');
  assert.deepEqual(report.summary.sequences, ['t1c']);
  assert.deepEqual(report.summary.warnings, []);
  assert.ok(Array.isArray(report.summary.notices) && report.summary.notices.length === 1);
  assert.ok(!report.summary.notices[0].includes('Check the brain mask.'));
  assert.match(okRes.stdout, /Notice: Only tissue inside the extracted brain is analysed\./);
  assert.equal(report.artifacts.length, 3);
  for (const art of report.artifacts) {
    assert.equal(existsSync(art.path), true, `missing artifact ${art.path}`);
  }
  const segRaw = gunzipSync(await readFile(report.artifacts[0].path));
  assert.equal(new DataView(segRaw.buffer, segRaw.byteOffset, 4).getInt32(0, true), 348);

  // 4. Offline off-grid full-head positive run (oblique 2 mm full-head human MRI from bundled SRI24)
  const fullHead = await makeOffGridFullHeadFromTemplate(join(scJson.cacheDir, 'atlastImage.nii.gz'));
  const nativePath = join(work, 'native_oblique_head_t1c.nii.gz');
  const nativeOutDir = join(work, 'native-results');
  const nativeReportFile = join(work, 'native-report.json');
  await writeFile(nativePath, fullHead.bytes);
  const corruptRun = run([nativePath, join(work, 'corrupt-out'), '--no-mirror', '--offline', '--cache-dir', corruptCache, '--threads', threads], 300000);
  assert.notEqual(corruptRun.status, 0, 'offline run must fail when SRI24 template is corrupt');

  const nativeRes = run([nativePath, nativeOutDir, '--no-mirror', '--offline', '--threads', threads, '--report', nativeReportFile], 900000);
  assert.equal(nativeRes.status, 0, nativeRes.stderr);
  const nativeReport = JSON.parse(await readFile(nativeReportFile, 'utf8'));
  assert.equal(nativeReport.summary.preprocessed, true);
  assert.equal(nativeReport.summary.output_grid, 'native');
  assert.equal(nativeReport.summary.skull_strip_method, 'synthstrip');
  assert.equal(nativeReport.summary.model, 't1c');
  assert.deepEqual(nativeReport.summary.sequences, ['t1c']);
  assert.deepEqual(nativeReport.summary.warnings, []);
  assert.ok(Array.isArray(nativeReport.summary.notices) && nativeReport.summary.notices.length === 1);
  assert.ok(nativeReport.summary.notices[0].includes('Check the brain mask.'));
  assert.match(nativeRes.stdout, /Notice: Only tissue inside the extracted brain is analysed\..*Check the brain mask\./);
  assert.ok(nativeReport.summary.brain_volume_ml >= 900 && nativeReport.summary.brain_volume_ml <= 2200, `unexpected brain volume ${nativeReport.summary.brain_volume_ml}`);
  assert.ok(nativeReport.summary.registration.sri24_brain_dice >= 0.85, `low sri24_brain_dice ${nativeReport.summary.registration.sri24_brain_dice}`);
  assert.equal(nativeReport.artifacts.length, 4);
  const nativeSegArt = nativeReport.artifacts.find((a) => a.role === 'segmentation');
  const brainMaskArt = nativeReport.artifacts.find((a) => a.role === 'brain_mask');
  const qcArt = nativeReport.artifacts.find((a) => a.role === 'qc-report');
  assert.ok(nativeSegArt && brainMaskArt && qcArt);
  for (const art of [nativeSegArt, brainMaskArt]) {
    const raw = gunzipSync(await readFile(art.path));
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    assert.deepEqual([dv.getInt16(42, true), dv.getInt16(44, true), dv.getInt16(46, true)], fullHead.dims);
  }
  const brainRaw = gunzipSync(await readFile(brainMaskArt.path));
  let nonzeroBrain = 0;
  for (let i = 352; i < brainRaw.length; i++) if (brainRaw[i] > 0) nonzeroBrain++;
  assert.ok(nonzeroBrain > 50000, `expected nonempty native brain mask, got ${nonzeroBrain} voxels`);
  console.log('PASS gliomoda portable CLI self-check, negative controls, atlas bypass, and off-grid full-head inference');
} finally {
  await rm(work, { recursive: true, force: true });
}
