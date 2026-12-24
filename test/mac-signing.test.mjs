import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import { macSigningConfig } from '../scripts/desktop/mac-signing.mjs';

test('a run without the certificate signs ad hoc and hides the empty secret from electron-builder', () => {
  const env = { NEURODESK_SIGNING_REQUIRED: '', CSC_LINK: '', CSC_KEY_PASSWORD: '' };
  assert.deepEqual(macSigningConfig('darwin', env), { mac: { identity: '-' } });
  assert.deepEqual(env, { NEURODESK_SIGNING_REQUIRED: '' });
});

test('a suite to be published is not packaged without the certificate', () => {
  for (const certificate of [{ CSC_LINK: '' }, {}]) {
    assert.throws(() => macSigningConfig('darwin', { NEURODESK_SIGNING_REQUIRED: '1', ...certificate }), /must be signed/);
  }
});

test('a suite to be published fails when electron-builder finds no valid identity', () => {
  const env = { NEURODESK_SIGNING_REQUIRED: '1', CSC_LINK: 'certificate', CSC_KEY_PASSWORD: 'secret' };
  assert.deepEqual(macSigningConfig('darwin', env), { forceCodeSigning: true });
  assert.equal(env.CSC_LINK, 'certificate');
});

test('the suite workflow requires signing whenever it publishes', async () => {
  const { jobs } = parse(await readFile(new URL('../.github/workflows/desktop-suite.yml', import.meta.url), 'utf8'));
  const step = jobs.desktop.steps.find(({ env }) => env?.CSC_LINK !== undefined);
  assert.equal(step.env.NEURODESK_SIGNING_REQUIRED, "${{ inputs.publish && '1' || '' }}");
  assert.match(jobs.publish.if, /&& inputs\.publish &&/);
});

test('a certificate, a developer Mac and the other platforms keep their signing setup', () => {
  for (const [platform, env] of [
    ['darwin', { NEURODESK_SIGNING_REQUIRED: '', CSC_LINK: 'certificate', CSC_KEY_PASSWORD: 'secret' }],
    ['darwin', {}],
    ['win32', { NEURODESK_SIGNING_REQUIRED: '1', CSC_LINK: '' }],
  ]) {
    const before = { ...env };
    assert.deepEqual(macSigningConfig(platform, env), {});
    assert.deepEqual(env, before);
  }
});
