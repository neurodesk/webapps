#!/usr/bin/env node
// Release check for dwicorrect CLI: verifies self-check, help, and a synthetic 4D DWI correction run.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/dwicorrect.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function makeNiftiGz(dims, data) {
  const ndim = dims.length;
  const total = dims.reduce((a, b) => a * b, 1);
  const buf = Buffer.alloc(352 + total * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(ndim, 40);
  for (let i = 0; i < ndim; i += 1) buf.writeInt16LE(dims[i], 42 + i * 2);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  buf.writeFloatLE(1, 76);
  buf.writeFloatLE(2, 80);
  buf.writeFloatLE(2, 84);
  buf.writeFloatLE(2, 88);
  if (ndim >= 4) buf.writeFloatLE(1, 92);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < total; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'dwicorrect-check-'));
try {
  const help = spawnSync(command[0], [...command.slice(1), '--help'], { encoding: 'utf8' });
  check(help.status === 0, `help exited 0 (got ${help.status})`);

  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status}: ${sc.stderr?.trim() ?? ''})`);
  if (sc.status === 0) {
    const scJson = JSON.parse(sc.stdout);
    check(scJson.ok === true && Boolean(scJson.shoreline), `self-check ok=${scJson.ok}`);
  }

  // Tiny 16x16x12x8 synthetic phantom (2 b0 + 6 isotropically distributed b=1000 dirs)
  const [nx, ny, nz, nt] = [16, 16, 12, 8];
  const nvox = nx * ny * nz;
  const dwi = new Float32Array(nvox * nt);
  const mask = new Float32Array(nvox);
  const dirs = [
    [0, 0, 0], [0, 0, 0],
    [1, 0, 0], [0, 1, 0], [0, 0, 1],
    [0.7071, 0.7071, 0], [0.7071, 0, 0.7071], [0, 0.7071, 0.7071],
  ];
  const bvals = [0, 0, 1000, 1000, 1000, 1000, 1000, 1000];
  for (let z = 0; z < nz; z += 1) {
    const dz = (z - 6) / 4;
    for (let y = 0; y < ny; y += 1) {
      const dy = (y - 8) / 5;
      for (let x = 0; x < nx; x += 1) {
        const dx = (x - 8) / 5;
        const r2 = dx * dx + dy * dy + dz * dz;
        const idx = x + nx * (y + ny * z);
        if (r2 <= 1) {
          mask[idx] = 1;
          const s0 = 500 * Math.exp(-0.5 * r2);
          for (let t = 0; t < nt; t += 1) {
            dwi[t * nvox + idx] = bvals[t] === 0 ? s0 : s0 * Math.exp(-0.7);
          }
        }
      }
    }
  }

  const dwiPath = join(work, 'sub-test_dwi.nii.gz');
  const bvalPath = join(work, 'sub-test_dwi.bval');
  const bvecPath = join(work, 'sub-test_dwi.bvec');
  const jsonPath = join(work, 'sub-test_dwi.json');
  const maskPath = join(work, 'mask.nii.gz');
  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');

  await writeFile(dwiPath, makeNiftiGz([nx, ny, nz, nt], dwi));
  await writeFile(maskPath, makeNiftiGz([nx, ny, nz], mask));
  await writeFile(bvalPath, `${bvals.join(' ')}\n`, 'utf8');
  await writeFile(
    bvecPath,
    `${[0, 1, 2].map((c) => dirs.map((d) => d[c]).join(' ')).join('\n')}\n`,
    'utf8',
  );
  await writeFile(
    jsonPath,
    `${JSON.stringify({ PhaseEncodingDirection: 'j-', TotalReadoutTime: 0.05 })}\n`,
    'utf8',
  );

  const run = spawnSync(
    command[0],
    [...command.slice(1), dwiPath, outDir, '--mask', maskPath, '--iterations', '1', '--model', 'gp', '--eddy-currents', 'movement', '--no-replace-outliers', '--threads', '2', '--report', repPath],
    { encoding: 'utf8', timeout: 120000 },
  );
  check(run.status === 0, `dwicorrect CLI exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    const roles = new Set(rep.artifacts.map((a) => a.role));
    check(
      roles.has('dwi') && roles.has('mean-b0') && roles.has('mask') && roles.has('bvec') && roles.has('confounds'),
      'report includes dwi, mean-b0, mask, bvec, and confounds artifacts',
    );
    check(rep.summary.volumes === nt, `corrected ${nt} volumes (got ${rep.summary.volumes})`);
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} dwicorrect CLI checks` : 'PASS dwicorrect CLI check');
process.exitCode = failures.length ? 1 : 0;
