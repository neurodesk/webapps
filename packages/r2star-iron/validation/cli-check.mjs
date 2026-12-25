#!/usr/bin/env node
// Release check for r2star-iron CLI: verifies self-check and analytic R2*/T2*/LIC recovery.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { readNifti4d } from '../src/nifti-node.js';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/r2star-iron.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function writeTest4dNiftiGz(dims, frames, data) {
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
  buf.writeFloatLE(2, 80);
  buf.writeFloatLE(2, 84);
  buf.writeFloatLE(2, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(2, 280);
  buf.writeFloatLE(2, 300);
  buf.writeFloatLE(2, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < data.length; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'r2star-iron-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const tes = [2, 4, 6, 8, 10, 12];
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const trueR2 = 150;
  const data = new Float32Array(n * tes.length);
  for (let e = 0; e < tes.length; e += 1) {
    data.fill(1000 * Math.exp(-trueR2 * (tes[e] / 1000)), e * n, (e + 1) * n);
  }
  const imgPath = join(work, 'gre_phantom.nii.gz');
  await writeFile(imgPath, writeTest4dNiftiGz(dims, tes.length, data));
  await writeFile(
    join(work, 'gre_phantom.json'),
    JSON.stringify({ EchoTimes: tes.map((t) => t / 1000) }),
    'utf8',
  );

  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), imgPath, outDir, '--model', 'mono_exp', '--lic-calibration', 'hernando_2023_15t', '--report', repPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `r2star-iron exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    check(rep.schemaVersion === 1 && rep.app === 'r2star-iron' && rep.operation === 'analyze', 'report includes standard scanner envelope');
    const r2Art = rep.artifacts.find((a) => a.role === 'r2star_s1');
    const t2Art = rep.artifacts.find((a) => a.role === 't2star_ms');
    const licArt = rep.artifacts.find((a) => a.role === 'lic_mg_g');
    const csvArt = rep.artifacts.find((a) => a.role === 'metrics');
    check(Boolean(r2Art && t2Art && licArt && csvArt), 'report includes r2star_s1, t2star_ms, lic_mg_g, and metrics');
    if (r2Art && t2Art) {
      const r2Val = readNifti4d(await readFile(r2Art.path)).data[0];
      const t2Val = readNifti4d(await readFile(t2Art.path)).data[0];
      check(Math.abs(r2Val - trueR2) < 0.5, `recovered R2*=${r2Val.toFixed(2)} s^-1 (expected 150)`);
      check(Math.abs(t2Val - 1000 / trueR2) < 0.05, `recovered T2*=${t2Val.toFixed(3)} ms (expected 6.667)`);
    }
    if (csvArt) {
      const csvLines = (await readFile(csvArt.path, 'utf8')).trim().split('\n');
      const cols = csvLines[1]?.split(',') ?? [];
      check(Math.abs(Number(cols[2]) - trueR2) < 0.5, `metrics.csv R2* median=${cols[2]} (expected 150)`);
      check(Math.abs(Number(cols[3]) - 1000 / trueR2) < 0.05, `metrics.csv T2* median=${cols[3]} (expected 6.667)`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} r2star-iron CLI checks` : 'PASS r2star-iron CLI check');
process.exitCode = failures.length ? 1 : 0;
