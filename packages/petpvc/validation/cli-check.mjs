#!/usr/bin/env node
// Release check for petpvc CLI: verifies self-check and Richardson-Lucy PSF recovery on a blurred sphere.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createGaussianConvolver } from '../src/index.js';
import { readNiftiVolume, writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/petpvc.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

const work = await mkdtemp(join(tmpdir(), 'petpvc-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const n = 20;
  const dims = [n, n, n];
  const truth = new Float64Array(n * n * n);
  for (let z = 0; z < n; z++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const r = Math.hypot(x - 10, y - 10, z - 10);
        truth[x + n * (y + n * z)] = r <= 1.8 ? 10.0 : 1.0;
      }
    }
  }
  const conv = createGaussianConvolver(dims, [2, 2, 2], [6, 6, 6]);
  const blurred = conv.blur(truth);
  const affine = [
    [2, 0, 0, -20],
    [0, 2, 0, -20],
    [0, 0, 2, -20],
    [0, 0, 0, 1],
  ];
  const inPath = join(work, 'pet_blurred.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  await writeFile(inPath, gzipSync(writeNiftiVolume({ data: Float32Array.from(blurred), dims, affine }, 'blurred PET')));

  const run = spawnSync(
    command[0],
    [...command.slice(1), inPath, outDir, '--method', 'RL', '--fwhm-x', '6', '--fwhm-y', '6', '--fwhm-z', '6', '--iterations', '10', '--report', reportPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `petpvc RL exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(reportPath, 'utf8'));
    const art = rep.artifacts?.find((a) => a.role === 'corrected_pet');
    check(Boolean(art?.path), 'report includes corrected_pet artifact');
    if (art?.path) {
      const outVol = readNiftiVolume(await readFile(art.path), { decompress: gunzipSync });
      const centerIdx = 10 + n * (10 + n * 10);
      const before = blurred[centerIdx];
      const after = outVol.data[centerIdx];
      const sumIn = blurred.reduce((acc, v) => acc + v, 0);
      let sumOut = 0;
      for (let i = 0; i < outVol.data.length; i++) sumOut += outVol.data[i];
      const relSumErr = Math.abs(sumOut - sumIn) / sumIn;
      check(
        after > before + 0.5 && after < 16.0,
        `hot-sphere peak recovered within bounds (${before.toFixed(2)} -> ${after.toFixed(2)}, truth 10.0)`,
      );
      check(relSumErr < 0.05, `total activity conserved (rel diff ${(relSumErr * 100).toFixed(2)}%)`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} petpvc CLI checks` : 'PASS petpvc CLI check');
process.exitCode = failures.length ? 1 : 0;
