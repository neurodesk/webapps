#!/usr/bin/env node
// Validates the lst-ai CLI on the pinned MSLesSeg P57 paired T1 + FLAIR example.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fetchBytesWithRetry } from '@neurodesk/webapp-components/fetch';
import { readVolume } from '@neurodesk/synthsr';
import { outputNames } from '../src/results.js';

const examples = JSON.parse(await readFile(new URL('../../../apps/lst-ai/examples.json', import.meta.url), 'utf8'));
const lock = JSON.parse(await readFile(new URL('../../../registry/offline-assets.lock.json', import.meta.url), 'utf8'));
const { values } = parseArgs({ options: { executable: { type: 'string' } } });
const command = values.executable
  ? [resolve(values.executable)]
  : [process.execPath, fileURLToPath(new URL('../bin/lst-ai.js', import.meta.url))];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const failures = [];
function check(passed, line) {
  if (!passed) failures.push(line);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${line}`);
}

async function pinnedFile(file) {
  const pin = lock.assets[file.url];
  if (!pin) throw new Error(`${file.url} is not in registry/offline-assets.lock.json`);
  const path = join(tmpdir(), 'neurodesk-lst-ai-validation', pin.sha256, file.name);
  const cached = await readFile(path).catch(() => null);
  if (cached && sha256(cached) === pin.sha256) return path;
  const bytes = Buffer.from(await fetchBytesWithRetry(file.url, { signal: AbortSignal.timeout(600_000) }, { retryTransient: true, retries: 3 }));
  if (sha256(bytes) !== pin.sha256) throw new Error(`${file.url}: SHA-256 differs from its pin`);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(`${path}.partial`, bytes);
  await rename(`${path}.partial`, path);
  return path;
}

const flairSpec = examples[0].files.find((f) => f.role === 'flair');
const t1Spec = examples[0].files.find((f) => f.role === 't1');
const [flairPath, t1Path] = await Promise.all([pinnedFile(flairSpec), pinnedFile(t1Spec)]);
const scratch = await mkdtemp(join(tmpdir(), 'lst-ai-cli-check-'));
try {
  const outDir = join(scratch, 'fast-atlas');
  const run = spawnSync(
    command[0],
    [...command.slice(1), '--t1', t1Path, '--flair', flairPath, '--output', outDir, '--mode', 'fast', '--annotate', 'atlas'],
    { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`${command.join(' ')} exited with ${run.status}:\n${run.stderr}`);
  const report = JSON.parse(run.stdout);
  check(report.provenance.executionProvider === 'cpu', `executionProvider ${report.provenance.executionProvider}, ${report.provenance.seconds} s`);
  const expectedNames = Object.values(outputNames(flairSpec.name, { annotated: true })).sort();
  const actualNames = (await readdir(outDir)).sort();
  check(JSON.stringify(actualNames) === JSON.stringify(expectedNames), `outputs ${actualNames.join(', ')}`);
  const maskBytes = await readFile(join(outDir, report.files.mask));
  const annBytes = await readFile(join(outDir, report.files.annotated));
  const maskVol = readVolume(maskBytes.buffer.slice(maskBytes.byteOffset, maskBytes.byteOffset + maskBytes.byteLength));
  const annVol = readVolume(annBytes.buffer.slice(annBytes.byteOffset, annBytes.byteOffset + annBytes.byteLength));
  check(maskVol.dims.join() === annVol.dims.join(), `mask & annotated grid match (${maskVol.dims.join('x')})`);
  check(report.totalMl >= 20 && report.totalMl <= 50, `total lesion volume ${report.totalMl.toFixed(2)} mL within expected MS range (20-50 mL)`);
  check(report.count >= 20 && report.count <= 300, `lesion count ${report.count} within expected MS range`);
  check(Array.isArray(report.regions) && report.regions.length === 4, 'all 4 McDonald regions reported');
} finally {
  await rm(scratch, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
