import assert from 'node:assert/strict';
import test from 'node:test';
import { macSigningConfig } from '../scripts/desktop/mac-signing.mjs';

test('a branch run without the certificate signs ad hoc and hides the empty secret from electron-builder', () => {
  const env = { GITHUB_REF: 'refs/heads/feature', CSC_LINK: '', CSC_KEY_PASSWORD: '' };
  assert.deepEqual(macSigningConfig('darwin', env), { mac: { identity: '-' } });
  assert.deepEqual(env, { GITHUB_REF: 'refs/heads/feature' });
});

test('main refuses to package without the certificate', () => {
  assert.throws(() => macSigningConfig('darwin', { GITHUB_REF: 'refs/heads/main', CSC_LINK: '' }), /CSC_LINK is empty on main/);
});

test('a certificate, a developer Mac and the other platforms keep their signing setup', () => {
  for (const [platform, env] of [
    ['darwin', { GITHUB_REF: 'refs/heads/main', CSC_LINK: 'certificate', CSC_KEY_PASSWORD: 'secret' }],
    ['darwin', {}],
    ['win32', { GITHUB_REF: 'refs/heads/main', CSC_LINK: '' }],
  ]) {
    const before = { ...env };
    assert.deepEqual(macSigningConfig(platform, env), {});
    assert.deepEqual(env, before);
  }
});
