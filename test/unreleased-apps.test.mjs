import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeReleases } from '../scripts/lib/native-releases.mjs';
import {
  attachReleaseCommits,
  buildReleasePlan,
  hasUploadedWebArchive,
  missingNativePlatforms,
  planUnreleasedApps,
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
  return names.flatMap((name) => [{ name, state: 'uploaded' }, { name: `${name}.validation.txt`, state: 'uploaded' }]);
}

test('planUnreleasedApps separates untagged versions from published releases lacking uploaded native archives', () => {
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
      assets: [
        { name: 'partial-0.1.20261210-web.zip', state: 'uploaded' },
        ...releaseAssets(['partial-0.1.20261210-linux-x64.tar.gz']),
      ],
    },
    {
      tag_name: 'complete-v0.3.20261201',
      draft: false,
      prerelease: false,
      assets: [{ name: 'complete-0.3.20261201-web.zip', state: 'uploaded' }],
    },
    {
      tag_name: 'external-cli-v0.1.20261201',
      draft: false,
      prerelease: false,
      assets: [{ name: 'external-cli-0.1.20261201-web.zip', state: 'uploaded' }],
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
      { name: 'partial-0.1.20261210-linux-x64.tar.gz', state: 'uploaded' },
      { name: 'partial-0.1.20261210-macos-arm64.pkg', state: 'uploaded' },
      { name: 'partial-0.1.20261210-macos-arm64.pkg.validation.txt', state: 'uploaded' },
    ],
  };
  assert.deepEqual(missingNativePlatforms(natives.get('partial'), withoutReceipt), ['linux-x64']);

  // Assets in state "starter" (cut-off upload) do NOT count as present, for either archive or receipt.
  const starterArchive = {
    tag_name: 'partial-v0.1.20261210',
    assets: [
      { name: 'partial-0.1.20261210-linux-x64.tar.gz', state: 'starter' },
      { name: 'partial-0.1.20261210-linux-x64.tar.gz.validation.txt', state: 'uploaded' },
      { name: 'partial-0.1.20261210-macos-arm64.pkg', state: 'uploaded' },
      { name: 'partial-0.1.20261210-macos-arm64.pkg.validation.txt', state: 'starter' },
    ],
  };
  assert.deepEqual(missingNativePlatforms(natives.get('partial'), starterArchive), ['linux-x64', 'macos-arm64']);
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

  await writeFile(join(dir, 'README.md'), 'init\n');
  git('add', '.');
  git('commit', '-qm', 'initial commit');

  await mkdir(join(dir, 'apps/newapp'), { recursive: true });
  await writeFile(join(dir, 'apps/newapp/package.json'), JSON.stringify({ name: 'newapp', version: '0.1.20261231' }));
  git('add', '.');
  git('commit', '-qm', 'add newapp');
  const addedSha = git('rev-parse', 'HEAD');

  await rm(join(dir, 'apps/newapp/package.json'));
  git('add', '-A');
  git('commit', '-qm', 'remove newapp');

  await writeFile(join(dir, 'apps/newapp/package.json'), JSON.stringify({ name: 'newapp', version: '0.1.20261231' }));
  git('add', '.');
  git('commit', '-qm', 're-add newapp');
  const readdedSha = git('rev-parse', 'HEAD');

  assert.notEqual(readdedSha, addedSha);
  assert.equal(versionCommit('newapp', '0.1.20261231', { cwd: dir }), readdedSha);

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

test('attachReleaseCommits pins full commit SHAs and refuses missing or HEAD commits', () => {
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
});

test('buildReleasePlan enforces the same commit rule, ci.release, and published-version rules across all three modes', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const apps = [
    { id: 'published-app', version: '0.2.20261230', release: true },
    { id: 'fresh-app', version: '0.3.20261231', release: true },
    { id: 'draft-app', version: '0.1.20261231', release: true },
    { id: 'disabled-app', version: '0.1.20261231', release: false },
  ];
  const releases = [
    { tag_name: 'published-app-v0.2.20261230', draft: false, prerelease: false, assets: [{ name: 'published-app-0.2.20261230-web.zip' }] },
    { tag_name: 'draft-app-v0.1.20261231', draft: true, prerelease: false, assets: [] },
  ];
  const commits = { 'published-app': shaA, 'fresh-app': shaA, 'draft-app': shaB, 'disabled-app': shaB };
  const mockPlan = (ids) => () => ({
    has_release_apps: String(ids.length > 0),
    release_apps: JSON.stringify({ include: ids.map((app) => ({ app })) }),
  });

  // Explicit list naming an app with ci.release: false stops and names it with why.
  assert.throws(
    () => buildReleasePlan({
      appsInput: 'disabled-app',
      apps,
      releases,
      runAppPlan: mockPlan([]),
      resolveCommit: (id) => commits[id],
    }),
    /ci\.release disabled.*disabled-app/,
  );
  assert.throws(
    () => buildReleasePlan({
      appsInput: 'fresh-app,disabled-app',
      apps,
      releases,
      runAppPlan: mockPlan(['fresh-app']),
      resolveCommit: (id) => commits[id],
    }),
    /ci\.release disabled.*disabled-app/,
  );
  assert.throws(
    () => buildReleasePlan({
      appsInput: 'no-such-app',
      apps,
      releases,
      runAppPlan: mockPlan([]),
      resolveCommit: (id) => commits[id],
    }),
    /Unknown app id\(s\): no-such-app/,
  );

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

  // unreleased leaves ci.release: false apps out (via app-plan filtering) without failing.
  const unreleased = buildReleasePlan({
    appsInput: 'unreleased',
    apps,
    releases,
    runAppPlan: mockPlan(['fresh-app', 'draft-app']),
    resolveCommit: (id) => commits[id],
  });
  assert.deepEqual(unreleased.releaseApps.include.map((r) => r.app), ['fresh-app', 'draft-app']);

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

  // Published releases missing their web archive or holding a starter web archive are planned again in all three modes.
  const incompleteReleases = [
    { tag_name: 'missing-zip-v0.1.20261231', draft: false, prerelease: false, assets: [] },
    { tag_name: 'starter-zip-v0.1.20261231', draft: false, prerelease: false, assets: [{ name: 'starter-zip-0.1.20261231-web.zip', state: 'starter' }] },
  ];
  assert.equal(hasUploadedWebArchive(incompleteReleases[0], 'missing-zip', '0.1.20261231'), false);
  assert.equal(hasUploadedWebArchive(incompleteReleases[1], 'starter-zip', '0.1.20261231'), false);
  const incompleteApps = [
    { id: 'missing-zip', version: '0.1.20261231', release: true },
    { id: 'starter-zip', version: '0.1.20261231', release: true },
  ];
  for (const mode of ['unreleased', 'affected', 'missing-zip,starter-zip']) {
    const replanned = buildReleasePlan({
      appsInput: mode,
      apps: incompleteApps,
      releases: incompleteReleases,
      runAppPlan: mockPlan(['missing-zip', 'starter-zip']),
      resolveCommit: () => shaA,
    });
    assert.deepEqual(
      replanned.releaseApps.include.map((r) => r.app),
      ['missing-zip', 'starter-zip'],
      `mode ${mode} must plan published releases lacking an uploaded web archive`,
    );
  }

  // All three modes refuse when a targeted app has an unknown version commit.
  for (const mode of ['unreleased', 'affected', 'fresh-app']) {
    assert.throws(
      () => buildReleasePlan({
        appsInput: mode,
        apps: [{ id: 'fresh-app', version: '0.3.20261231', release: true }],
        releases: [],
        runAppPlan: mockPlan(['fresh-app']),
        resolveCommit: () => null,
      }),
      /fresh-app/,
      `mode ${mode} must refuse unknown commit`,
    );
  }
});

test('listRepositoryReleases paginates through gh api with 5xx retries and CLI refuses --github-output without --plan', async () => {
  const pages = [];
  let page1Fails = 0;
  const firstPage = Array.from({ length: 100 }, (_, i) => ({ tag_name: `app-v0.1.202601${String(i).padStart(2, '0')}` }));
  const secondPage = [{ tag_name: 'last-v0.1.20261231' }];
  const listed = await listRepositoryReleases({
    repo: 'neurodesk/webapps',
    baseDelayMs: 1,
    sleep: async () => {},
    log: () => {},
    gh: (args) => {
      pages.push(args);
      if (args[1].endsWith('&page=1')) {
        page1Fails += 1;
        if (page1Fails === 1) throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 502: Bad Gateway' });
        return JSON.stringify(firstPage);
      }
      return JSON.stringify(secondPage);
    },
  });
  assert.equal(listed.length, 101);
  assert.equal(pages.length, 3);

  let forbiddenCalls = 0;
  await assert.rejects(
    listRepositoryReleases({
      repo: 'neurodesk/webapps',
      baseDelayMs: 1,
      sleep: async () => {},
      log: () => {},
      gh: () => {
        forbiddenCalls += 1;
        throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 403: Forbidden' });
      },
    }),
    (error) => /HTTP 403/.test(error.stderr),
  );
  assert.equal(forbiddenCalls, 1);

  const script = fileURLToPath(new URL('../scripts/unreleased-apps.mjs', import.meta.url));
  const invalid = spawnSync(process.execPath, [script, '--github-output'], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /--github-output requires --plan/);
});
