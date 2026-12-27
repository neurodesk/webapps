// Validation check for the packaged OpenADS portable CLI.
// Exercises self-check, negative controls, and offline MNI152 reporting (all JHU-ICBM atlases,
// 29 RF ONNX classifiers, exact TreeSHAP, StrokeView cohort projection, and --report JSON).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const exeIdx = process.argv.indexOf('--executable');
if (exeIdx < 0) throw new Error('usage: cli-check.mjs --executable PATH');
const executable = resolve(process.argv[exeIdx + 1]);

function run(args, timeout = 120000) {
  const res = spawnSync(executable, args, { encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024 });
  if (res.error) throw res.error;
  return res;
}

const EXPECTED_NOTICE =
  'Healthy brains can show false stroke detections, and small, brainstem or skull-base lesions can be missed. Check the masks against the original images. An empty mask does not exclude acute stroke. Research use only, not for diagnosis.';

function makeSyntheticMniLesion({ empty = false } = {}) {
  const [nx, ny, nz] = [182, 218, 182];
  const voxels = nx * ny * nz;
  const buf = new ArrayBuffer(352 + voxels);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 2, true);
  dv.setInt16(72, 8, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 1, true);
  dv.setFloat32(84, 1, true);
  dv.setFloat32(88, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, 2);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, -1, true);
  dv.setFloat32(292, 90, true);
  dv.setFloat32(300, 1, true);
  dv.setFloat32(308, -126, true);
  dv.setFloat32(320, 1, true);
  dv.setFloat32(324, -72, true);
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
  const data = new Uint8Array(buf, 352, voxels);
  if (!empty) {
    // Left MCA territory sphere inside MNI152 182x218x182
    for (let z = 75; z < 95; z++) {
      for (let y = 105; y < 130; y++) {
        for (let x = 115; x < 135; x++) {
          if ((x - 125) ** 2 + (y - 117) ** 2 + (z - 85) ** 2 <= 100) {
            data[x + nx * (y + ny * z)] = 1;
          }
        }
      }
    }
  }
  return gzipSync(new Uint8Array(buf));
}

function makeTinyNifti(fillVal) {
  const [nx, ny, nz] = [4, 4, 4];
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
  dv.setFloat32(80, 1, true);
  dv.setFloat32(84, 1, true);
  dv.setFloat32(88, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, 2);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 1, true);
  dv.setFloat32(300, 1, true);
  dv.setFloat32(320, 1, true);
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
  new Float32Array(buf, 352, voxels).fill(fillVal);
  return gzipSync(new Uint8Array(buf));
}

const work = await mkdtemp(join(tmpdir(), 'openads-cli-check-'));
try {
  const sc = run(['self-check']);
  assert.equal(sc.status, 0, sc.stderr);
  const scJson = JSON.parse(sc.stdout);
  assert.equal(scJson.app, 'openads');
  assert.ok(scJson.executable);
  assert.equal(scJson.assetsPresent, scJson.assetsTotal, 'all bundled OpenADS assets must be present');

  const badRes = run([join(work, 'missing.nii.gz'), join(work, 'bad-out'), '--offline']);
  assert.notEqual(badRes.status, 0);

  // Separate DWI + b0 without a known b-value or sidecar must refuse clearly before processing.
  const noBvalDwi = join(work, 'nobval_dwi.nii.gz');
  const noBvalB0 = join(work, 'nobval_b0.nii.gz');
  await writeFile(noBvalDwi, makeTinyNifti(200));
  await writeFile(noBvalB0, makeTinyNifti(800));
  const missingBRes = run([noBvalDwi, join(work, 'missing-b-out'), '--b0', noBvalB0, '--offline']);
  assert.notEqual(missingBRes.status, 0);
  assert.match(missingBRes.stderr, /--b-value/);

  // Multi-value low-b JSON sidecar for a 3D b0 must be refused cleanly rather than silently becoming 0.
  const badLowJson = join(work, 'low.json');
  await writeFile(badLowJson, '{"DiffusionBValues":[50,100]}');
  const badLowRes = run([noBvalDwi, join(work, 'bad-low-out'), '--b0', noBvalB0, '--b-value', '800', '--b0-json', badLowJson, '--offline']);
  assert.notEqual(badLowRes.status, 0);
  assert.match(badLowRes.stderr, /2 b-values/i);

  const maskFile = join(work, 'synthetic_lesion_MNI152.nii.gz');
  const outDir = join(work, 'results');
  const reportFile = join(work, 'report.json');
  await writeFile(maskFile, makeSyntheticMniLesion());
  const okRes = run([outDir, '--mask', maskFile, '--offline', '--threads', '2', '--report', reportFile], 240000);
  assert.equal(okRes.status, 0, okRes.stderr);
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  assert.equal(report.app, 'openads');
  assert.ok(report.summary.lesion_mni_ml > 1);
  assert.deepEqual(report.summary.notices, [EXPECTED_NOTICE]);
  assert.ok(okRes.stdout.includes(`Notice: ${EXPECTED_NOTICE}`));
  assert.ok(report.artifacts.length >= 4);
  for (const art of report.artifacts) {
    assert.equal(existsSync(art.path), true, `missing artifact ${art.path}`);
  }
  const reportTxtArt = report.artifacts.find((a) => a.role === 'radiological_report');
  const reportTxt = await readFile(reportTxtArt.path, 'utf8');
  assert.ok(!reportTxt.includes('[object Object]'), 'radiological report must not contain [object Object]');
  assert.ok(reportTxt.includes('Automatic Radiological Report'));
  assert.ok(reportTxt.includes(EXPECTED_NOTICE));

  // Empty lesion mask run must also carry the full notice and clean text report.
  const emptyMaskFile = join(work, 'empty_lesion_MNI152.nii.gz');
  const emptyOutDir = join(work, 'empty-results');
  const emptyReportFile = join(work, 'empty-report.json');
  await writeFile(emptyMaskFile, makeSyntheticMniLesion({ empty: true }));
  const emptyRes = run([emptyOutDir, '--mask', emptyMaskFile, '--no-shap', '--offline', '--threads', '2', '--report', emptyReportFile], 240000);
  assert.equal(emptyRes.status, 0, emptyRes.stderr);
  const emptyReport = JSON.parse(await readFile(emptyReportFile, 'utf8'));
  assert.equal(emptyReport.summary.lesion_mni_ml, 0);
  assert.deepEqual(emptyReport.summary.notices, [EXPECTED_NOTICE]);
  assert.ok(emptyRes.stdout.includes(`Notice: ${EXPECTED_NOTICE}`));
  const emptyTxt = await readFile(emptyReport.artifacts.find((a) => a.role === 'radiological_report').path, 'utf8');
  assert.ok(!emptyTxt.includes('[object Object]'));
  assert.ok(emptyTxt.includes(EXPECTED_NOTICE));
  console.log('PASS openads portable CLI self-check, negative controls, and offline reporting pipeline');
} finally {
  await rm(work, { recursive: true, force: true });
}
