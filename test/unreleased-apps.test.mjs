import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeReleases } from '../scripts/lib/native-releases.mjs';
import {
  attachReleaseCommits,
  attachReleaseCommitsToOutput,
  missingNativePlatforms,
  planUnreleasedApps,
  requireVersionCommits,
  versionCommit,
} from '../scripts/lib/unreleased-apps.mjs';

const portableSpec = {
  app: 'demo',
  run: 'input.nii.gz results',
  targets: {
    'linux-x64': { archive: 'tar.gz', executable: 'demo' },
    'windows-x64': { archive: 'zip', executable: 'demo.exe' },
    'macos-arm64': { archive: 'pkg', executable: 'demo' },
  },
};

function releaseAssets(names) {
  return names.flatMap((name) => [{ name }, { name: `${name}.validation.txt` }]);
}

test('planUnreleasedApps separates untagged versions from published releases lacking native archives', () => {
  const natives = nativeReleases(new Map([
    ['demo', { packageDir: 'packages/demo', spec: portableSpec }],
    ['partial', { packageDir: 'packages/partial', spec: { ...portableSpec, app: 'partial', targets: { 'linux-x64': { archive: 'tar.gz', executable: 'partial' }, 'macos-arm64': { archive: 'pkg', executable: 'partial' } } } }],
    ['external-cli', { packageDir: 'packages/ext', spec: { ...portableSpec, app: 'external-cli', tag: 'v1.0.0' } }],
  ]));
  const apps = [
    { id: 'demo', version: '0.2.20261216' },
    { id: 'partial', version: '0.1.20261210' },
    { id: 'complete', version: '0.3.20261201' },
    { id: 'external-cli', version: '0.1.20261201' },
    { id: 'draft-only', version: '0.1.20261215' },
  ];
  const releases = [
    {
      tag_name: 'partial-v0.1.20261210',
      draft: false,
      prerelease: false,
      assets: releaseAssets(['partial-0.1.20261210-linux-x64.tar.gz']),
    },
    {
      tag_name: 'complete-v0.3.20261201',
      draft: false,
      prerelease: false,
      assets: [{ name: 'complete-0.3.20261201-web.zip' }],
    },
    {
      tag_name: 'external-cli-v0.1.20261201',
      draft: false,
      prerelease: false,
      assets: [{ name: 'external-cli-0.1.20261201-web.zip' }],
    },
    {
      tag_name: 'draft-only-v0.1.20261215',
      draft: true,
      prerelease: false,
      assets: [],
    },
  ];
  const plan = planUnreleasedApps({ apps, releases, natives });
  assert.deepEqual(plan.untagged, [
    { id: 'demo', version: '0.2.20261216', tag: 'demo-v0.2.20261216' },
    { id: 'draft-only', version: '0.1.20261215', tag: 'draft-only-v0.1.20261215' },
  ]);
  assert.deepEqual(plan.unbuilt, [
    { id: 'partial', version: '0.1.20261210', tag: 'partial-v0.1.20261210', missingPlatforms: ['macos-arm64'] },
  ]);
  // Missing validation receipt counts as unbuilt even when the archive is present.
  const withoutReceipt = {
    tag_name: 'partial-v0.1.20261210',
    assets: [
      { name: 'partial-0.1.20261210-linux-x64.tar.gz' },
      { name: 'partial-0.1.20261210-macos-arm64.pkg' },
      { name: 'partial-0.1.20261210-macos-arm64.pkg.validation.txt' },
    ],
  };
  assert.deepEqual(missingNativePlatforms(natives.get('partial'), withoutReceipt), ['linux-x64']);
});

test('versionCommit resolves the commit that introduced the current version even after later edits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'unreleased-apps-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  await mkdir(join(dir, 'apps/demo'), { recursive: true });
  await writeFile(join(dir, 'apps/demo/package.json'), JSON.stringify({ name: 'demo', version: '0.1.20261101' }));
  git('add', '.');
  git('commit', '-qm', 'v0.1');

  await writeFile(join(dir, 'apps/demo/package.json'), JSON.stringify({ name: 'demo', version: '0.2.20261201' }));
  git('add', '.');
  git('commit', '-qm', 'bump to 0.2');
  const bumpSha = git('rev-parse', 'HEAD');

  await writeFile(join(dir, 'apps/demo/package.json'), JSON.stringify({ name: 'demo', version: '0.2.20261201', description: 'later edit' }));
  git('add', '.');
  git('commit', '-qm', 'later non-version edit');

  assert.equal(versionCommit('demo', '0.2.20261201', { cwd: dir }), bumpSha);
  assert.equal(versionCommit('demo', '0.9.20261299', { cwd: dir }), null);
});

test('attachReleaseCommits and requireVersionCommits pin full commit SHAs and refuse missing or HEAD commits', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const matrix = { include: [{ app: 'qsmbly', path: 'qsmbly' }, { app: 'calmar', path: 'calmar' }] };

  const attached = attachReleaseCommits(matrix, { qsmbly: shaA, calmar: shaB });
  assert.deepEqual(attached.include.map(({ app, commit }) => [app, commit]), [
    ['qsmbly', shaA],
    ['calmar', shaB],
  ]);

  assert.throws(
    () => attachReleaseCommits({ include: [{ app: 'qsmbly' }, { app: 'brain-extraction' }] }, { qsmbly: shaA }),
    /brain-extraction/,
  );
  assert.throws(
    () => attachReleaseCommits({ include: [{ app: 'qsmbly' }] }, { qsmbly: 'HEAD' }),
    /qsmbly \(HEAD\)/,
  );
  assert.throws(
    () => attachReleaseCommits({ include: [{ app: 'qsmbly' }] }, { qsmbly: null }),
    /qsmbly/,
  );
  assert.throws(
    () => attachReleaseCommits({ include: [{ app: 'toString' }] }, { qsmbly: shaA }),
    /toString/,
  );

  const outputWithApps = [
    `release_apps=${JSON.stringify({ include: [{ app: 'qsmbly' }] })}`,
    'has_release_apps=true',
  ].join('\n');
  assert.deepEqual(
    attachReleaseCommitsToOutput(outputWithApps, { qsmbly: shaA }),
    { include: [{ app: 'qsmbly', commit: shaA }] },
  );
  assert.throws(
    () => attachReleaseCommitsToOutput(outputWithApps, { qsmbly: 'HEAD' }),
    /qsmbly \(HEAD\)/,
  );

  // When no untagged app has ci.release: true, app-plan writes has_release_apps=false with a __none__ placeholder.
  const emptyOutput = [
    `release_apps=${JSON.stringify({ include: [{ app: '__none__' }] })}`,
    'has_release_apps=false',
  ].join('\n');
  assert.equal(attachReleaseCommitsToOutput(emptyOutput, {}), null);

  assert.throws(
    () => attachReleaseCommitsToOutput(`release_apps=${JSON.stringify({ include: [{ app: 'qsmbly' }] })}`, { qsmbly: shaA }),
    /has_release_apps/,
  );

  const untagged = [
    { id: 'qsmbly', version: '0.1.20261230', commit: shaA },
    { id: 'internal-only', version: '0.1.20261230', commit: null },
  ];
  assert.doesNotThrow(() => requireVersionCommits(untagged, { onlyIds: new Set(['qsmbly']) }));
  assert.throws(
    () => requireVersionCommits([{ id: 'qsmbly', version: '0.1.20261230', commit: null }], { onlyIds: new Set(['qsmbly']) }),
    /qsmbly@0\.1\.20261230/,
  );
  assert.throws(
    () => requireVersionCommits([{ id: 'qsmbly', version: '0.1.20261230', commit: 'HEAD' }]),
    /qsmbly@0\.1\.20261230 \(HEAD\)/,
  );
});
