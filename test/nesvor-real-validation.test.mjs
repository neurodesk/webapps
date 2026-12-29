import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { createHash } from 'node:crypto';
import { reconstructionExample, requireScientificBackend, validateScientificOutput, cachedAsset, isOutsideDirectory, runScientificValidation, cleanupScientificJob } from '../scripts/verify-nesvor-real.mjs';
import { writeVolume } from '../packages/synthsr/src/volume.js';
import { nesvorArgv, presetOptions, validateNesvorSpec } from '../apps/nesvor/src/spec.js';

const image = `vnmd/nesvor_0.5.0@sha256:${'a'.repeat(64)}`;
const options = presetOptions('fetal-brain');
const info = { simulated: false, runner: 'docker', gpu: { available: true }, tools: [{ id: 'nesvor', version: '0.5.0', image }] };
const commandWith = settings => ['nesvor', ...nesvorArgv(validateNesvorSpec({ tool: 'nesvor', command: 'reconstruct', stacks: [{ file: 'stack-0', thickness: 3 }], options: settings }, ['stack-0']))].join(' ');
const command = commandWith(options);
const logOf = ran => `2026-01-01 10:00:00 [INFO] argv: ${ran}\nRegistration starts\nNeSVoR training starts\nResults saving starts\n`;
const log = logOf(command);
const volume = data => writeVolume({ dims: [2, 2, 2], data: Float32Array.from(data), affine: [[0.8, 0, 0, 0], [0, 0.8, 0, 0], [0, 0, 0.8, 0], [0, 0, 0, 1]] });

test('real gate refuses simulator, missing GPU, native runner and wrong pin', () => {
  assert.doesNotThrow(() => requireScientificBackend(info, image));
  for (const invalid of [{ ...info, simulated: true }, { ...info, simulated: undefined }, { ...info, gpu: { available: false } }, { ...info, runner: 'native' }]) assert.throws(() => requireScientificBackend(invalid, image));
  assert.throws(() => requireScientificBackend(info, `${image}0`), /digest/);
});

test('output gate checks numerical sanity, affine spacing and the command line that ran', () => {
  const good = volume([0, 1, 2, 3, 4, 5, 6, 7]);
  const metrics = validateScientificOutput(good, command, log, options);
  assert.equal(metrics.maximum, 7);
  assert.deepEqual(metrics.dims, [2, 2, 2]);
  assert.throws(() => validateScientificOutput(volume(Array(8).fill(1)), command, log, options), /constant/);
  assert.throws(() => validateScientificOutput(volume([NaN, 1, 2, 3, 4, 5, 6, 7]), command, log, options), /non-finite/);
  assert.throws(() => validateScientificOutput(good, command, logOf(commandWith({ ...options, iterations: 100 })), options), /command line: .*--n-iter 100 /);
  assert.throws(() => validateScientificOutput(good, command, `${log}NeSVoR is running in CPU mode.`, options), /CUDA/);
  assert.throws(() => validateScientificOutput(good, command, 'fake output', options), /none in the log/);
  assert.throws(() => validateScientificOutput(good, command, `argv: ${command}\n`, options), /none in the log/, 'only the server writes the line at INFO level');
  assert.doesNotThrow(() => validateScientificOutput(good, command, log.replaceAll('\n', '\r\n'), options));
  assert.throws(() => validateScientificOutput(good, command, `${log}2026-01-01 10:00:01 [INFO] simulated run of: ${command}\n`, options), /refuses a simulated run/);
  assert.throws(() => validateScientificOutput(good, command, log.replace('Registration starts', ''), options), /log is missing Registration/);
  assert.throws(() => validateScientificOutput(good, command, log, { ...options, outputResolution: 1 }), /spacing/);
});

test('locked example cache rejects corruption and only returns verified bytes', async () => {
  const cache = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'nesvor-cache-test-'));
  try {
    const bytes = Buffer.from('public fixture');
    const lock = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
    const entry = { ...lock, name: 'fixture', url: 'https://example.invalid/pinned' };
    await assert.rejects(cachedAsset(entry, cache, { fetch: async () => new Response('corrupt') }), /checksum/);
    let downloads = 0;
    const fetch = async () => { downloads++; return new Response(bytes); };
    assert.deepEqual(await cachedAsset(entry, cache, { fetch }), bytes);
    assert.deepEqual(await cachedAsset(entry, cache, { fetch }), bytes);
    assert.equal(downloads, 1);
    await writeFile(join(cache, lock.sha256), 'corrupt cached content');
    assert.deepEqual(await cachedAsset(entry, cache, { fetch }), bytes);
    assert.equal(downloads, 2);
  } finally { await rm(cache, { recursive: true, force: true }); }
});

test('missing infrastructure fails and simulated info prevents any example transfer', async () => {
  await assert.rejects(runScientificValidation(), /never skips/);
  const directory = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'nesvor-gate-test-'));
  try {
    const requests = [];
    await assert.rejects(runScientificValidation({ baseUrl: 'http://127.0.0.1:9999', credential: 'owner-secret', thicknesses: [3], reportDirectory: join(directory, 'report'), cacheDirectory: join(directory, 'cache'), fetch: async (url, init) => {
      requests.push(url);
      assert.equal(init.headers.Authorization, 'Bearer owner-secret');
      assert.ok(!url.includes('owner-secret'));
      return Response.json({ simulated: true, runner: 'simulate' });
    } }), /refuses simulated/);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /\/info$/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test('failure cleanup waits for runner termination before deleting patient files', async () => {
  const calls = [];
  const client = {
    cancel: async () => calls.push('cancel'),
    watch: async () => { calls.push('watch'); throw Object.assign(new Error('cancelled'), { code: 'cancelled' }); },
    job: async () => { calls.push('job'); return { status: 'cancelled' }; },
    remove: async () => calls.push('remove'),
  };
  await cleanupScientificJob(client, 'job');
  assert.deepEqual(calls, ['cancel', 'watch', 'job', 'remove']);
  calls.length = 0;
  client.job = async () => ({ status: 'cancelling' });
  await assert.rejects(cleanupScientificJob(client, 'job'), /Runner has not stopped/);
  assert.ok(!calls.includes('remove'));
});

test('both reconstruction gates require the public PVR acquisition and confirmed thicknesses', () => {
  for (const invalid of [undefined, [], [0], [2, 2], [2, 2, 2, NaN], Array(6).fill(2)]) {
    assert.throws(() => reconstructionExample(invalid), /confirmed physical thicknesses/);
  }
  const example = reconstructionExample([3]);
  assert.equal(example, reconstructionExample([3, 3, 3, 3]));
  assert.deepEqual(example.files.map(file => file.name), ['14', '10', '21', '23'].map(id => id + '_3T_nody_001.nii.gz'));
});

test('outside-directory check handles different Windows drives and rejects paths inside the repository', () => {
  assert.equal(isOutsideDirectory('D:\\repo', 'C:\\Temp\\out', win32), true);
  assert.equal(isOutsideDirectory('C:\\repo', 'D:\\temp\\out', win32), true);
  assert.equal(isOutsideDirectory('D:\\repo', 'D:\\other\\out', win32), true);
  assert.equal(isOutsideDirectory('D:\\repo', 'D:\\repo', win32), false);
  assert.equal(isOutsideDirectory('D:\\repo', 'D:\\repo\\sub', win32), false);
  assert.equal(isOutsideDirectory('D:\\repo', 'D:\\repo\\..cache', win32), false);
  assert.equal(isOutsideDirectory('/repo', '/tmp/out', posix), true);
  assert.equal(isOutsideDirectory('/repo', '/repo/..cache', posix), false);
});
