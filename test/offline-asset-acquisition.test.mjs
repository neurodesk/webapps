import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { once } from 'node:events';

const url = 'https://example.invalid/asset.bin';
const unrelatedUrl = 'https://example.invalid/other.bin';
const payload = 'synthetic asset';
const sha256 = createHash('sha256').update(payload).digest('hex');
const bytes = Buffer.byteLength(payload);
const pin = { url, sha256, bytes };
const badHash = '0'.repeat(64);

async function fixture(t, entries, { previous = {}, files = {}, fetchBodies = {} } = {}) {
  const scratch = process.env.TMPDIR || tmpdir();
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'offline-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ['scripts/desktop', 'packages/desktop/src', 'registry', 'cache']) {
    await mkdir(join(root, path), { recursive: true });
  }
  for (const path of ['scripts/desktop/assets.mjs', 'packages/desktop/src/bundle.js']) {
    await copyFile(new URL(`../${path}`, import.meta.url), join(root, path));
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(join(root, 'registry/offline-assets.sources.json'), JSON.stringify({ apps: entries }));
  const lockPath = join(root, 'registry/offline-assets.lock.json');
  await writeFile(lockPath, JSON.stringify({ schemaVersion: 1, assets: {}, apps: {}, ...previous }));
  for (const [hash, body] of Object.entries(files)) await writeFile(join(root, 'cache', hash), body);
  await writeFile(join(root, 'fetch.mjs'), `
    const bodies = ${JSON.stringify(fetchBodies)};
    globalThis.fetch = async url => {
      if (!Object.hasOwn(bodies, url)) throw new Error('Unexpected fetch: ' + url);
      return new Response(bodies[url]);
    };
  `);
  return {
    readLock: () => readFile(lockPath, 'utf8'),
    async run(...args) {
      const stdoutPath = join(root, 'stdout');
      const stderrPath = join(root, 'stderr');
      const stdout = await open(stdoutPath, 'w');
      const stderr = await open(stderrPath, 'w');
      try {
        const child = spawn(process.execPath, ['--import', './fetch.mjs', 'scripts/desktop/assets.mjs', ...args], {
          cwd: root,
          env: { ...process.env, NEURODESK_ASSET_CACHE: join(root, 'cache') },
          stdio: ['ignore', stdout.fd, stderr.fd],
        });
        const [status] = await once(child, 'close');
        return { status, stdout: await readFile(stdoutPath, 'utf8'), stderr: await readFile(stderrPath, 'utf8') };
      } finally {
        await Promise.all([stdout.close(), stderr.close()]);
      }
    },
  };
}

test('identical integrity constraints share one acquisition across apps', async t => {
  const f = await fixture(t, { first: [pin], second: [{ ...pin, url: `${url}?download=1` }] }, {
    fetchBodies: { [url]: payload },
  });
  const result = await f.run('--refresh');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/Fetching /g)?.length, 1);
  const lock = JSON.parse(await f.readLock());
  assert.deepEqual(lock.apps, { first: [url], second: [url] });
  assert.equal(lock.assets[url].sha256, sha256);
  assert.equal(lock.assets[url].bytes, bytes);
  assert.equal((await f.run()).status, 0);
});

for (const [field, value, diagnostic] of [
  ['sha256', badHash, /Checksum mismatch/],
  ['bytes', bytes + 1, /Expected .* bytes, received/],
]) {
  test(`repeated URL with a conflicting ${field} fails acquisition`, async t => {
    const f = await fixture(t, { app: [pin, { ...pin, [field]: value }] }, { files: { [sha256]: payload } });
    const before = await f.readLock();
    const result = await f.run('--refresh');
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, diagnostic);
    assert.equal(await f.readLock(), before);
  });
}

test('verify mode checks the source checksum even after an unpinned declaration', async t => {
  const f = await fixture(t, { app: [{ url }, { ...pin, sha256: badHash }] }, {
    previous: { assets: { [url]: { sha256, bytes } }, apps: { app: [url, url] } },
    files: { [sha256]: payload },
  });
  const result = await f.run();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Locked checksum differs from the source pin/);
});

test('a cached file matching its hash must still match its pinned size', async t => {
  const f = await fixture(t, { app: [{ ...pin, bytes: bytes + 1 }] }, { files: { [sha256]: payload } });
  const result = await f.run('--refresh');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected .* bytes, received/);
  assert.doesNotMatch(result.stdout, /Fetching /);
});

test('a corrupt file under the pinned hash is rejected and replacement bytes must match', async t => {
  const f = await fixture(t, { app: [pin] }, {
    files: { [sha256]: 'incorrect' },
    fetchBodies: { [url]: 'also incorrect' },
  });
  const result = await f.run('--refresh');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Fetching /);
  assert.match(result.stderr, /Checksum mismatch/);
});

test('targeted refresh retains unrelated asset and app records', async t => {
  const otherAsset = { sha256: badHash, bytes: 99, kind: 'example' };
  const f = await fixture(t, { app: [pin], other: [{ url: unrelatedUrl }] }, {
    previous: { assets: { [unrelatedUrl]: otherAsset }, apps: { other: [unrelatedUrl] } },
    files: { [sha256]: payload },
  });
  const result = await f.run('--refresh', '--app', 'app');
  assert.equal(result.status, 0, result.stderr);
  const lock = JSON.parse(await f.readLock());
  assert.deepEqual(lock.assets[unrelatedUrl], otherAsset);
  assert.deepEqual(lock.apps, { other: [unrelatedUrl], app: [url] });
  assert.equal(lock.assets[url].sha256, sha256);
});

test('failed targeted acquisition preserves the previous lock byte for byte', async t => {
  const f = await fixture(t, { app: [pin] }, {
    previous: { assets: { [url]: { sha256: badHash, bytes: 99 } }, apps: { app: [url] } },
    fetchBodies: { [url]: 'incorrect' },
  });
  const before = await f.readLock();
  const result = await f.run('--refresh', '--app', 'app');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Checksum mismatch/);
  assert.equal(await f.readLock(), before);
});

test('unpinned transitive dependencies can be refreshed and then verified from the lock', async t => {
  const runtime = 'https://example.invalid/parent.js';
  const child = 'https://example.invalid/child.js';
  const f = await fixture(t, { app: [{ url: runtime }, { url: child }] }, {
    fetchBodies: { [runtime]: "import './child.js';", [child]: 'export {};\n' },
  });
  const unlocked = await f.run();
  assert.equal(unlocked.status, 1);
  assert.match(unlocked.stderr, /Asset is not locked/);
  const refresh = await f.run('--refresh');
  assert.equal(refresh.status, 0, refresh.stderr);
  assert.deepEqual(JSON.parse(await f.readLock()).assets[runtime].dependencies, [child]);
  const verified = await f.run();
  assert.equal(verified.status, 0, verified.stderr);
  assert.doesNotMatch(verified.stdout, /Fetching /);
});

test('targeted refresh preserves shared asset license metadata and keeps lock keys sorted', async t => {
  const f = await fixture(t, {
    app: [pin],
    other: [{ url, license: 'CC-BY-4.0', kind: 'example' }, { url: unrelatedUrl }],
  }, {
    previous: {
      assets: { [unrelatedUrl]: { sha256: badHash, bytes: 99, kind: 'example' } },
      apps: { other: [unrelatedUrl, url] },
    },
    files: { [sha256]: payload },
  });
  const result = await f.run('--refresh', '--app', 'app');
  assert.equal(result.status, 0, result.stderr);
  const lock = JSON.parse(await f.readLock());
  assert.equal(lock.assets[url].license, 'CC-BY-4.0');
  assert.equal(lock.assets[url].kind, 'example');
  const keys = Object.keys(lock.assets);
  assert.deepEqual(keys, [...keys].sort((a, b) => a.localeCompare(b)));
});

test('targeted refresh preserves higher-priority model kind across shared URL declarations', async t => {
  const f = await fixture(t, {
    syncro: [{ ...pin, kind: 'template' }],
    fastprep: [{ url, kind: 'model', license: 'Apache-2.0' }],
  }, {
    previous: {
      assets: { [url]: { sha256, bytes, kind: 'model', license: 'Apache-2.0' } },
      apps: { fastprep: [url], syncro: [url] },
    },
    files: { [sha256]: payload },
  });
  const result = await f.run('--refresh', '--app', 'syncro');
  assert.equal(result.status, 0, result.stderr);
  const lock = JSON.parse(await f.readLock());
  assert.equal(lock.assets[url].kind, 'model');
  assert.equal(lock.assets[url].license, 'Apache-2.0');
});

test('targeted refresh prunes replaced asset records that no other app references', async t => {
  const replaced = 'https://example.invalid/old.js';
  const replacedChild = 'https://example.invalid/old-child.js';
  const shared = 'https://example.invalid/shared.bin';
  const f = await fixture(t, {
    app: [pin],
    other: [{ url: unrelatedUrl }, { url: shared }],
  }, {
    previous: {
      assets: {
        [replaced]: { sha256: badHash, bytes: 10, kind: 'runtime', dependencies: [replacedChild] },
        [replacedChild]: { sha256: badHash, bytes: 12, kind: 'runtime', dependencies: [] },
        [shared]: { sha256: badHash, bytes: 20, kind: 'example', dependencies: [] },
        [unrelatedUrl]: { sha256: badHash, bytes: 99, kind: 'example', dependencies: [] },
      },
      apps: { app: [replaced, shared], other: [unrelatedUrl, shared] },
    },
    files: { [sha256]: payload },
  });
  const result = await f.run('--refresh', '--app', 'app');
  assert.equal(result.status, 0, result.stderr);
  const lock = JSON.parse(await f.readLock());
  assert.deepEqual(lock.apps, { app: [url], other: [unrelatedUrl, shared] });
  assert.deepEqual(Object.keys(lock.assets).sort(), [url, unrelatedUrl, shared].sort());
});
