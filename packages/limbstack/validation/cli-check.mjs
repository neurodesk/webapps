import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNiftiBuffer, writeNiftiBuffer } from '../src/nifti.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exeIdx = process.argv.indexOf('--executable');
const binary = exeIdx >= 0 ? process.argv[exeIdx + 1] : process.argv[2];
const command = binary ? resolve(binary) : process.execPath;
const prefix = binary ? [] : [join(pkgRoot, 'bin', 'limbstack.js')];

function runCli(args, opts = {}) {
  return execFileSync(command, [...prefix, ...args], opts);
}

function makeSlab(nx, ny, nz, z0, gain) {
  const data = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const dx = i - nx / 2;
        const dy = j - ny / 2;
        if (dx * dx + dy * dy <= (nx * 0.35) ** 2) {
          data[k * nx * ny + j * nx + i] = gain * (300 + (i + j + k) * 4);
        }
      }
    }
  }
  const affine = [
    1, 0, 0, -nx / 2,
    0, 1, 0, -ny / 2,
    0, 0, 4, z0,
    0, 0, 0, 1,
  ];
  return writeNiftiBuffer({ dims: [nx, ny, nz], affine, data, datatype: 'float32', compress: true });
}

const workDir = mkdtempSync(join(tmpdir(), 'limbstack-cli-check-'));
try {
  // 1. self-check
  const checkOut = runCli(['self-check'], { encoding: 'utf8' });
  const check = JSON.parse(checkOut);
  assert.equal(check.ok, true);
  assert.equal(check.app, 'limbstack');
  assert.ok(check.executable);

  // 2. negative controls: missing input & unsupported body-part
  let failed = false;
  try {
    runCli([join(workDir, 'missing.nii.gz'), join(workDir, 'out-fail')], { stdio: 'pipe' });
  } catch {
    failed = true;
  }
  assert.equal(failed, true, 'missing input must exit non-zero');

  // 3. Two overlapping 32x32x10 slabs sharing 4 slices -> 16 stitched slices
  const slab1Path = join(workDir, 'slab1.nii.gz');
  const slab2Path = join(workDir, 'slab2.nii.gz');
  writeFileSync(slab1Path, makeSlab(32, 32, 10, 0, 1.0));
  writeFileSync(slab2Path, makeSlab(32, 32, 10, 24, 1.1));

  let invalidBodyPartFailed = false;
  try {
    runCli([slab1Path, join(workDir, 'out-bad-bp'), '--body-part', 'torso', '--quiet'], { stdio: 'pipe' });
  } catch {
    invalidBodyPartFailed = true;
  }
  assert.equal(invalidBodyPartFailed, true, 'unsupported --body-part must exit non-zero');

  const outDir = join(workDir, 'out');
  const reportPath = join(workDir, 'report.json');
  runCli(
    [slab1Path, outDir, '--slab2', slab2Path, '--body-part', 'leg', '--blend-mode', 'linear', '--report', reportPath, '--quiet'],
    { stdio: 'pipe' },
  );

  assert.equal(existsSync(join(outDir, 'fse-stitched.nii.gz')), true);
  assert.equal(existsSync(join(outDir, 'body-mask.nii.gz')), true);
  assert.equal(existsSync(join(outDir, 'qc-report.json')), true);
  assert.equal(existsSync(reportPath), true);

  const stitched = parseNiftiBuffer(readFileSync(join(outDir, 'fse-stitched.nii.gz')));
  assert.deepEqual(stitched.dims, [32, 32, 16]);
  const mask = parseNiftiBuffer(readFileSync(join(outDir, 'body-mask.nii.gz')));
  assert.deepEqual(mask.dims, [32, 32, 16]);
  assert.ok(mask.data.some((v) => v > 0.5), 'body mask must have foreground voxels');

  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.app, 'limbstack');
  assert.ok(report.artifacts.some((a) => a.role === 'fse-stitched'));
  assert.ok(report.artifacts.some((a) => a.role === 'body-mask'));

  // 4. thigh body-part support
  const thighOutDir = join(workDir, 'out-thigh');
  runCli(
    [slab1Path, thighOutDir, '--slab2', slab2Path, '--body-part', 'thigh', '--blend-mode', 'linear', '--quiet'],
    { stdio: 'pipe' },
  );
  const thighSummary = JSON.parse(readFileSync(join(thighOutDir, 'qc-report.json'), 'utf8'));
  assert.equal(thighSummary.bodyPart, 'thigh');
  assert.deepEqual(thighSummary.fseStitched.dims, [32, 32, 16]);
  console.log('limbstack cli-check passed');
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
