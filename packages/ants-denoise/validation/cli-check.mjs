#!/usr/bin/env node
// Release check for ants-denoise CLI: runs self-check and verifies adaptive non-local means
// denoising reduces variance on a synthetic noisy 3D phantom while preserving exact grid geometry.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/ants-denoise.js', import.meta.url))];

const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

function makeNoisyPhantom(n = 16) {
  const voxels = n * n * n;
  const buf = Buffer.alloc(352 + voxels * 4);
  buf.writeInt32LE(348, 0);
  buf.writeInt16LE(3, 40);
  buf.writeInt16LE(n, 42);
  buf.writeInt16LE(n, 44);
  buf.writeInt16LE(n, 46);
  buf.writeInt16LE(1, 48);
  buf.writeInt16LE(16, 70);
  buf.writeInt16LE(32, 72);
  for (let i = 0; i < 4; i++) buf.writeFloatLE(1, 76 + 4 * i);
  buf.writeFloatLE(352, 108);
  buf.writeFloatLE(1, 112);
  buf.writeInt16LE(1, 254);
  buf.writeFloatLE(1, 280);
  buf.writeFloatLE(1, 300);
  buf.writeFloatLE(1, 320);
  buf.write('n+1\0', 344, 'latin1');
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff - 0.5;
  };
  for (let z = 0; z < n; z++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const idx = x + n * (y + n * z);
        const r = Math.hypot(x - n / 2, y - n / 2, z - n / 2);
        const clean = r < 5 ? 200 : 20;
        buf.writeFloatLE(clean + rand() * 30, 352 + idx * 4);
      }
    }
  }
  return new Uint8Array(buf);
}

function interiorStd(niiBytes, n = 16) {
  const view = new DataView(niiBytes.buffer, niiBytes.byteOffset, niiBytes.byteLength);
  const offset = Math.ceil(view.getFloat32(108, true));
  const vals = [];
  for (let z = 6; z <= 10; z++) {
    for (let y = 6; y <= 10; y++) {
      for (let x = 6; x <= 10; x++) {
        vals.push(view.getFloat32(offset + 4 * (x + n * (y + n * z)), true));
      }
    }
  }
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((a, v) => a + (v - mean) ** 2, 0) / vals.length;
  return Math.sqrt(variance);
}

const work = await mkdtemp(join(tmpdir(), 'ants-denoise-check-'));
try {
  const sc = spawnSync(command[0], [...command.slice(1), 'self-check'], { encoding: 'utf8' });
  check(sc.status === 0, `self-check exited 0 (got ${sc.status})`);

  const raw = makeNoisyPhantom(16);
  const inPath = join(work, 'phantom.nii.gz');
  const outDir = join(work, 'out');
  const reportPath = join(work, 'report.json');
  await writeFile(inPath, gzipSync(raw));

  const run = spawnSync(
    command[0],
    [...command.slice(1), inPath, outDir, '--noise-model', 'Rician', '--patch-radius', '1', '--search-radius', '2', '--report', reportPath],
    { encoding: 'utf8' },
  );
  check(run.status === 0, `denoise exited 0 (got ${run.status}: ${run.stderr?.trim() ?? ''})`);
  if (run.status === 0) {
    const rep = JSON.parse(await readFile(reportPath, 'utf8'));
    check(rep.schemaVersion === 1 && rep.app === 'ants-denoise' && rep.operation === 'denoise', 'report includes standard scanner envelope');
    const imgArt = rep.artifacts?.find((a) => a.role === 'image');
    check(Boolean(imgArt?.path), 'report includes image artifact');
    if (imgArt?.path) {
      const outNii = gunzipSync(await readFile(imgArt.path));
      const inView = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const outView = new DataView(outNii.buffer, outNii.byteOffset, outNii.byteLength);
      let maxAffineDiff = 0;
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 4; col++) {
          const off = 280 + (row * 4 + col) * 4;
          maxAffineDiff = Math.max(maxAffineDiff, Math.abs(inView.getFloat32(off, true) - outView.getFloat32(off, true)));
        }
      }
      const sameDims = [1, 2, 3].every((a) => inView.getInt16(40 + a * 2, true) === outView.getInt16(40 + a * 2, true));
      check(sameDims && maxAffineDiff < 1e-4, `preserved exact grid & affine (max diff ${maxAffineDiff.toExponential(2)})`);
      const beforeStd = interiorStd(raw, 16);
      const afterStd = interiorStd(outNii, 16);
      check(afterStd < beforeStd * 0.7, `interior noise reduced (${beforeStd.toFixed(2)} -> ${afterStd.toFixed(2)})`);
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log(failures.length ? `FAIL ${failures.length} ants-denoise CLI checks` : 'PASS ants-denoise CLI check');
process.exitCode = failures.length ? 1 : 0;
