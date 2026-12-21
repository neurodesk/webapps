#!/usr/bin/env node
// Release check for t2-mapping CLI: verifies self-check and exact multi-echo T2 recovery.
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
  : [process.execPath, fileURLToPath(new URL('../bin/t2-mapping.js', import.meta.url))];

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

const work = await mkdtemp(join(tmpdir(), 't2-mapping-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const tes = [12, 24, 36, 48, 60];
  const trueT2 = 75;
  const data = new Float32Array(n * tes.length);
  for (let k = 0; k < tes.length; k += 1) {
    data.fill(1500 * Math.exp(-tes[k] / trueT2), k * n, (k + 1) * n);
  }
  const inPath = join(work, 'echoes.nii.gz');
  await writeFile(inPath, writeTest4dNiftiGz(dims, tes.length, data));

  const outDir = join(work, 'out');
  const repPath = join(work, 'report.json');
  const run = spawnSync(
    command[0],
    [...command.slice(1), inPath, outDir, '--times', tes.join(','), '--floor', '10', '--min-r2', '0.95', '--report', repPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `t2-mapping CLI exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repPath, 'utf8'));
    const t2Art = rep.artifacts.find((a) => a.role === 't2');
    check(Boolean(t2Art), 'report includes t2 artifact');
    if (t2Art) {
      const t2Val = readNifti4d(await readFile(t2Art.path)).data[0];
      check(Math.abs(t2Val - trueT2) < 0.05, `recovered T2=${t2Val.toFixed(3)} ms (expected ${trueT2})`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} t2-mapping CLI checks` : 'PASS t2-mapping CLI check');
process.exitCode = failures.length ? 1 : 0;
