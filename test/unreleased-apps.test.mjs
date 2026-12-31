import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeReleases } from '../scripts/lib/native-releases.mjs';
import {
  attachReleaseCommits,
  buildReleasePlan,
  missingNativePlatforms,
  planUnreleasedApps,
  requireVersionCommits,
  versionCommit,
} from '../scripts/lib/unreleased-apps.mjs';
import { listRepositoryReleases } from '../scripts/unreleased-apps.mjs';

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

test('versionCommit fails on git read or JSON parse errors while allowing absent earlier manifests', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'version-commit-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');

  // Commit 1: repo exists before newapp manifest exists.
  await writeFile(join(dir, 'README.md'), 'init\n');
  git('add', '.');
  git('commit', '-qm', 'initial commit');

  // Commit 2: add newapp at 0.1.20261231.
  await mkdir(join(dir, 'apps/newapp'), { recursive: true });
  await writeFile(join(dir, 'apps/newapp/package.json'), JSON.stringify({ name: 'newapp', version: '0.1.20261231' }));
  git('add', '.');
  git('commit', '-qm', 'add newapp');
  const addedSha = git('rev-parse', 'HEAD');

  // Commit 3: delete newapp manifest, then Commit 4: re-add at 0.1.20261231.
  await rm(join(dir, 'apps/newapp/package.json'));
  git('add', '-A');
  git('commit', '-qm', 'remove newapp');

  await writeFile(join(dir, 'apps/newapp/package.json'), JSON.stringify({ name: 'newapp', version: '0.1.20261231' }));
  git('add', '.');
  git('commit', '-qm', 're-add newapp');
  const readdedSha = git('rev-parse', 'HEAD');

  // Absent manifest at the deletion commit is not an error; stops cleanly at readdedSha.
  assert.notEqual(readdedSha, addedSha);
  assert.equal(versionCommit('newapp', '0.1.20261231', { cwd: dir }), readdedSha);

  // Git read error on an earlier commit must throw instead of returning the newer commit.
  const shaNew = '1'.repeat(40);
  const shaOld = '2'.repeat(40);
  assert.throws(
    () => versionCommit('demo', '0.2.20261231', {
      cwd: dir,
      git: (args) => {
        if (args[0] === 'log') return `${shaNew}\n${shaOld}`;
        if (args[0] === 'ls-tree') return `100644 blob ${'3'.repeat(40)}\tapps/demo/package.json`;
        if (args[0] === 'show' && args[1] === `${shaNew}:apps/demo/package.json`) {
          return JSON.stringify({ version: '0.2.20261231' });
        }
        throw new Error('fatal: unable to read object');
      },
    }),
    /unable to read object/,
  );

  // Corrupt JSON in an earlier manifest must throw instead of returning the newer commit.
  assert.throws(
    () => versionCommit('demo', '0.2.20261231', {
      cwd: dir,
      git: (args) => {
        if (args[0] === 'log') return `${shaNew}\n${shaOld}`;
        if (args[0] === 'ls-tree') return `100644 blob ${'3'.repeat(40)}\tapps/demo/package.json`;
        if (args[0] === 'show' && args[1] === `${shaNew}:apps/demo/package.json`) {
          return JSON.stringify({ version: '0.2.20261231' });
        }
        return '{not-valid-json';
      },
    }),
    new RegExp(`Cannot parse ${shaOld}:apps/demo/package\\.json`),
  );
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

test('buildReleasePlan enforces the same commit rule and published-version rules across all three modes', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const apps = [
    { id: 'published-app', version: '0.2.20261230' },
    { id: 'fresh-app', version: '0.3.20261231' },
    { id: 'draft-app', version: '0.1.20261231' },
  ];
  const releases = [
    { tag_name: 'published-app-v0.2.20261230', draft: false, prerelease: false, assets: [{ name: 'published-app-0.2.20261230-web.zip' }] },
    { tag_name: 'draft-app-v0.1.20261231', draft: true, prerelease: false, assets: [] },
  ];
  const commits = { 'published-app': shaA, 'fresh-app': shaA, 'draft-app': shaB };
  const mockPlan = (ids) => () => ({
    has_release_apps: String(ids.length > 0),
    release_apps: JSON.stringify({ include: ids.map((app) => ({ app })) }),
  });

  // Explicit list naming an already published app stops before any test and names it.
  assert.throws(
    () => buildReleasePlan({
      appsInput: 'published-app,fresh-app',
      apps,
      releases,
      runAppPlan: mockPlan(['published-app', 'fresh-app']),
      resolveCommit: (id) => commits[id],
    }),
    /published-app@0\.2\.20261230 \(published-app-v0\.2\.20261230\)/,
  );

  // Explicit list allows a draft release and pins version commits.
  const explicitDraft = buildReleasePlan({
    appsInput: 'fresh-app,draft-app',
    apps,
    releases,
    runAppPlan: mockPlan(['fresh-app', 'draft-app']),
    resolveCommit: (id) => commits[id],
  });
  assert.deepEqual(explicitDraft.releaseApps.include, [
    { app: 'fresh-app', commit: shaA },
    { app: 'draft-app', commit: shaB },
  ]);

  // affected leaves already-published apps out with a notice and pins remaining commits.
  const notices = [];
  const affectedArgs = [];
  const affected = buildReleasePlan({
    appsInput: 'affected',
    base: 'HEAD~2',
    apps,
    releases,
    runAppPlan: (args) => {
      affectedArgs.push(args);
      return mockPlan(['published-app', 'fresh-app'])();
    },
    resolveCommit: (id) => commits[id],
    notice: (message) => notices.push(message),
  });
  assert.deepEqual(affectedArgs, [['--release', '--base', 'HEAD~2', '--head', 'HEAD']]);
  assert.deepEqual(affected.releaseApps.include, [{ app: 'fresh-app', commit: shaA }]);
  assert.equal(affected.hasReleaseApps, true);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /published-app@0\.2\.20261230/);

  // affected where every app is already published produces an empty matrix with a notice.
  const allSkippedNotices = [];
  const allSkipped = buildReleasePlan({
    appsInput: 'affected',
    apps,
    releases,
    runAppPlan: mockPlan(['published-app']),
    resolveCommit: (id) => commits[id],
    notice: (message) => allSkippedNotices.push(message),
  });
  assert.equal(allSkipped.hasReleaseApps, false);
  assert.deepEqual(allSkipped.releaseApps, { include: [] });
  assert.equal(allSkippedNotices.length, 1);

  // All three modes refuse when a targeted app has an unknown version commit.
  for (const mode of ['unreleased', 'affected', 'fresh-app']) {
    assert.throws(
      () => buildReleasePlan({
        appsInput: mode,
        apps: [{ id: 'fresh-app', version: '0.3.20261231' }],
        releases: [],
        runAppPlan: mockPlan(['fresh-app']),
        resolveCommit: () => null,
      }),
      /fresh-app/,
      `mode ${mode} must refuse unknown commit`,
    );
  }
});

test('listRepositoryReleases paginates through gh api until a page returns fewer than 100 releases', () => {
  const pages = [];
  const firstPage = Array.from({ length: 100 }, (_, i) => ({ tag_name: `app-v0.1.202601${String(i).padStart(2, '0')}` }));
  const secondPage = [{ tag_name: 'last-v0.1.20261231' }];
  const listed = listRepositoryReleases({
    repo: 'neurodesk/webapps',
    gh: (args) => {
      pages.push(args);
      return JSON.stringify(args[1].endsWith('&page=1') ? firstPage : secondPage);
    },
  });
  assert.equal(listed.length, 101);
  assert.equal(pages.length, 2);
});
