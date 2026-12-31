import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACTIVE_RUN_STATUSES,
  dispatchNativeRelease,
  listActiveWorkflowRuns,
} from '../scripts/dispatch-native-release.mjs';
import { nativeReleases } from '../scripts/lib/native-releases.mjs';
import { buildReleasePlan } from '../scripts/lib/unreleased-apps.mjs';
import {
  assetMatchesLocal,
  hashFile,
  publishRelease,
  readReleaseWithDigests,
  readTagCommit,
  uploadAndVerifyFile,
} from '../scripts/release-upload.mjs';
import { stubCommand } from '../test-utils/stub-command.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const REPO = 'neurodesk/webapps';

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function ghError(stderr) {
  return Object.assign(new Error(`gh failed: ${stderr}`), { stderr, status: 1 });
}

/**
 * In-memory GitHub release/tag/actions state machine for exercising
 * scripts/release-upload.mjs and scripts/dispatch-native-release.mjs without network.
 */
function createFakeGitHub({ releases = {}, tags = {}, tagObjects = {}, runs = {}, onUpload = null } = {}) {
  const calls = [];
  const state = {
    releases: structuredClone(releases),
    tags: structuredClone(tags),
    tagObjects: structuredClone(tagObjects),
    runs: structuredClone(runs),
  };

  const gh = (args) => {
    calls.push(args);
    if (args[0] === 'release' && args[1] === 'view') {
      const tag = args[2];
      const rel = state.releases[tag];
      if (!rel) throw ghError('release not found');
      return JSON.stringify(rel);
    }
    if (args[0] === 'release' && args[1] === 'create') {
      const tag = args[2];
      const isDraft = args.includes('--draft');
      const targetIndex = args.indexOf('--target');
      const targetCommitish = targetIndex >= 0 ? args[targetIndex + 1] : '';
      state.releases[tag] = { isDraft, targetCommitish, assets: [] };
      if (!isDraft && !state.tags[tag]) {
        state.tags[tag] = { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: targetCommitish } };
      }
      return '';
    }
    if (args[0] === 'release' && args[1] === 'upload') {
      const tag = args[2];
      const filePath = args[3];
      const clobber = args.includes('--clobber');
      const rel = state.releases[tag];
      if (!rel) throw ghError('release not found');
      const name = basename(filePath);
      const exists = rel.assets.findIndex((item) => item.name === name);
      if (onUpload) {
        const custom = onUpload({ tag, filePath, name, clobber, rel, state });
        if (custom === 'handled') return '';
      }
      if (exists >= 0 && !clobber) throw ghError(`asset ${name} already exists`);
      const bytes = execFileSync(process.execPath, ['-e', `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(filePath)}))`]);
      const asset = { name, size: bytes.length, digest: `sha256:${sha256Hex(bytes)}`, state: 'uploaded' };
      if (exists >= 0) rel.assets[exists] = asset;
      else rel.assets.push(asset);
      return '';
    }
    if (args[0] === 'release' && args[1] === 'edit') {
      const tag = args[2];
      const rel = state.releases[tag];
      if (!rel) throw ghError('release not found');
      if (args.includes('--draft=false')) {
        rel.isDraft = false;
        const targetIndex = args.indexOf('--target');
        const sha = targetIndex >= 0 ? args[targetIndex + 1] : rel.targetCommitish;
        if (!state.tags[tag]) {
          state.tags[tag] = { ref: `refs/tags/${tag}`, object: { type: 'commit', sha } };
        }
      }
      return '';
    }
    if (args[0] === 'api') {
      const endpoint = args[1];
      const refPrefix = `repos/${REPO}/git/matching-refs/tags/`;
      if (endpoint.startsWith(refPrefix)) {
        const tag = decodeURIComponent(endpoint.slice(refPrefix.length));
        const match = state.tags[tag];
        return JSON.stringify(match ? [match] : []);
      }
      const tagObjPrefix = `repos/${REPO}/git/tags/`;
      if (endpoint.startsWith(tagObjPrefix)) {
        const sha = decodeURIComponent(endpoint.slice(tagObjPrefix.length));
        const obj = state.tagObjects[sha];
        if (!obj) throw ghError('HTTP 404: Not Found');
        return JSON.stringify(obj);
      }
      const runsMatch = /^repos\/[^/]+\/[^/]+\/actions\/workflows\/([^/]+)\/runs\?/.exec(endpoint);
      if (runsMatch) {
        const workflow = decodeURIComponent(runsMatch[1]);
        const query = new URLSearchParams(endpoint.split('?')[1] ?? '');
        const page = Number(query.get('page') ?? '1');
        if (page > 1) return JSON.stringify({ workflow_runs: [] });
        return JSON.stringify({ workflow_runs: state.runs[workflow] ?? [] });
      }
      throw new Error(`Unexpected gh api endpoint: ${endpoint}`);
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      const workflow = args[2];
      const refIndex = args.indexOf('--ref');
      const tag = refIndex >= 0 ? args[refIndex + 1] : '';
      state.runs[workflow] = [
        ...(state.runs[workflow] ?? []),
        { id: 9000 + calls.length, status: 'queued', head_branch: tag },
      ];
      return '';
    }
    throw new Error(`Unexpected gh command: ${args.join(' ')}`);
  };

  return { gh, calls, state };
}

test('publishRelease keeps an already-published web archive untouched without clobbering', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-published-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'new-build-with-different-zip-timestamp');

  const existingDigest = `sha256:${sha256Hex('original-published-bytes')}`;
  const fake = createFakeGitHub({
    releases: {
      'demo-v0.1.20261231': {
        isDraft: false,
        targetCommitish: SHA_A,
        assets: [{ name: 'demo-0.1.20261231-web.zip', size: 24, digest: existingDigest, state: 'uploaded' }],
      },
    },
  });
  const logs = [];
  const result = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    title: 'demo v0.1.20261231',
    files: [archive],
    repo: REPO,
    gh: fake.gh,
    log: (line) => logs.push(line),
  });

  assert.equal(result.status, 'unchanged');
  assert.deepEqual(result.kept, ['demo-0.1.20261231-web.zip']);
  assert.deepEqual(result.uploaded, []);
  assert.equal(fake.calls.some((call) => call[1] === 'upload' || call[1] === 'create' || call[1] === 'edit'), false);
  assert.equal(fake.state.releases['demo-v0.1.20261231'].assets[0].digest, existingDigest);
  assert.ok(logs.some((line) => /already has demo-0\.1\.20261231-web\.zip/i.test(line)));
});

test('publishRelease adds a missing web archive to a published release without --clobber and verifies digest', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-missing-asset-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'verified-web-zip-bytes');

  const fake = createFakeGitHub({
    releases: {
      'demo-v0.1.20261231': { isDraft: false, targetCommitish: SHA_A, assets: [] },
    },
    tags: {
      'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } },
    },
  });

  const result = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    title: 'demo v0.1.20261231',
    files: [archive],
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });

  assert.equal(result.status, 'added');
  assert.deepEqual(result.uploaded, ['demo-0.1.20261231-web.zip']);
  const uploadCalls = fake.calls.filter((call) => call[0] === 'release' && call[1] === 'upload');
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].includes('--clobber'), false);
  assert.equal(fake.state.releases['demo-v0.1.20261231'].assets[0].digest, `sha256:${sha256Hex('verified-web-zip-bytes')}`);

  // Refuses to attach a missing archive if the published release's tag points to another commit.
  const wrongTag = createFakeGitHub({
    releases: { 'demo-v0.1.20261231': { isDraft: false, targetCommitish: SHA_B, assets: [] } },
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_B } } },
  });
  await assert.rejects(
    publishRelease({
      tag: 'demo-v0.1.20261231',
      targetSha: SHA_A,
      title: 'demo v0.1.20261231',
      files: [archive],
      repo: REPO,
      gh: wrongTag.gh,
      log: () => {},
    }),
    new RegExp(SHA_B),
  );
  assert.equal(wrongTag.calls.some((call) => call[1] === 'upload'), false);
});

test('publishRelease completes a draft left by an interrupted run, replaces stale draft files and publishes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-draft-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  const notes = join(dir, 'demo-0.1.20261231-extra.txt');
  await writeFile(archive, 'complete-archive-bytes');
  await writeFile(notes, 'already-good-file');

  const fake = createFakeGitHub({
    releases: {
      'demo-v0.1.20261231': {
        isDraft: true,
        targetCommitish: SHA_A,
        assets: [
          { name: 'demo-0.1.20261231-web.zip', size: 5, digest: `sha256:${sha256Hex('stale')}`, state: 'uploaded' },
          { name: 'demo-0.1.20261231-extra.txt', size: 17, digest: `sha256:${sha256Hex('already-good-file')}`, state: 'uploaded' },
        ],
      },
    },
  });

  const result = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    title: 'demo v0.1.20261231',
    files: [archive, notes],
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });

  assert.equal(result.status, 'published-draft');
  assert.deepEqual(result.kept, ['demo-0.1.20261231-extra.txt']);
  assert.deepEqual(result.uploaded, ['demo-0.1.20261231-web.zip']);
  assert.equal(fake.state.releases['demo-v0.1.20261231'].isDraft, false);
  const editCall = fake.calls.find((call) => call[0] === 'release' && call[1] === 'edit');
  assert.deepEqual(editCall, ['release', 'edit', 'demo-v0.1.20261231', '--draft=false', '--target', SHA_A]);

  // Refuses to publish a draft targeting a different pinned commit.
  const mismatchedDraft = createFakeGitHub({
    releases: {
      'demo-v0.1.20261231': { isDraft: true, targetCommitish: SHA_B, assets: [] },
    },
  });
  await assert.rejects(
    publishRelease({
      tag: 'demo-v0.1.20261231',
      targetSha: SHA_A,
      title: 'demo v0.1.20261231',
      files: [archive],
      repo: REPO,
      gh: mismatchedDraft.gh,
      log: () => {},
    }),
    new RegExp(SHA_B),
  );
  assert.equal(mismatchedDraft.state.releases['demo-v0.1.20261231'].isDraft, true);
});

test('publishRelease handles a tag without a release only when it points to the pinned commit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-orphan-tag-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'orphan-tag-recovery-bytes');

  // Lightweight tag pointing to the pinned commit -> creates draft, uploads, verifies, publishes.
  const matching = createFakeGitHub({
    tags: {
      'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } },
    },
  });
  const created = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    title: 'demo v0.1.20261231',
    files: [archive],
    repo: REPO,
    gh: matching.gh,
    log: () => {},
  });
  assert.equal(created.status, 'created');
  assert.equal(matching.state.releases['demo-v0.1.20261231'].isDraft, false);

  // Annotated tag peeling to the pinned commit -> allowed.
  const annotated = createFakeGitHub({
    tags: {
      'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'tag', sha: SHA_C } },
    },
    tagObjects: {
      [SHA_C]: { object: { type: 'commit', sha: SHA_A } },
    },
  });
  assert.equal(readTagCommit(annotated.gh, 'demo-v0.1.20261231', { repo: REPO }), SHA_A);

  // Tag pointing to another commit -> refuses before creating any release.
  const wrongCommit = createFakeGitHub({
    tags: {
      'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_B } },
    },
  });
  await assert.rejects(
    publishRelease({
      tag: 'demo-v0.1.20261231',
      targetSha: SHA_A,
      title: 'demo v0.1.20261231',
      files: [archive],
      repo: REPO,
      gh: wrongCommit.gh,
      log: () => {},
    }),
    /existing tag points to/,
  );
  assert.equal(wrongCommit.calls.some((call) => call[1] === 'create' || call[1] === 'upload'), false);
});

test('publishRelease fails on API errors instead of treating them as a missing release', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-api-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'payload');

  for (const stderr of ['HTTP 500: Internal Server Error', 'HTTP 401: Bad credentials', 'HTTP 403: Forbidden', 'HTTP 404: repository not found', 'connection refused']) {
    const calls = [];
    const gh = (args) => {
      calls.push(args);
      throw ghError(stderr);
    };
    await assert.rejects(
      publishRelease({
        tag: 'demo-v0.1.20261231',
        targetSha: SHA_A,
        title: 'demo v0.1.20261231',
        files: [archive],
        repo: REPO,
        gh,
        log: () => {},
      }),
      (error) => error.stderr === stderr,
    );
    assert.equal(calls.length, 1, `API error (${stderr}) must stop immediately without creating a release`);
  }
});

test('uploadAndVerifyFile recovers from gh retry "already exists" only when size and SHA-256 match', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-verify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  const payload = 'large-archive-bytes-that-landed-on-attempt-1';
  await writeFile(archive, payload);
  const local = await hashFile(archive);

  // Case 1: gh retry fails with "already exists" after the exact bytes actually landed.
  const landed = createFakeGitHub({
    releases: { 'demo-v0.1.20261231': { isDraft: false, targetCommitish: SHA_A, assets: [] } },
    onUpload: ({ rel, name }) => {
      rel.assets.push({ name, size: local.size, digest: `sha256:${local.sha256}`, state: 'uploaded' });
      throw ghError('HTTP 422: Validation Failed (already_exists)');
    },
  });
  const logs = [];
  const verified = uploadAndVerifyFile({ gh: landed.gh, tag: 'demo-v0.1.20261231', local, clobber: false, log: (line) => logs.push(line) });
  assert.equal(assetMatchesLocal(verified, local), true);
  assert.ok(logs.some((line) => /verified .* after upload error/i.test(line)));

  // Case 2: gh fails with "already exists" and remote bytes have a DIFFERENT digest -> must fail!
  const corrupted = createFakeGitHub({
    releases: { 'demo-v0.1.20261231': { isDraft: false, targetCommitish: SHA_A, assets: [] } },
    onUpload: ({ rel, name }) => {
      rel.assets.push({ name, size: local.size, digest: `sha256:${'0'.repeat(64)}`, state: 'uploaded' });
      throw ghError('HTTP 422: Validation Failed (already_exists)');
    },
  });
  assert.throws(
    () => uploadAndVerifyFile({ gh: corrupted.gh, tag: 'demo-v0.1.20261231', local, clobber: false, log: () => {} }),
    /does not match local file/,
  );

  // Case 3: gh upload exits 0, but API reports wrong size -> must fail!
  const truncated = createFakeGitHub({
    releases: { 'demo-v0.1.20261231': { isDraft: true, targetCommitish: SHA_A, assets: [] } },
    onUpload: ({ rel, name }) => {
      rel.assets.push({ name, size: local.size - 1, digest: `sha256:${local.sha256}`, state: 'uploaded' });
      return 'handled';
    },
  });
  assert.throws(
    () => uploadAndVerifyFile({ gh: truncated.gh, tag: 'demo-v0.1.20261231', local, clobber: false, log: () => {} }),
    /does not match local file/,
  );

  // Case 4: readReleaseWithDigests fetches digest from asset.apiUrl when gh release view omits it.
  const fetched = readReleaseWithDigests((args) => {
    if (args[0] === 'release') {
      return JSON.stringify({
        isDraft: false,
        targetCommitish: SHA_A,
        assets: [{ name: local.name, size: local.size, apiUrl: 'https://api.github.com/repos/neurodesk/webapps/releases/assets/1' }],
      });
    }
    if (args[0] === 'api' && args[1].endsWith('/assets/1')) {
      return JSON.stringify({ name: local.name, size: local.size, digest: `sha256:${local.sha256}`, state: 'uploaded' });
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  }, 'demo-v0.1.20261231');
  assert.equal(assetMatchesLocal(fetched.assets[0], local), true);
});

test('dispatchNativeRelease starts builds only when files are missing and no run is active for that tag', () => {
  const portableSpec = {
    app: 'demo',
    run: 'input.nii.gz results',
    targets: {
      'linux-x64': { archive: 'tar.gz', executable: 'demo' },
      'macos-arm64': { archive: 'pkg', executable: 'demo' },
    },
  };
  const sources = nativeReleases(new Map([['demo', { packageDir: 'packages/demo', spec: portableSpec }]])).get('demo');
  const tag = 'demo-v0.2.20261231';

  // Missing files + no active run -> dispatches workflow.
  const missing = createFakeGitHub({
    releases: { [tag]: { isDraft: false, targetCommitish: SHA_A, assets: [{ name: 'demo-0.2.20261231-web.zip' }] } },
    runs: { 'demo-native.yml': [{ id: 101, status: 'completed', head_branch: tag }] },
  });
  const started = dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: missing.gh, log: () => {} });
  assert.deepEqual(started, { started: ['demo-native.yml'], skippedComplete: [], skippedActive: [] });

  // Active run (queued, waiting, in_progress, requested, pending) for the same tag -> skips dispatch!
  for (const status of ACTIVE_RUN_STATUSES) {
    const busy = createFakeGitHub({
      releases: { [tag]: { isDraft: false, targetCommitish: SHA_A, assets: [{ name: 'demo-0.2.20261231-web.zip' }] } },
      runs: { 'demo-native.yml': [{ id: 202, status, head_branch: tag }] },
    });
    assert.equal(listActiveWorkflowRuns({ gh: busy.gh, repo: REPO, workflow: 'demo-native.yml', tag }).length, 1);
    const res = dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: busy.gh, log: () => {} });
    assert.deepEqual(res, { started: [], skippedComplete: [], skippedActive: ['demo-native.yml'] }, status);
    assert.equal(busy.calls.some((call) => call[0] === 'workflow' && call[1] === 'run'), false, status);
  }

  // Active run on a DIFFERENT tag does not block this tag.
  const otherTag = createFakeGitHub({
    releases: { [tag]: { isDraft: false, targetCommitish: SHA_A, assets: [] } },
    runs: { 'demo-native.yml': [{ id: 303, status: 'in_progress', head_branch: 'demo-v0.1.20261201' }] },
  });
  const resOther = dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: otherTag.gh, log: () => {} });
  assert.deepEqual(resOther.started, ['demo-native.yml']);

  // All expected native files + validation receipts already present -> skips dispatch.
  const complete = createFakeGitHub({
    releases: {
      [tag]: {
        isDraft: false,
        targetCommitish: SHA_A,
        assets: [
          { name: 'demo-0.2.20261231-linux-x64.tar.gz' },
          { name: 'demo-0.2.20261231-linux-x64.tar.gz.validation.txt' },
          { name: 'demo-0.2.20261231-macos-arm64.pkg' },
          { name: 'demo-0.2.20261231-macos-arm64.pkg.validation.txt' },
        ],
      },
    },
  });
  const resComplete = dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: complete.gh, log: () => {} });
  assert.deepEqual(resComplete, { started: [], skippedComplete: ['demo-native.yml'], skippedActive: [] });
  assert.equal(complete.calls.some((call) => call[0] === 'workflow'), false);

  // Draft or missing release -> refuses to start native builds.
  const draft = createFakeGitHub({ releases: { [tag]: { isDraft: true, targetCommitish: SHA_A, assets: [] } } });
  assert.throws(
    () => dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: draft.gh, log: () => {} }),
    /still a draft/,
  );
  const absent = createFakeGitHub({});
  assert.throws(
    () => dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: absent.gh, log: () => {} }),
    /does not exist/,
  );
});

test('control case: first release of two apps, one with and one without native builds, and safe retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-control-two-apps-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nativeZip = join(dir, 'with-cli-0.1.20261231-web.zip');
  const webOnlyZip = join(dir, 'web-only-0.1.20261231-web.zip');
  await writeFile(nativeZip, 'with-cli-web-bundle');
  await writeFile(webOnlyZip, 'web-only-web-bundle');

  const natives = nativeReleases(new Map([
    ['with-cli', {
      packageDir: 'packages/with-cli',
      spec: {
        app: 'with-cli',
        run: 'input.nii.gz out',
        targets: {
          'linux-x64': { archive: 'tar.gz', executable: 'with-cli' },
          'macos-arm64': { archive: 'pkg', executable: 'with-cli' },
        },
      },
    }],
  ]));
  const apps = [
    { id: 'with-cli', version: '0.1.20261231' },
    { id: 'web-only', version: '0.1.20261231' },
  ];
  const commits = { 'with-cli': SHA_A, 'web-only': SHA_B };

  // 1. Plan first release of both apps.
  const plan = buildReleasePlan({
    appsInput: 'with-cli,web-only',
    apps,
    releases: [],
    natives,
    runAppPlan: () => ({
      has_release_apps: 'true',
      release_apps: JSON.stringify({ include: [{ app: 'with-cli' }, { app: 'web-only' }] }),
    }),
    resolveCommit: (id) => commits[id],
  });
  assert.equal(plan.hasReleaseApps, true);
  assert.deepEqual(plan.releaseApps.include, [
    { app: 'with-cli', commit: SHA_A },
    { app: 'web-only', commit: SHA_B },
  ]);

  // 2. Publish both apps on a clean fake GitHub and dispatch native builds.
  const fake = createFakeGitHub({});
  const pubNative = await publishRelease({
    tag: 'with-cli-v0.1.20261231',
    targetSha: SHA_A,
    title: 'with-cli v0.1.20261231',
    files: [nativeZip],
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });
  const pubWeb = await publishRelease({
    tag: 'web-only-v0.1.20261231',
    targetSha: SHA_B,
    title: 'web-only v0.1.20261231',
    files: [webOnlyZip],
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });
  assert.equal(pubNative.status, 'created');
  assert.equal(pubWeb.status, 'created');

  const dispatchWithCli = dispatchNativeRelease({
    app: 'with-cli',
    tag: 'with-cli-v0.1.20261231',
    sources: natives.get('with-cli'),
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });
  const dispatchWebOnly = dispatchNativeRelease({
    app: 'web-only',
    tag: 'web-only-v0.1.20261231',
    sources: natives.get('web-only') ?? [],
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });
  assert.deepEqual(dispatchWithCli.started, ['with-cli-native.yml']);
  assert.deepEqual(dispatchWebOnly.started, []);

  // 3. Retrying publish and native dispatch while with-cli-native.yml is queued replaces nothing and dispatches nothing twice.
  const retryPub = await publishRelease({
    tag: 'with-cli-v0.1.20261231',
    targetSha: SHA_A,
    title: 'with-cli v0.1.20261231',
    files: [nativeZip],
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });
  assert.equal(retryPub.status, 'unchanged');
  const retryDispatch = dispatchNativeRelease({
    app: 'with-cli',
    tag: 'with-cli-v0.1.20261231',
    sources: natives.get('with-cli'),
    repo: REPO,
    gh: fake.gh,
    log: () => {},
  });
  assert.deepEqual(retryDispatch, { started: [], skippedComplete: [], skippedActive: ['with-cli-native.yml'] });
});

test('release-upload CLI works end-to-end with a fake gh on PATH', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  const bytes = 'cli-e2e-zip-bytes';
  await writeFile(archive, bytes);
  const digest = `sha256:${sha256Hex(bytes)}`;
  const statePath = join(dir, 'state.json');
  await writeFile(statePath, JSON.stringify({ release: null, calls: [] }));

  const stub = stubCommand(dir, 'gh', `
const fs = require('node:fs');
const path = require('node:path');
const stateFile = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args);
if (args[0] === 'release' && args[1] === 'view') {
  if (!state.release) {
    fs.writeFileSync(stateFile, JSON.stringify(state));
    process.stderr.write('release not found\\n');
    process.exit(1);
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write(JSON.stringify(state.release));
} else if (args[0] === 'api' && args[1].includes('/git/matching-refs/tags/')) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write('[]');
} else if (args[0] === 'release' && args[1] === 'create') {
  state.release = { isDraft: args.includes('--draft'), targetCommitish: ${JSON.stringify(SHA_A)}, assets: [] };
  fs.writeFileSync(stateFile, JSON.stringify(state));
} else if (args[0] === 'release' && args[1] === 'upload') {
  state.release.assets.push({ name: path.basename(args[3]), size: ${bytes.length}, digest: ${JSON.stringify(digest)}, state: 'uploaded' });
  fs.writeFileSync(stateFile, JSON.stringify(state));
} else if (args[0] === 'release' && args[1] === 'edit') {
  state.release.isDraft = false;
  fs.writeFileSync(stateFile, JSON.stringify(state));
} else {
  process.stderr.write('unexpected gh args: ' + args.join(' '));
  process.exit(2);
}
`);

  const script = fileURLToPath(new URL('../scripts/release-upload.mjs', import.meta.url));
  const stdout = execFileSync(
    process.execPath,
    [script, '--tag', 'demo-v0.1.20261231', '--target', SHA_A, '--title', 'demo v0.1.20261231', '--generate-notes', archive],
    { encoding: 'utf8', env: { ...process.env, ...stub } },
  );
  assert.match(stdout, /created and published release/);
  const finalState = JSON.parse(await (await import('node:fs/promises')).readFile(statePath, 'utf8'));
  assert.equal(finalState.release.isDraft, false);
  assert.equal(finalState.release.assets[0].digest, digest);
});
