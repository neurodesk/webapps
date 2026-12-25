#!/usr/bin/env node
// Release check for cartilage-t1rho CLI: verifies self-check and analytic T1rho recovery.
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
  : [process.execPath, fileURLToPath(new URL('../bin/cartilage-t1rho.js', import.meta.url))];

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
  buf.writeFloatLE(1, 80);
  buf.writeFloatLE(1, 84);
  buf.writeFloatLE(1, 88);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\0', 344, 'latin1');
  for (let i = 0; i < data.length; i += 1) buf.writeFloatLE(data[i], 352 + i * 4);
  return gzipSync(buf);
}

const work = await mkdtemp(join(tmpdir(), 'cartilage-t1rho-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const times = [0, 10, 20, 40, 80];
  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const trueT1rho = 42.0;
  const data = new Float32Array(n * times.length);
  for (let i = 0; i < times.length; i += 1) {
    data.fill(1000 * Math.exp(-times[i] / trueT1rho), i * n, (i + 1) * n);
  }
  const imgPath = join(work, 't1rho_phantom.nii.gz');
  await writeFile(imgPath, writeTest4dNiftiGz(dims, times.length, data));

  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), imgPath, outDir, '--contrast', 't1rho', '--times', '0,10,20,40,80', '--report', repPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `cartilage-t1rho exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    check(rep.schemaVersion === 1 && rep.app === 'cartilage-t1rho' && rep.operation === 'analyze', 'report includes standard scanner envelope');
    const tArt = rep.artifacts.find((a) => a.role === 'relaxation_time_ms');
    const csvArt = rep.artifacts.find((a) => a.role === 'metrics');
    check(Boolean(tArt && csvArt), 'report includes relaxation_time_ms and metrics');
    if (tArt) {
      const val = readNifti4d(await readFile(tArt.path)).data[0];
      check(Math.abs(val - trueT1rho) < 0.5, `recovered T1rho=${val.toFixed(2)} ms (expected 42.0)`);
    }
    if (csvArt) {
      const csvLines = (await readFile(csvArt.path, 'utf8')).trim().split('\n');
      const cols = csvLines[1]?.split(',') ?? [];
      check(Math.abs(Number(cols[2]) - trueT1rho) < 0.5, `metrics.csv T1rho median=${cols[2]} (expected 42.0)`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} cartilage-t1rho CLI checks` : 'PASS cartilage-t1rho CLI check');
process.exitCode = failures.length ? 1 : 0;
