#!/usr/bin/env node
// Release check for t1-mapping CLI: verifies self-check, VFA, and IR analytic T1 recovery.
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
  : [process.execPath, fileURLToPath(new URL('../bin/t1-mapping.js', import.meta.url))];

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

const work = await mkdtemp(join(tmpdir(), 't1-mapping-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const dims = [4, 4, 2];
  const n = dims[0] * dims[1] * dims[2];
  const trMs = 15;
  const fas = [4, 10, 20, 30];
  const trueT1 = 1200;
  const e1 = Math.exp(-trMs / trueT1);
  const vfaData = new Float32Array(n * fas.length);
  for (let i = 0; i < fas.length; i += 1) {
    const rad = (fas[i] * Math.PI) / 180;
    const sig = 2000 * ((1 - e1) * Math.sin(rad)) / (1 - e1 * Math.cos(rad));
    vfaData.fill(sig, i * n, (i + 1) * n);
  }
  const vfaPath = join(work, 'vfa_phantom.nii.gz');
  await writeFile(vfaPath, writeTest4dNiftiGz(dims, fas.length, vfaData));

  const outVfa = join(work, 'out-vfa');
  const repVfa = join(work, 'rep-vfa.json');
  const fromMetadata = () => spawnSync(
    command[0],
    [...command.slice(1), vfaPath, outVfa, '--mode', 'vfa', '--tr', '0', '--flip-angles', 'auto', '--report', repVfa],
    { encoding: 'utf8' },
  );
  const sidecar = join(work, 'vfa_phantom.json');
  for (const timing of [{}, { RepetitionTimeExcitation: 28, RepetitionTime: 0.015 }]) {
    await writeFile(sidecar, JSON.stringify({ FlipAngles: fas, ...timing }));
    const missing = fromMetadata();
    check(missing.status !== 0 && /--tr/.test(missing.stderr), 'VFA rejects missing or out-of-range TR');
  }
  await writeFile(sidecar, JSON.stringify({ FlipAngle: fas, RepetitionTimeExcitation: 0.015 }));
  const auto = fromMetadata();
  check(auto.status === 0, 'VFA reads per-frame flip angles and excitation TR from JSON');
  if (auto.status === 0) {
    const rep = JSON.parse(await readFile(repVfa, 'utf8'));
    const map = rep.artifacts.find((a) => a.role === 't1_ms');
    check(Math.abs(readNifti4d(await readFile(map.path)).data[0] - trueT1) < 2, 'sidecar TR recovers 1200 ms');
  }
  const run = spawnSync(
    command[0],
    [...command.slice(1), vfaPath, outVfa, '--mode', 'vfa', '--tr', '15', '--flip-angles', '4,10,20,30', '--report', repVfa],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `vfa mode exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(repVfa, 'utf8'));
    check(rep.schemaVersion === 1 && rep.app === 't1-mapping' && rep.operation === 'analyze', 'report includes standard scanner envelope');
    const t1Art = rep.artifacts.find((a) => a.role === 't1_ms');
    check(Boolean(t1Art), 'report includes t1_ms artifact');
    if (t1Art) {
      const t1Val = readNifti4d(await readFile(t1Art.path)).data[0];
      check(Math.abs(t1Val - trueT1) < 2.0, `recovered VFA T1=${t1Val.toFixed(2)} ms (expected 1200)`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} t1-mapping CLI checks` : 'PASS t1-mapping CLI check');
process.exitCode = failures.length ? 1 : 0;
