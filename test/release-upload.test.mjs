import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ACTIVE_RUN_STATUSES,
  DEFAULT_DISPATCH_POLL_DELAYS_MS,
  dispatchNativeRelease,
  listActiveWorkflowRuns,
  listWorkflowRunsForTag,
} from '../scripts/dispatch-native-release.mjs';
import { nativeReleases } from '../scripts/lib/native-releases.mjs';
import { buildReleasePlan } from '../scripts/lib/unreleased-apps.mjs';
import {
  assetMatchesLocal,
  attachReleaseSets,
  AUTO_DRAFT_MARKER,
  checkReleaseTarget,
  createGitHubRestClient,
  DEFAULT_RETRY_DELAYS_MS,
  GitHubApiError,
  groupAssetSets,
  hashFile,
  inspectComputeReleaseTarget,
  isAutoDraft,
  isUploadedAsset,
  listAllReleases,
  publishRelease,
  readPublishedReleaseByTag,
  readTagCommit,
  verifyChecksumText,
} from '../scripts/release-upload.mjs';
import { stubCommand } from '../test-utils/stub-command.mjs';

const execFileAsync = promisify(execFile);
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const REPO = 'neurodesk/webapps';
const FAST = { retryDelays: [5, 10, 20, 40], sleep: async () => {} };

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function ghCliError(stderr) {
  return Object.assign(new Error(`gh failed: ${stderr}`), { stderr, status: 1 });
}

/**
 * Stateful fake of the GitHub Releases & Git Refs REST APIs with fault-injection
 * switches for outdated reads, HTTP 500 before/after mutations, late digests,
 * starter assets, and pre-existing manual drafts.
 */
function createFakeGitHubRest({
  releases = [],
  tags = {},
  tagObjects = {},
  faults = {},
} = {}) {
  let nextReleaseId = 100;
  let nextAssetId = 500;
  const calls = [];
  const assetContents = new Map();
  const initialReleases = structuredClone(releases);
  for (const rel of initialReleases) {
    for (const asset of rel.assets ?? []) {
      if (asset.content !== undefined) {
        assetContents.set(String(asset.id), String(asset.content));
        delete asset.content;
      }
    }
  }
  const state = {
    releases: initialReleases,
    tags: structuredClone(tags),
    tagObjects: structuredClone(tagObjects),
    faults: structuredClone(faults),
  };

  function publishedForTag(tag) {
    return state.releases.find((release) => !release.draft && release.tag_name === tag) ?? null;
  }

  function releaseById(id) {
    return state.releases.find((release) => String(release.id) === String(id)) ?? null;
  }

  function formatRelease(release) {
    const clone = structuredClone(release);
    if (state.faults.lateDigestReads > 0 && (clone.assets ?? []).some((asset) => asset.state === 'uploaded')) {
      state.faults.lateDigestReads -= 1;
      for (const asset of clone.assets ?? []) {
        if (asset.state === 'uploaded') asset.digest = null;
      }
    }
    return clone;
  }

  const client = {
    apiBase: 'https://api.github.test',
    async request(method, path, { body } = {}) {
      calls.push({ method, path, body: body ? structuredClone(body) : undefined });

      // GET /repos/{repo}/releases/tags/{tag}
      const tagPrefix = `/repos/${REPO}/releases/tags/`;
      if (method === 'GET' && path.startsWith(tagPrefix)) {
        if (state.faults.getTagError) {
          const err = state.faults.getTagError;
          if (!state.faults.persistGetTagError) delete state.faults.getTagError;
          throw new GitHubApiError(`GET ${path}: HTTP ${err.status} ${err.message}`, { status: err.status, method, url: path });
        }
        if (state.faults.staleGetTag404 > 0) {
          state.faults.staleGetTag404 -= 1;
          throw new GitHubApiError(`GET ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
        }
        const tag = decodeURIComponent(path.slice(tagPrefix.length));
        const found = publishedForTag(tag);
        if (!found) {
          throw new GitHubApiError(`GET ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
        }
        return formatRelease(found);
      }

      // GET /repos/{repo}/releases?per_page=100&page=N
      if (method === 'GET' && path.startsWith(`/repos/${REPO}/releases?`)) {
        const query = new URLSearchParams(path.split('?')[1] || '');
        const perPage = Number(query.get('per_page') || 100);
        const page = Number(query.get('page') || 1);
        if (state.faults.listReleasesError && (!state.faults.listReleasesErrorPage || state.faults.listReleasesErrorPage === page)) {
          const err = state.faults.listReleasesError;
          if (!state.faults.persistListReleasesError) delete state.faults.listReleasesError;
          throw new GitHubApiError(`GET ${path}: HTTP ${err.status} ${err.message}`, { status: err.status, method, url: path });
        }
        const start = (page - 1) * perPage;
        return structuredClone(state.releases.slice(start, start + perPage));
      }

      // GET /repos/{repo}/releases/assets/{assetId}
      const assetPrefix = `/repos/${REPO}/releases/assets/`;
      if (method === 'GET' && path.startsWith(assetPrefix)) {
        const assetId = decodeURIComponent(path.slice(assetPrefix.length));
        for (const release of state.releases) {
          const asset = (release.assets ?? []).find((item) => String(item.id) === assetId);
          if (asset) {
            if (state.faults.starterSettlesOnAssetRead && asset.state === 'starter') {
              asset.state = 'uploaded';
              asset.digest = `sha256:${sha256Hex('already-settled-bytes')}`;
              asset.size = 21;
            }
            return structuredClone(asset);
          }
        }
        throw new GitHubApiError(`GET ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
      }

      // DELETE /repos/{repo}/releases/assets/{assetId}
      if (method === 'DELETE' && path.startsWith(assetPrefix)) {
        const assetId = decodeURIComponent(path.slice(assetPrefix.length));
        for (const release of state.releases) {
          const idx = (release.assets ?? []).findIndex((item) => String(item.id) === assetId);
          if (idx >= 0) {
            release.assets.splice(idx, 1);
            assetContents.delete(String(assetId));
            return null;
          }
        }
        throw new GitHubApiError(`DELETE ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
      }

      // GET /repos/{repo}/releases/{id}
      const relPrefix = `/repos/${REPO}/releases/`;
      if (method === 'GET' && path.startsWith(relPrefix)) {
        const id = decodeURIComponent(path.slice(relPrefix.length));
        if (state.faults.staleGetById404 > 0) {
          state.faults.staleGetById404 -= 1;
          throw new GitHubApiError(`GET ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
        }
        const found = releaseById(id);
        if (!found) {
          throw new GitHubApiError(`GET ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
        }
        const formatted = formatRelease(found);
        if (state.faults.staleDraftByIdReads > 0 && !formatted.draft) {
          state.faults.staleDraftByIdReads -= 1;
          formatted.draft = true;
        }
        if (state.faults.staleGetByIdHideReceiptReads > 0) {
          state.faults.staleGetByIdHideReceiptReads -= 1;
          formatted.assets = (formatted.assets ?? []).filter((asset) => !asset.name.endsWith('.validation.txt'));
        }
        return formatted;
      }

      // POST /repos/{repo}/releases
      if (method === 'POST' && path === `/repos/${REPO}/releases`) {
        if (state.faults.create500Before) {
          delete state.faults.create500Before;
          throw new GitHubApiError(`POST ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
        }
        if (!body.draft && publishedForTag(body.tag_name)) {
          throw new GitHubApiError(`POST ${path}: HTTP 422 Validation Failed`, {
            status: 422,
            data: { message: 'Validation Failed', errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }] },
            method,
            url: path,
          });
        }
        const id = nextReleaseId++;
        const created = {
          id,
          tag_name: body.tag_name,
          target_commitish: body.target_commitish,
          name: body.name,
          body: body.body ?? '',
          draft: Boolean(body.draft),
          generate_release_notes: Boolean(body.generate_release_notes),
          make_latest: body.make_latest ?? 'true',
          upload_url: `https://uploads.github.test/repos/${REPO}/releases/${id}/assets{?name,label}`,
          assets: [],
        };
        state.releases.push(created);
        if (state.faults.create500After) {
          delete state.faults.create500After;
          throw new GitHubApiError(`POST ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
        }
        return structuredClone(created);
      }

      // PATCH /repos/{repo}/releases/{id}
      if (method === 'PATCH' && path.startsWith(relPrefix)) {
        const id = decodeURIComponent(path.slice(relPrefix.length));
        const release = releaseById(id);
        if (!release) {
          throw new GitHubApiError(`PATCH ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
        }
        if (state.faults.publish500Before) {
          delete state.faults.publish500Before;
          throw new GitHubApiError(`PATCH ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
        }
        if (body.draft === false) {
          const otherPublished = publishedForTag(release.tag_name);
          if (otherPublished && otherPublished.id !== release.id) {
            throw new GitHubApiError(`PATCH ${path}: HTTP 422 Validation Failed`, {
              status: 422,
              data: { message: 'Validation Failed', errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }] },
              method,
              url: path,
            });
          }
          release.draft = false;
          if (body.target_commitish) release.target_commitish = body.target_commitish;
          if (body.body !== undefined) release.body = body.body;
          if (body.make_latest !== undefined) release.make_latest = body.make_latest;
          if (!state.tags[release.tag_name]) {
            state.tags[release.tag_name] = {
              ref: `refs/tags/${release.tag_name}`,
              object: { type: 'commit', sha: release.target_commitish },
            };
          }
        }
        if (state.faults.publish500After) {
          delete state.faults.publish500After;
          throw new GitHubApiError(`PATCH ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
        }
        return structuredClone(release);
      }

      // GET /repos/{repo}/git/matching-refs/tags/{tag}
      const refPrefix = `/repos/${REPO}/git/matching-refs/tags/`;
      if (method === 'GET' && path.startsWith(refPrefix)) {
        if (state.faults.tagRef500Before) {
          delete state.faults.tagRef500Before;
          throw new GitHubApiError(`GET ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
        }
        if (state.faults.tagRefError) {
          const err = state.faults.tagRefError;
          if (!state.faults.persistTagRefError) delete state.faults.tagRefError;
          throw new GitHubApiError(`GET ${path}: HTTP ${err.status} ${err.message}`, { status: err.status, method, url: path });
        }
        const tag = decodeURIComponent(path.slice(refPrefix.length));
        const match = state.tags[tag];
        return match ? [structuredClone(match)] : [];
      }

      // GET /repos/{repo}/git/tags/{sha}
      const gitTagPrefix = `/repos/${REPO}/git/tags/`;
      if (method === 'GET' && path.startsWith(gitTagPrefix)) {
        const sha = decodeURIComponent(path.slice(gitTagPrefix.length));
        const obj = state.tagObjects[sha];
        if (!obj) throw new GitHubApiError(`GET ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
        return structuredClone(obj);
      }

      throw new Error(`Unexpected REST request: ${method} ${path}`);
    },

    async uploadAsset(uploadUrl, local) {
      const match = /\/releases\/(\d+)\/assets$/.exec(uploadUrl);
      if (!match) throw new Error(`Unexpected uploadUrl: ${uploadUrl}`);
      const releaseId = Number(match[1]);
      calls.push({ method: 'UPLOAD', releaseId, name: local.name });
      const release = releaseById(releaseId);
      if (!release) {
        throw new GitHubApiError(`POST ${uploadUrl}: HTTP 404 Not Found`, { status: 404, method: 'POST', url: uploadUrl });
      }
      if (state.faults.upload500Before) {
        delete state.faults.upload500Before;
        throw new GitHubApiError(`POST ${uploadUrl}: HTTP 500 Internal Server Error`, { status: 500, method: 'POST', url: uploadUrl });
      }
      if (release.assets.some((item) => item.name === local.name)) {
        throw new GitHubApiError(`POST ${uploadUrl}: HTTP 422 Validation Failed`, {
          status: 422,
          data: { message: 'Validation Failed', errors: [{ resource: 'ReleaseAsset', code: 'already_exists', field: 'name' }] },
          method: 'POST',
          url: uploadUrl,
        });
      }
      const bytes = await readFile(local.path);
      const asset = {
        id: nextAssetId++,
        name: local.name,
        size: state.faults.corruptUploadedSize ? bytes.length - 1 : bytes.length,
        digest: state.faults.corruptUploadedDigest ? `sha256:${'0'.repeat(64)}` : `sha256:${sha256Hex(bytes)}`,
        state: state.faults.leaveStarterAsset ? 'starter' : 'uploaded',
      };
      delete state.faults.corruptUploadedSize;
      delete state.faults.corruptUploadedDigest;
      delete state.faults.leaveStarterAsset;
      release.assets.push(asset);
      assetContents.set(String(asset.id), bytes.toString('utf8'));

      if (state.faults.upload422After) {
        delete state.faults.upload422After;
        throw new GitHubApiError(`POST ${uploadUrl}: HTTP 422 Validation Failed`, {
          status: 422,
          data: { message: 'Validation Failed', errors: [{ resource: 'ReleaseAsset', code: 'already_exists', field: 'name' }] },
          method: 'POST',
          url: uploadUrl,
        });
      }
      if (state.faults.upload500After) {
        delete state.faults.upload500After;
        throw new GitHubApiError(`POST ${uploadUrl}: HTTP 500 Internal Server Error`, { status: 500, method: 'POST', url: uploadUrl });
      }
      return structuredClone(asset);
    },

    async downloadAssetText(repo, asset) {
      calls.push({ method: 'DOWNLOAD', assetId: asset.id, name: asset.name });
      if (state.faults.download500Before) {
        delete state.faults.download500Before;
        throw new GitHubApiError(`GET /repos/${repo}/releases/assets/${asset.id}: HTTP 500 Internal Server Error`, {
          status: 500,
          method: 'GET',
          url: `/repos/${repo}/releases/assets/${asset.id}`,
        });
      }
      const key = String(asset.id);
      if (!assetContents.has(key)) {
        throw new GitHubApiError(`GET /repos/${repo}/releases/assets/${asset.id}: HTTP 404 Not Found`, {
          status: 404,
          method: 'GET',
          url: `/repos/${repo}/releases/assets/${asset.id}`,
        });
      }
      return assetContents.get(key);
    },
  };

  return { client, calls, state, assetContents, publishedForTag, releaseById };
}

test('publishRelease leaves existing manual drafts untouched, publishes through its own fresh draft by ID, and honors --generate-notes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-manual-draft-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'fresh-archive-bytes');

  const manualDraft = {
    id: 77,
    tag_name: 'demo-v0.1.20261231',
    target_commitish: 'main',
    name: 'Manual WIP notes',
    draft: true,
    assets: [{ id: 701, name: 'demo-0.1.20261231-web.zip', size: 3, digest: `sha256:${sha256Hex('wip')}`, state: 'uploaded' }],
  };
  const fake = createFakeGitHubRest({ releases: [manualDraft] });
  const notices = [];

  const result = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    title: 'demo v0.1.20261231',
    generateNotes: false,
    files: [archive],
    repo: REPO,
    client: fake.client,
    log: () => {},
    notice: (msg) => notices.push(msg),
    ...FAST,
  });

  assert.equal(result.status, 'created');
  assert.notEqual(result.releaseId, 77);
  assert.ok(notices.some((msg) => msg.includes('#77') && msg.includes('untouched')));
  // Manual draft #77 was NEVER modified, uploaded to, published, or deleted!
  assert.deepEqual(fake.releaseById(77), manualDraft);
  assert.equal(fake.calls.some((call) => call.method === 'DELETE'), false);
  // Published release targets pinned commit SHA_A with generate_release_notes=false.
  const published = fake.publishedForTag('demo-v0.1.20261231');
  assert.equal(published.id, result.releaseId);
  assert.equal(published.target_commitish, SHA_A);
  assert.equal(published.generate_release_notes, false);

  // generateNotes: true sets generate_release_notes: true; passing both notesFile and generateNotes throws.
  const fakeWithNotes = createFakeGitHubRest({});
  await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    title: 'demo v0.1.20261231',
    generateNotes: true,
    files: [archive],
    repo: REPO,
    client: fakeWithNotes.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(fakeWithNotes.publishedForTag('demo-v0.1.20261231').generate_release_notes, true);
  await assert.rejects(
    publishRelease({
      tag: 'demo-v0.1.20261231',
      targetSha: SHA_A,
      notesFile: 'notes.md',
      generateNotes: true,
      files: [archive],
      repo: REPO,
      client: fakeWithNotes.client,
      ...FAST,
    }),
    /Cannot pass both --notes-file and --generate-notes/,
  );
});

test('publishRelease never replaces uploaded published assets even under outdated reads, and repairs starter or missing assets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-published-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'rebuilt-zip-different-timestamp');

  const originalDigest = `sha256:${sha256Hex('original-published-bytes')}`;
  const publishedRelease = {
    id: 42,
    tag_name: 'demo-v0.1.20261231',
    target_commitish: SHA_A,
    draft: false,
    upload_url: `https://uploads.github.test/repos/${REPO}/releases/42/assets{?name,label}`,
    assets: [{ id: 501, name: 'demo-0.1.20261231-web.zip', size: 24, digest: originalDigest, state: 'uploaded' }],
  };

  // Case 1: Normal retry on already published release -> keeps original bytes, zero mutations.
  const fake = createFakeGitHubRest({ releases: [publishedRelease] });
  const unchanged = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: fake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(unchanged.status, 'unchanged');
  assert.deepEqual(unchanged.kept, ['demo-0.1.20261231-web.zip']);
  assert.equal(fake.publishedForTag('demo-v0.1.20261231').assets[0].digest, originalDigest);
  assert.equal(fake.calls.some((c) => ['POST', 'PATCH', 'DELETE', 'UPLOAD'].includes(c.method)), false);

  // Case 2: Outdated GET /releases/tags/{tag} returns 404 even though #42 is already published!
  //         Script creates a fresh draft, tries PATCH draft=false -> 422 already_exists -> reads #42 -> keeps original bytes!
  const staleFake = createFakeGitHubRest({
    releases: [publishedRelease],
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } } },
    faults: { staleGetTag404: 1 },
  });
  const afterStale = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: staleFake.client,
    log: () => {},
    notice: () => {},
    ...FAST,
  });
  assert.equal(afterStale.status, 'unchanged');
  assert.equal(afterStale.releaseId, 42);
  assert.equal(staleFake.publishedForTag('demo-v0.1.20261231').assets[0].digest, originalDigest);

  // Case 3: Published release has a cut-off "starter" asset -> reads asset by ID, sees starter, deletes ONLY that asset ID, uploads cleanly.
  assert.equal(isUploadedAsset({ state: 'starter' }), false);
  assert.equal(isUploadedAsset({ state: 'uploaded' }), true);
  const starterFake = createFakeGitHubRest({
    releases: [{
      ...publishedRelease,
      assets: [{ id: 502, name: 'demo-0.1.20261231-web.zip', size: 0, digest: null, state: 'starter' }],
    }],
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } } },
  });
  const repaired = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: starterFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(repaired.status, 'added');
  assert.deepEqual(repaired.uploaded, ['demo-0.1.20261231-web.zip']);
  const assetGetIdx = starterFake.calls.findIndex((c) => c.method === 'GET' && c.path.endsWith('/releases/assets/502'));
  const assetDelIdx = starterFake.calls.findIndex((c) => c.method === 'DELETE' && c.path.endsWith('/releases/assets/502'));
  assert.ok(assetGetIdx >= 0 && assetDelIdx === assetGetIdx + 1, 'must read asset by ID immediately before deleting starter asset');
  assert.equal(starterFake.publishedForTag('demo-v0.1.20261231').assets[0].digest, `sha256:${sha256Hex('rebuilt-zip-different-timestamp')}`);

  // Case 4: Starter asset settles to "uploaded" right when read by ID -> MUST NOT delete or replace!
  const settledFake = createFakeGitHubRest({
    releases: [{
      ...publishedRelease,
      assets: [{ id: 503, name: 'demo-0.1.20261231-web.zip', size: 0, digest: null, state: 'starter' }],
    }],
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } } },
    faults: { starterSettlesOnAssetRead: true },
  });
  const keptSettled = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: settledFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(keptSettled.status, 'unchanged');
  assert.equal(settledFake.calls.some((c) => c.method === 'DELETE' || c.method === 'UPLOAD'), false);

  // Case 5: Published release missing archive -> adds it when tag matches SHA_A; refuses if tag points elsewhere.
  const missingFake = createFakeGitHubRest({
    releases: [{ ...publishedRelease, assets: [] }],
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } } },
  });
  const added = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: missingFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(added.status, 'added');
  assert.equal(missingFake.publishedForTag('demo-v0.1.20261231').assets[0].state, 'uploaded');

  const wrongTagFake = createFakeGitHubRest({
    releases: [{ ...publishedRelease, assets: [] }],
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_B } } },
  });
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: wrongTagFake.client, log: () => {}, ...FAST }),
    new RegExp(SHA_B),
  );
});

test('publishRelease fails safely and retries cleanly across HTTP 500 before/after create, upload, verify and publish', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-faults-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  const bytes = 'verified-release-bytes';
  await writeFile(archive, bytes);
  const expectedDigest = `sha256:${sha256Hex(bytes)}`;
  const local = await hashFile(archive);
  assert.equal(DEFAULT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0), 30000);

  // 1. Create fails HTTP 500 BEFORE taking effect -> recovers automatically in-process (and fails safely when retries are exhausted).
  const createBefore = createFakeGitHubRest({ faults: { create500Before: true } });
  const recoveredCreateBefore = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: createBefore.client, log: () => {}, ...FAST });
  assert.equal(recoveredCreateBefore.status, 'created');
  assert.equal(assetMatchesLocal(createBefore.publishedForTag('demo-v0.1.20261231').assets[0], local), true);

  const createExhausted = createFakeGitHubRest({ faults: { create500Before: true } });
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: createExhausted.client, log: () => {}, transientAttempts: 1, ...FAST }),
    /HTTP 500/,
  );
  assert.equal(createExhausted.publishedForTag('demo-v0.1.20261231'), null);
  const retryCreateExhausted = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: createExhausted.client, log: () => {}, ...FAST });
  assert.equal(retryCreateExhausted.status, 'created');

  // 2. Create fails HTTP 500 AFTER taking effect -> orphan draft left untouched; in-process retry creates fresh draft and publishes.
  const createAfter = createFakeGitHubRest({ faults: { create500After: true } });
  const recoveredCreateAfter = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: createAfter.client, log: () => {}, notice: () => {}, ...FAST });
  assert.equal(recoveredCreateAfter.status, 'created');
  assert.equal(createAfter.state.releases[0].draft, true, 'orphan draft stayed untouched');
  assert.equal(createAfter.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDigest);

  // 3. Upload fails HTTP 500 BEFORE taking effect -> recovers automatically in-process (and fails safely without publishing when retries are exhausted).
  const uploadBefore = createFakeGitHubRest({ faults: { upload500Before: true } });
  const recoveredUploadBefore = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: uploadBefore.client, log: () => {}, ...FAST });
  assert.equal(recoveredUploadBefore.status, 'created');
  assert.equal(uploadBefore.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDigest);

  const uploadExhausted = createFakeGitHubRest({ faults: { upload500Before: true } });
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: uploadExhausted.client, log: () => {}, transientAttempts: 1, ...FAST }),
    /failed to upload/,
  );
  assert.equal(uploadExhausted.publishedForTag('demo-v0.1.20261231'), null);
  const retryUploadExhausted = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: uploadExhausted.client, log: () => {}, notice: () => {}, ...FAST });
  assert.equal(retryUploadExhausted.status, 'created');
  assert.equal(uploadExhausted.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDigest);

  // 4. Upload fails HTTP 422 already_exists or HTTP 500 AFTER taking effect -> same run verifies name/size/digest and publishes!
  for (const faultKey of ['upload422After', 'upload500After']) {
    const fake = createFakeGitHubRest({ faults: { [faultKey]: true } });
    const res = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: fake.client, log: () => {}, ...FAST });
    assert.equal(res.status, 'created', faultKey);
    assert.equal(fake.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDigest, faultKey);
  }

  // 5. Digest appears late (2 null reads) + draft/publish read lag -> retries with growing delays and succeeds.
  const lagSleeps = [];
  const lagFake = createFakeGitHubRest({ faults: { staleGetById404: 1, lateDigestReads: 2, staleDraftByIdReads: 1, staleGetTag404: 1 } });
  // Note: staleGetTag404 is consumed on initial GET /releases/tags/{tag} (which is already 404).
  const lagRes = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: lagFake.client,
    log: () => {},
    retryDelays: [11, 22, 44, 88],
    sleep: async (ms) => { lagSleeps.push(ms); },
  });
  assert.equal(lagRes.status, 'created');
  assert.ok(lagSleeps.length >= 3, `expected retries for lag, slept ${JSON.stringify(lagSleeps)}`);

  // 6. Verify fails AT ONCE (zero retries) on wrong size or wrong digest of an uploaded asset -> draft unpublished; retry succeeds.
  for (const faultKey of ['corruptUploadedSize', 'corruptUploadedDigest']) {
    const slept = [];
    const bad = createFakeGitHubRest({ faults: { [faultKey]: true } });
    await assert.rejects(
      publishRelease({
        tag: 'demo-v0.1.20261231',
        targetSha: SHA_A,
        files: [archive],
        repo: REPO,
        client: bad.client,
        log: () => {},
        retryDelays: [100, 200],
        sleep: async (ms) => { slept.push(ms); },
      }),
      /does not match local file/,
    );
    assert.deepEqual(slept, [], `${faultKey}: wrong uploaded asset must fail immediately without sleeping`);
    assert.equal(bad.publishedForTag('demo-v0.1.20261231'), null, `${faultKey}: must not publish bad draft`);
    const retryBad = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: bad.client, log: () => {}, notice: () => {}, ...FAST });
    assert.equal(retryBad.status, 'created');
  }

  // 7. Publish (PATCH) fails HTTP 500 BEFORE taking effect -> retries PATCH on the same draft ID and publishes in-process
  //    (and fails safely leaving draft unpublished when retries are exhausted).
  const pubBefore = createFakeGitHubRest({ faults: { publish500Before: true } });
  const recoveredPubBefore = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: pubBefore.client, log: () => {}, ...FAST });
  assert.equal(recoveredPubBefore.status, 'created');
  assert.equal(pubBefore.calls.filter((c) => c.method === 'PATCH').length, 2, 'retries PATCH on the same draft ID');
  assert.equal(pubBefore.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDigest);

  const pubExhausted = createFakeGitHubRest({ faults: { publish500Before: true } });
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: pubExhausted.client, log: () => {}, transientAttempts: 1, ...FAST }),
    /failed to publish draft/,
  );
  assert.equal(pubExhausted.publishedForTag('demo-v0.1.20261231'), null);
  const retryPubExhausted = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: pubExhausted.client, log: () => {}, notice: () => {}, ...FAST });
  assert.equal(retryPubExhausted.status, 'created');
  assert.equal(pubExhausted.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDigest);

  // 8. Publish (PATCH) fails HTTP 500 AFTER taking effect -> same run re-reads by ID and by tag and confirms success!
  const pubAfter = createFakeGitHubRest({ faults: { publish500After: true } });
  const confirmed = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: pubAfter.client, log: () => {}, ...FAST });
  assert.equal(confirmed.status, 'created');
  assert.equal(pubAfter.calls.filter((c) => c.method === 'PATCH').length, 1, 'must not re-PATCH once server already published');
  assert.equal(pubAfter.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDigest);

  // 9. API error on initial GET /releases/tags/{tag}: client errors (401, 403) fail immediately;
  //    a single transient HTTP 500 recovers in-process; a persistent HTTP 500 exhausts retries without treating as 404.
  for (const status of [401, 403]) {
    const errFake = createFakeGitHubRest({ faults: { getTagError: { status, message: 'Forbidden' } } });
    await assert.rejects(
      publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: errFake.client, log: () => {}, ...FAST }),
      (error) => error.status === status,
    );
    assert.equal(errFake.calls.length, 1);
  }
  const transientGetFake = createFakeGitHubRest({ faults: { getTagError: { status: 500, message: 'Server Error' } } });
  const recoveredGet = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: transientGetFake.client, log: () => {}, ...FAST });
  assert.equal(recoveredGet.status, 'created');

  const persistGet500 = createFakeGitHubRest({ faults: { getTagError: { status: 500, message: 'Server Error' }, persistGetTagError: true } });
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: persistGet500.client, log: () => {}, transientAttempts: 3, ...FAST }),
    (error) => error.status === 500,
  );
  assert.equal(persistGet500.calls.length, 3);
  assert.equal(persistGet500.calls.some((call) => call.method === 'POST'), false);
});

test('publishRelease verifies lightweight and annotated orphan tags against pinned commit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-tags-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'orphan-tag-bytes');

  const annotated = createFakeGitHubRest({
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'tag', sha: SHA_C } } },
    tagObjects: { [SHA_C]: { object: { type: 'commit', sha: SHA_A } } },
  });
  assert.equal(await readTagCommit(annotated.client, REPO, 'demo-v0.1.20261231'), SHA_A);
  const res = await publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: annotated.client, log: () => {}, ...FAST });
  assert.equal(res.status, 'created');

  const wrong = createFakeGitHubRest({
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_B } } },
  });
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: wrong.client, log: () => {}, ...FAST }),
    /existing tag points to/,
  );
  assert.equal(wrong.calls.some((c) => c.method === 'POST'), false);
});

test('dispatchNativeRelease reads active runs BEFORE assets, handles starter assets, and polls failed dispatches without re-dispatching', async () => {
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
  assert.equal(DEFAULT_DISPATCH_POLL_DELAYS_MS.reduce((a, b) => a + b, 0), 60000);

  // 1. Order check: active runs MUST be queried BEFORE release assets!
  const order = [];
  const orderedGh = (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
      order.push('runs');
      return JSON.stringify({ workflow_runs: [] });
    }
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
      order.push('release');
      return JSON.stringify({ id: 1, draft: false, assets: [] });
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      order.push('dispatch');
      return '';
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  };
  const resOrder = await dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: orderedGh, log: () => {}, ...FAST });
  assert.deepEqual(resOrder.started, ['demo-native.yml']);
  assert.deepEqual(order, ['runs', 'release', 'dispatch']);

  // 2. Active runs (every active status) skip dispatch without even reading release assets.
  for (const status of ACTIVE_RUN_STATUSES) {
    const seen = [];
    const busyGh = (args) => {
      seen.push(args);
      if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
        return JSON.stringify({ workflow_runs: [{ id: 202, status, head_branch: tag }] });
      }
      throw new Error(`should not run ${args.join(' ')} when active`);
    };
    assert.equal((await listActiveWorkflowRuns({ gh: busyGh, repo: REPO, workflow: 'demo-native.yml', tag, sleep: async () => {}, log: () => {} })).length, 1);
    const res = await dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: busyGh, log: () => {}, ...FAST });
    assert.deepEqual(res, { started: [], skippedComplete: [], skippedActive: ['demo-native.yml'] }, status);
  }

  // 3. Starter native archive or starter receipt counts as missing and dispatches; complete uploaded assets skip.
  const makeReleaseGh = (assets) => (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) return JSON.stringify({ workflow_runs: [] });
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) return JSON.stringify({ id: 1, draft: false, assets });
    if (args[0] === 'workflow' && args[1] === 'run') return '';
    throw new Error(`unexpected: ${args.join(' ')}`);
  };
  const completeRes = await dispatchNativeRelease({
    app: 'demo',
    tag,
    sources,
    repo: REPO,
    gh: makeReleaseGh([
      { name: 'demo-0.2.20261231-linux-x64.tar.gz', state: 'uploaded' },
      { name: 'demo-0.2.20261231-linux-x64.tar.gz.validation.txt', state: 'uploaded' },
      { name: 'demo-0.2.20261231-macos-arm64.pkg', state: 'uploaded' },
      { name: 'demo-0.2.20261231-macos-arm64.pkg.validation.txt', state: 'uploaded' },
    ]),
    log: () => {},
    ...FAST,
  });
  assert.deepEqual(completeRes, { started: [], skippedComplete: ['demo-native.yml'], skippedActive: [] });

  const starterRes = await dispatchNativeRelease({
    app: 'demo',
    tag,
    sources,
    repo: REPO,
    gh: makeReleaseGh([
      { name: 'demo-0.2.20261231-linux-x64.tar.gz', state: 'uploaded' },
      { name: 'demo-0.2.20261231-linux-x64.tar.gz.validation.txt', state: 'uploaded' },
      { name: 'demo-0.2.20261231-macos-arm64.pkg', state: 'starter' },
      { name: 'demo-0.2.20261231-macos-arm64.pkg.validation.txt', state: 'uploaded' },
    ]),
    log: () => {},
    ...FAST,
  });
  assert.deepEqual(starterRes.started, ['demo-native.yml']);

  // 4. Dispatch fails AFTER GitHub queued the run -> polls for newly created run and confirms started without re-dispatching!
  const baseTime = Date.parse('2026-12-31T10:00:00Z');
  let runQueryCount = 0;
  let dispatchCount = 0;
  const pollSleeps = [];
  const dispatchAfterGh = (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
      runQueryCount += 1;
      // 1st call: pre-check (old completed run); 2nd call: right after dispatch (not visible yet); 3rd call: new run appears!
      const runs = runQueryCount >= 3
        ? [{ id: 888, status: 'queued', head_branch: tag, created_at: '2026-12-31T10:00:02Z' }]
        : [{ id: 100, status: 'completed', head_branch: tag, created_at: '2026-12-31T09:00:00Z' }];
      return JSON.stringify({ workflow_runs: runs });
    }
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
      return JSON.stringify({ id: 1, draft: false, assets: [] });
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      dispatchCount += 1;
      throw ghCliError('HTTP 500: Internal Server Error');
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  };
  const confirmed = await dispatchNativeRelease({
    app: 'demo',
    tag,
    sources,
    repo: REPO,
    gh: dispatchAfterGh,
    log: () => {},
    now: () => baseTime,
    retryDelays: [5, 10],
    dispatchPollDelays: [20, 40, 80],
    sleep: async (ms) => { pollSleeps.push(ms); },
  });
  assert.deepEqual(confirmed.started, ['demo-native.yml']);
  assert.equal(dispatchCount, 1, 'must never dispatch twice in the same job');
  assert.deepEqual(pollSleeps, [20]);
  assert.equal((await listWorkflowRunsForTag({ gh: dispatchAfterGh, repo: REPO, workflow: 'demo-native.yml', tag, sleep: async () => {}, log: () => {} })).length, 1);

  // 4b. Transient HTTP 502 on read-only active-run or release lookup retries cleanly without failing dispatch.
  let runs502 = 0;
  let rel502 = 0;
  const transientReadGh = (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
      runs502 += 1;
      if (runs502 === 1) throw ghCliError('HTTP 502: Bad Gateway');
      return JSON.stringify({ workflow_runs: [] });
    }
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
      rel502 += 1;
      if (rel502 === 1) throw ghCliError('HTTP 503: Service Unavailable');
      return JSON.stringify({ id: 1, draft: false, assets: [] });
    }
    if (args[0] === 'workflow' && args[1] === 'run') return '';
    throw new Error(`unexpected: ${args.join(' ')}`);
  };
  const resTransientRead = await dispatchNativeRelease({ app: 'demo', tag, sources, repo: REPO, gh: transientReadGh, log: () => {}, ...FAST });
  assert.deepEqual(resTransientRead.started, ['demo-native.yml']);
  assert.equal(runs502, 2);
  assert.equal(rel502, 2);

  // 5. Dispatch fails BEFORE queuing -> polls until exhausted, fails saying state is unknown, never dispatches again.
  let failedDispatchCount = 0;
  const unknownSleeps = [];
  const dispatchBeforeGh = (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) return JSON.stringify({ workflow_runs: [] });
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) return JSON.stringify({ id: 1, draft: false, assets: [] });
    if (args[0] === 'workflow' && args[1] === 'run') {
      failedDispatchCount += 1;
      throw ghCliError('HTTP 502: Bad Gateway');
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  };
  await assert.rejects(
    dispatchNativeRelease({
      app: 'demo',
      tag,
      sources,
      repo: REPO,
      gh: dispatchBeforeGh,
      log: () => {},
      now: () => baseTime,
      retryDelays: [5],
      dispatchPollDelays: [15, 30],
      sleep: async (ms) => { unknownSleeps.push(ms); },
    }),
    /dispatch state is unknown/,
  );
  assert.equal(failedDispatchCount, 1);
  assert.deepEqual(unknownSleeps, [15, 30]);

  // 6. Release propagation lag right after publishing (404 twice, then published) -> retries and dispatches.
  let relViews = 0;
  const lagSleeps = [];
  const lagRelGh = (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) return JSON.stringify({ workflow_runs: [] });
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
      relViews += 1;
      if (relViews < 3) throw ghCliError('gh: Not Found (HTTP 404)');
      return JSON.stringify({ id: 1, draft: false, assets: [] });
    }
    if (args[0] === 'workflow' && args[1] === 'run') return '';
    throw new Error(`unexpected: ${args.join(' ')}`);
  };
  const resLag = await dispatchNativeRelease({
    app: 'demo',
    tag,
    sources,
    repo: REPO,
    gh: lagRelGh,
    log: () => {},
    retryDelays: [10, 20, 40],
    sleep: async (ms) => { lagSleeps.push(ms); },
  });
  assert.deepEqual(resLag.started, ['demo-native.yml']);
  assert.deepEqual(lagSleeps, [10, 20]);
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
    { id: 'with-cli', version: '0.1.20261231', release: true },
    { id: 'web-only', version: '0.1.20261231', release: true },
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

  // 2. Publish both apps and dispatch native builds.
  const fake = createFakeGitHubRest({});
  const runs = {};
  const ghForDispatch = (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
      const workflow = decodeURIComponent(/\/actions\/workflows\/([^/]+)\/runs/.exec(args[1])[1]);
      return JSON.stringify({ workflow_runs: runs[workflow] ?? [] });
    }
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
      const tag = decodeURIComponent(args[1].split('/releases/tags/')[1]);
      const rel = fake.publishedForTag(tag);
      if (!rel) throw ghCliError('gh: Not Found (HTTP 404)');
      return JSON.stringify(rel);
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      const workflow = args[2];
      const tag = args[args.indexOf('--ref') + 1];
      runs[workflow] = [...(runs[workflow] ?? []), { id: 9001, status: 'queued', head_branch: tag }];
      return '';
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  };

  const pubNative = await publishRelease({
    tag: 'with-cli-v0.1.20261231',
    targetSha: SHA_A,
    title: 'with-cli v0.1.20261231',
    generateNotes: true,
    files: [nativeZip],
    repo: REPO,
    client: fake.client,
    log: () => {},
    ...FAST,
  });
  const pubWeb = await publishRelease({
    tag: 'web-only-v0.1.20261231',
    targetSha: SHA_B,
    title: 'web-only v0.1.20261231',
    generateNotes: true,
    files: [webOnlyZip],
    repo: REPO,
    client: fake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(pubNative.status, 'created');
  assert.equal(pubWeb.status, 'created');
  assert.equal((await readPublishedReleaseByTag(fake.client, REPO, 'with-cli-v0.1.20261231')).assets.length, 1);

  const dispatchWithCli = await dispatchNativeRelease({
    app: 'with-cli',
    tag: 'with-cli-v0.1.20261231',
    sources: natives.get('with-cli'),
    repo: REPO,
    gh: ghForDispatch,
    log: () => {},
    ...FAST,
  });
  const dispatchWebOnly = await dispatchNativeRelease({
    app: 'web-only',
    tag: 'web-only-v0.1.20261231',
    sources: natives.get('web-only') ?? [],
    repo: REPO,
    gh: ghForDispatch,
    log: () => {},
    ...FAST,
  });
  assert.deepEqual(dispatchWithCli.started, ['with-cli-native.yml']);
  assert.deepEqual(dispatchWebOnly.started, []);

  // 3. Safe retry while native build is queued: published web archive unchanged, native build not dispatched twice.
  const retryPub = await publishRelease({
    tag: 'with-cli-v0.1.20261231',
    targetSha: SHA_A,
    files: [nativeZip],
    repo: REPO,
    client: fake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(retryPub.status, 'unchanged');
  const retryDispatch = await dispatchNativeRelease({
    app: 'with-cli',
    tag: 'with-cli-v0.1.20261231',
    sources: natives.get('with-cli'),
    repo: REPO,
    gh: ghForDispatch,
    log: () => {},
    ...FAST,
  });
  assert.deepEqual(retryDispatch, { started: [], skippedComplete: [], skippedActive: ['with-cli-native.yml'] });
});

test('release-upload CLI streams uploads and publishes end-to-end against a loopback REST server', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-http-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  const bytes = Buffer.from('loopback-http-streamed-zip-bytes');
  await writeFile(archive, bytes);
  const digest = `sha256:${sha256Hex(bytes)}`;

  const releases = [];
  let port = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuf = Buffer.concat(chunks);
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(payload === null ? '' : JSON.stringify(payload));
    };

    if (req.method === 'GET' && url.pathname === `/repos/${REPO}/releases/tags/demo-v0.1.20261231`) {
      const pub = releases.find((r) => !r.draft && r.tag_name === 'demo-v0.1.20261231');
      return pub ? send(200, pub) : send(404, { message: 'Not Found' });
    }
    if (req.method === 'GET' && url.pathname === `/repos/${REPO}/git/matching-refs/tags/demo-v0.1.20261231`) {
      return send(200, []);
    }
    if (req.method === 'GET' && url.pathname === `/repos/${REPO}/releases`) {
      return send(200, releases);
    }
    if (req.method === 'POST' && url.pathname === `/repos/${REPO}/releases`) {
      const data = JSON.parse(bodyBuf.toString('utf8'));
      const created = {
        id: 201,
        tag_name: data.tag_name,
        target_commitish: data.target_commitish,
        draft: Boolean(data.draft),
        generate_release_notes: Boolean(data.generate_release_notes),
        upload_url: `http://127.0.0.1:${port}/uploads/repos/${REPO}/releases/201/assets{?name,label}`,
        assets: [],
      };
      releases.push(created);
      return send(201, created);
    }
    if (req.method === 'GET' && url.pathname === `/repos/${REPO}/releases/201`) {
      const rel = releases.find((r) => r.id === 201);
      return rel ? send(200, rel) : send(404, { message: 'Not Found' });
    }
    if (req.method === 'POST' && url.pathname === `/uploads/repos/${REPO}/releases/201/assets`) {
      const name = url.searchParams.get('name');
      const rel = releases.find((r) => r.id === 201);
      const asset = { id: 901, name, size: bodyBuf.length, digest: `sha256:${sha256Hex(bodyBuf)}`, state: 'uploaded' };
      rel.assets.push(asset);
      return send(201, asset);
    }
    if (req.method === 'PATCH' && url.pathname === `/repos/${REPO}/releases/201`) {
      const rel = releases.find((r) => r.id === 201);
      rel.draft = false;
      return send(200, rel);
    }
    return send(404, { message: `Unhandled ${req.method} ${url.pathname}` });
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  port = server.address().port;

  // Also test createGitHubRestClient directly against loopback (requires token).
  await assert.rejects(createGitHubRestClient({ token: '', apiBase: `http://127.0.0.1:${port}` }).request('GET', '/x'), /GH_TOKEN/);

  const script = fileURLToPath(new URL('../scripts/release-upload.mjs', import.meta.url));
  const { stdout } = await execFileAsync(
    process.execPath,
    [script, '--tag', 'demo-v0.1.20261231', '--target', SHA_A, '--title', 'demo v0.1.20261231', '--generate-notes', archive],
    {
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: 'test-token', GITHUB_API_URL: `http://127.0.0.1:${port}`, GITHUB_REPOSITORY: REPO },
    },
  );
  assert.match(stdout, /created and published release #201/);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].draft, false);
  assert.equal(releases[0].generate_release_notes, true);
  assert.equal(releases[0].assets[0].digest, digest);
  assert.equal(releases[0].assets[0].size, bytes.length);
});

test('deleteStarterAssetSafely re-checks asset state before every DELETE retry and reconciles 404 cleanup at both sites', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-delete-safety-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  const bytes = 'replacement-bytes';
  await writeFile(archive, bytes);
  const expectedDigest = `sha256:${sha256Hex(bytes)}`;

  // Site 1 (completePublishedRelease): DELETE returns 503 and asset settles to `uploaded` during backoff ->
  // retry MUST re-read state, refuse to DELETE again, and keep the uploaded asset untouched.
  const settledDigest = `sha256:${sha256Hex('settled-original-bytes')}`;
  const publishedSite = createFakeGitHubRest({
    releases: [{
      id: 701,
      tag_name: 'demo-v0.1.20261231',
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/701/assets{?name,label}`,
      assets: [{ id: 801, name: 'demo-0.1.20261231-web.zip', size: 0, digest: null, state: 'starter' }],
    }],
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } } },
  });
  let site1Deletes = 0;
  const site1Client = {
    apiBase: publishedSite.client.apiBase,
    uploadAsset: (...args) => publishedSite.client.uploadAsset(...args),
    async request(method, path, opts) {
      if (method === 'DELETE' && path.endsWith('/assets/801')) {
        site1Deletes += 1;
        // Asset settles to uploaded while DELETE returned 503.
        const asset = publishedSite.state.releases[0].assets[0];
        asset.state = 'uploaded';
        asset.size = 22;
        asset.digest = settledDigest;
        throw new GitHubApiError(`DELETE ${path}: HTTP 503 Service Unavailable`, { status: 503, method, url: path });
      }
      return publishedSite.client.request(method, path, opts);
    },
  };
  const site1Res = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: site1Client,
    log: () => {},
    ...FAST,
  });
  assert.equal(site1Res.status, 'unchanged');
  assert.deepEqual(site1Res.kept, ['demo-0.1.20261231-web.zip']);
  assert.equal(site1Deletes, 1, 'must never issue a second DELETE after asset settled to uploaded');
  assert.equal(publishedSite.state.releases[0].assets[0].digest, settledDigest);

  // Site 1b: DELETE removes the starter asset server-side then returns 503 -> retry re-reads 404,
  // treats cleanup as complete, and uploads cleanly.
  const vanishedSite = createFakeGitHubRest({
    releases: [{
      id: 702,
      tag_name: 'demo-v0.1.20261231',
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/702/assets{?name,label}`,
      assets: [{ id: 802, name: 'demo-0.1.20261231-web.zip', size: 0, digest: null, state: 'starter' }],
    }],
    tags: { 'demo-v0.1.20261231': { ref: 'refs/tags/demo-v0.1.20261231', object: { type: 'commit', sha: SHA_A } } },
  });
  let vanishedDeletes = 0;
  const vanishedClient = {
    apiBase: vanishedSite.client.apiBase,
    uploadAsset: (...args) => vanishedSite.client.uploadAsset(...args),
    async request(method, path, opts) {
      if (method === 'DELETE' && path.endsWith('/assets/802')) {
        vanishedDeletes += 1;
        vanishedSite.state.releases[0].assets = [];
        throw new GitHubApiError(`DELETE ${path}: HTTP 503 Service Unavailable`, { status: 503, method, url: path });
      }
      return vanishedSite.client.request(method, path, opts);
    },
  };
  const vanishedRes = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: vanishedClient,
    log: () => {},
    ...FAST,
  });
  assert.equal(vanishedRes.status, 'added');
  assert.equal(vanishedDeletes, 1);
  assert.equal(vanishedSite.state.releases[0].assets[0].digest, expectedDigest);

  // Site 2 (uploadAndVerifyById): upload fails 503 leaving a starter asset; DELETE returns 503 and
  // the asset settles to `uploaded` with matching digest during backoff -> preserves asset without second DELETE.
  const draftSite = createFakeGitHubRest({});
  let site2Uploads = 0;
  let site2Deletes = 0;
  const site2Client = {
    apiBase: draftSite.client.apiBase,
    async request(method, path, opts) {
      if (method === 'DELETE' && path.includes('/releases/assets/')) {
        site2Deletes += 1;
        const asset = draftSite.state.releases[0].assets[0];
        asset.state = 'uploaded';
        asset.size = bytes.length;
        asset.digest = expectedDigest;
        throw new GitHubApiError(`DELETE ${path}: HTTP 503 Service Unavailable`, { status: 503, method, url: path });
      }
      return draftSite.client.request(method, path, opts);
    },
    async uploadAsset(uploadUrl, local) {
      site2Uploads += 1;
      if (site2Uploads === 1) {
        draftSite.state.releases[0].assets.push({ id: 803, name: local.name, size: 0, digest: null, state: 'starter' });
        throw new GitHubApiError(`POST ${uploadUrl}: HTTP 503 Service Unavailable`, { status: 503, method: 'POST', url: uploadUrl });
      }
      return draftSite.client.uploadAsset(uploadUrl, local);
    },
  };
  const site2Res = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: site2Client,
    log: () => {},
    ...FAST,
  });
  assert.equal(site2Res.status, 'created');
  assert.equal(site2Deletes, 1, 'uploadAndVerifyById must not issue a second DELETE once asset settled');
  assert.equal(site2Uploads, 1, 'settled matching asset skips redundant upload');
});

test('PATCH retry revalidates draft tag and assets, upload propagates permanent verify errors, and nested sleeps stay bounded', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-invariants-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  const bytes = 'invariant-check-bytes';
  await writeFile(archive, bytes);

  // 1. Draft asset removed after first PATCH 500 -> must refuse to issue a second PATCH!
  const missingAssetDraft = createFakeGitHubRest({});
  let missingPatches = 0;
  const missingAssetClient = {
    apiBase: missingAssetDraft.client.apiBase,
    uploadAsset: (...args) => missingAssetDraft.client.uploadAsset(...args),
    async request(method, path, opts) {
      if (method === 'PATCH') {
        missingPatches += 1;
        if (missingPatches === 1) {
          missingAssetDraft.state.releases[0].assets = [];
          throw new GitHubApiError(`PATCH ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
        }
      }
      return missingAssetDraft.client.request(method, path, opts);
    },
  };
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: missingAssetClient, log: () => {}, ...FAST }),
    /refusing to publish draft/,
  );
  assert.equal(missingPatches, 1, 'must not retry PATCH after draft asset disappeared');
  assert.equal(missingAssetDraft.state.releases[0].draft, true);

  // 2. Draft renamed to another tag after first PATCH 500 -> must refuse to retry PATCH!
  const renamedDraft = createFakeGitHubRest({});
  let renamedPatches = 0;
  const renamedClient = {
    apiBase: renamedDraft.client.apiBase,
    uploadAsset: (...args) => renamedDraft.client.uploadAsset(...args),
    async request(method, path, opts) {
      if (method === 'PATCH') {
        renamedPatches += 1;
        if (renamedPatches === 1) {
          renamedDraft.state.releases[0].tag_name = 'other-app-v9.9.9';
          throw new GitHubApiError(`PATCH ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
        }
      }
      return renamedDraft.client.request(method, path, opts);
    },
  };
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: renamedClient, log: () => {}, ...FAST }),
    /unexpected tag_name "other-app-v9\.9\.9"/,
  );
  assert.equal(renamedPatches, 1, 'must not retry PATCH after draft tag_name changed');
  assert.equal(renamedDraft.state.releases[0].draft, true);

  // 2b. Draft published under unexpected tag_name after PATCH 500 -> final confirmation rejects it!
  const renamedPublished = createFakeGitHubRest({});
  const renamedPubClient = {
    apiBase: renamedPublished.client.apiBase,
    uploadAsset: (...args) => renamedPublished.client.uploadAsset(...args),
    async request(method, path, opts) {
      if (method === 'PATCH') {
        renamedPublished.state.releases[0].tag_name = 'wrong-tag-v1';
        renamedPublished.state.releases[0].draft = false;
        throw new GitHubApiError(`PATCH ${path}: HTTP 500 Internal Server Error`, { status: 500, method, url: path });
      }
      return renamedPublished.client.request(method, path, opts);
    },
  };
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: renamedPubClient, log: () => {}, ...FAST }),
    /unexpected tag_name "wrong-tag-v1"/,
  );

  // 2c. Concurrent published release on `tag` must NOT mask our draft being published under a wrong tag
  //     (covering PATCH 200, PATCH 503, and stale draft or 404 reads on the first GET by ID).
  for (const scenario of [
    { patchStatus: 200, firstGetById: 'current' },
    { patchStatus: 200, firstGetById: 'persistent-stale-draft' },
    { patchStatus: 200, firstGetById: 'persistent-404' },
    { patchStatus: 200, firstGetById: 'stale-draft', omitPatchTag: true },
    { patchStatus: 503, firstGetById: 'current' },
    { patchStatus: 503, firstGetById: 'stale-draft' },
    { patchStatus: 503, firstGetById: '404' },
  ]) {
    const concurrentWrongTag = createFakeGitHubRest({});
    let postPatchGets = 0;
    let sawPatch = false;
    let staleDraftSnapshot = null;
    const concurrentWrongClient = {
      apiBase: concurrentWrongTag.client.apiBase,
      uploadAsset: (...args) => concurrentWrongTag.client.uploadAsset(...args),
      async request(method, path, opts) {
        if (method === 'PATCH') {
          sawPatch = true;
          const draft = concurrentWrongTag.state.releases[0];
          staleDraftSnapshot = structuredClone(draft);
          draft.tag_name = 'hijacked-tag-v1';
          draft.draft = false;
          concurrentWrongTag.state.releases.push({
            id: 999,
            tag_name: 'demo-v0.1.20261231',
            target_commitish: SHA_A,
            draft: false,
            upload_url: `https://uploads.github.test/repos/${REPO}/releases/999/assets{?name,label}`,
            assets: structuredClone(draft.assets),
          });
          if (scenario.patchStatus === 503) {
            throw new GitHubApiError(`PATCH ${path}: HTTP 503 Service Unavailable`, { status: 503, method, url: path });
          }
          const resp = structuredClone(draft);
          if (scenario.omitPatchTag) delete resp.tag_name;
          return resp;
        }
        if (sawPatch && method === 'GET' && path === `/repos/${REPO}/releases/${concurrentWrongTag.state.releases[0].id}`) {
          postPatchGets += 1;
          if (scenario.firstGetById === 'persistent-stale-draft' || (postPatchGets === 1 && scenario.firstGetById === 'stale-draft')) {
            return structuredClone(staleDraftSnapshot);
          }
          if (scenario.firstGetById === 'persistent-404' || (postPatchGets === 1 && scenario.firstGetById === '404')) {
            throw new GitHubApiError(`GET ${path}: HTTP 404 Not Found`, { status: 404, method, url: path });
          }
        }
        return concurrentWrongTag.client.request(method, path, opts);
      },
    };
    await assert.rejects(
      publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: concurrentWrongClient, log: () => {}, ...FAST }),
      /unexpected tag_name "hijacked-tag-v1"/,
      `${JSON.stringify(scenario)}: wrong-tag publication of our draft must not be masked by a concurrent release`,
    );
  }

  // 3. Upload returns 503 after landing on server with delayed digest (> 3 s) -> keeps polling within 30 s budget without re-uploading!
  const delayedDigestFake = createFakeGitHubRest({});
  let delayedUploadCalls = 0;
  let delayedSleptMs = 0;
  const expectedDelayedDigest = `sha256:${sha256Hex(bytes)}`;
  const delayedDigestClient = {
    apiBase: delayedDigestFake.client.apiBase,
    async request(method, path, opts) {
      if (delayedUploadCalls > 0 && method === 'GET' && path.startsWith(`/repos/${REPO}/releases/`)) {
        const rel = await delayedDigestFake.client.request(method, path, opts);
        if (delayedSleptMs < 4000) {
          for (const asset of rel.assets ?? []) asset.digest = null;
        }
        return rel;
      }
      return delayedDigestFake.client.request(method, path, opts);
    },
    async uploadAsset(uploadUrl, local) {
      delayedUploadCalls += 1;
      await delayedDigestFake.client.uploadAsset(uploadUrl, local);
      throw new GitHubApiError(`POST ${uploadUrl}: HTTP 503 Service Unavailable`, { status: 503, method: 'POST', url: uploadUrl });
    },
  };
  const delayedRes = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [archive],
    repo: REPO,
    client: delayedDigestClient,
    log: () => {},
    retryDelays: DEFAULT_RETRY_DELAYS_MS,
    sleep: async (ms) => { delayedSleptMs += ms; },
  });
  assert.equal(delayedRes.status, 'created');
  assert.equal(delayedUploadCalls, 1, 'delayed digest after server-side upload must not trigger a second upload');
  assert.ok(delayedSleptMs >= 4000 && delayedSleptMs <= 30000, `slept ${delayedSleptMs}ms waiting for delayed digest`);
  assert.equal(delayedDigestFake.publishedForTag('demo-v0.1.20261231').assets[0].digest, expectedDelayedDigest);

  // 4. Upload returns 503 followed by verification GET returning 403 -> propagates 403 immediately, no second upload!
  const forbiddenVerify = createFakeGitHubRest({});
  let uploadCalls403 = 0;
  let sawUpload = false;
  const forbiddenVerifyClient = {
    apiBase: forbiddenVerify.client.apiBase,
    async request(method, path, opts) {
      if (sawUpload && method === 'GET' && path.startsWith(`/repos/${REPO}/releases/`)) {
        throw new GitHubApiError(`GET ${path}: HTTP 403 Forbidden`, { status: 403, method, url: path });
      }
      return forbiddenVerify.client.request(method, path, opts);
    },
    async uploadAsset(uploadUrl) {
      uploadCalls403 += 1;
      sawUpload = true;
      throw new GitHubApiError(`POST ${uploadUrl}: HTTP 503 Service Unavailable`, { status: 503, method: 'POST', url: uploadUrl });
    },
  };
  await assert.rejects(
    publishRelease({ tag: 'demo-v0.1.20261231', targetSha: SHA_A, files: [archive], repo: REPO, client: forbiddenVerifyClient, log: () => {}, ...FAST }),
    (error) => error.status === 403,
  );
  assert.equal(uploadCalls403, 1, 'permanent 403 verification error must stop immediately without re-uploading');

  // 5. Nested upload + GET retries exercise multiple upload attempts and stay within the documented 30 s budget.
  const budgetFake = createFakeGitHubRest({});
  let budgetSleptMs = 0;
  let budgetUploads = 0;
  let budgetGets = 0;
  const budgetClient = {
    apiBase: budgetFake.client.apiBase,
    async request(method, path, opts) {
      if (budgetUploads > 0 && method === 'GET' && path.startsWith(`/repos/${REPO}/releases/`)) {
        budgetGets += 1;
        if (budgetGets % 2 === 1) {
          throw new GitHubApiError(`GET ${path}: HTTP 502 Bad Gateway`, { status: 502, method, url: path });
        }
      }
      return budgetFake.client.request(method, path, opts);
    },
    async uploadAsset(uploadUrl) {
      budgetUploads += 1;
      throw new GitHubApiError(`POST ${uploadUrl}: HTTP 503 Service Unavailable`, { status: 503, method: 'POST', url: uploadUrl });
    },
  };
  await assert.rejects(
    publishRelease({
      tag: 'demo-v0.1.20261231',
      targetSha: SHA_A,
      files: [archive],
      repo: REPO,
      client: budgetClient,
      log: () => {},
      retryDelays: DEFAULT_RETRY_DELAYS_MS,
      sleep: async (ms) => { budgetSleptMs += ms; },
    }),
    /failed to upload|HTTP 502/,
  );
  assert.ok(budgetUploads >= 2, `expected multiple upload attempts, got ${budgetUploads}`);
  assert.ok(budgetSleptMs <= 30000, `nested upload retries slept ${budgetSleptMs}ms (> 30000ms budget)`);
});

test('dispatchNativeRelease ignores pre-existing recent completed runs, passes --repo on dispatch, and caps nested poll sleep', async (t) => {
  const portableSpec = {
    app: 'demo',
    run: 'input.nii.gz results',
    targets: { 'linux-x64': { archive: 'tar.gz', executable: 'demo' } },
  };
  const sources = nativeReleases(new Map([['demo', { packageDir: 'packages/demo', spec: portableSpec }]])).get('demo');
  const tag = 'demo-v0.2.20261231';
  const baseTime = Date.parse('2026-12-31T10:00:00Z');

  // 1. Pre-existing completed failed run created 2 s before dispatch must NEVER confirm a failed 403 or 500 dispatch!
  for (const errText of ['HTTP 403: Forbidden', 'HTTP 500: Internal Server Error']) {
    const recentFailedRun = { id: 555, status: 'completed', conclusion: 'failure', head_branch: tag, created_at: '2026-12-31T09:59:58Z' };
    const staleConfirmGh = (args) => {
      if (args[0] === 'api' && args[1].includes('/actions/workflows/')) return JSON.stringify({ workflow_runs: [recentFailedRun] });
      if (args[0] === 'api' && args[1].includes('/releases/tags/')) return JSON.stringify({ id: 1, draft: false, assets: [] });
      if (args[0] === 'workflow' && args[1] === 'run') throw ghCliError(errText);
      throw new Error(`unexpected: ${args.join(' ')}`);
    };
    await assert.rejects(
      dispatchNativeRelease({
        app: 'demo',
        tag,
        sources,
        repo: 'other-org/other-repo',
        gh: staleConfirmGh,
        log: () => {},
        now: () => baseTime,
        retryDelays: [5],
        dispatchPollDelays: [10, 20],
        sleep: async () => {},
      }),
      /failed to dispatch/,
      `${errText}: pre-existing completed run must not falsely confirm failed dispatch`,
    );
  }

  // 2. Nested read 502s during dispatch confirmation poll stay within the documented 60 s sleep budget.
  let pollSleptMs = 0;
  let pollPhase = false;
  const nestedPollGh = (args) => {
    if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
      if (pollPhase) throw ghCliError('HTTP 502: Bad Gateway');
      return JSON.stringify({ workflow_runs: [] });
    }
    if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
      return JSON.stringify({ id: 1, draft: false, assets: [] });
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      pollPhase = true;
      throw ghCliError('HTTP 500: Internal Server Error');
    }
    throw new Error(`unexpected: ${args.join(' ')}`);
  };
  await assert.rejects(
    dispatchNativeRelease({
      app: 'demo',
      tag,
      sources,
      repo: REPO,
      gh: nestedPollGh,
      log: () => {},
      now: () => baseTime,
      retryDelays: DEFAULT_RETRY_DELAYS_MS,
      dispatchPollDelays: DEFAULT_DISPATCH_POLL_DELAYS_MS,
      sleep: async (ms) => { pollSleptMs += ms; },
    }),
    /dispatch state is unknown/,
  );
  assert.ok(pollSleptMs <= 60000, `nested dispatch confirmation slept ${pollSleptMs}ms (> 60000ms budget)`);

  // 3. CLI `--repo owner/other` flows through to both API reads AND `gh workflow run --repo owner/other`.
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-cli-repo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logFile = join(dir, 'gh.log');
  const stub = stubCommand(dir, 'gh', `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');
if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
  process.stdout.write(JSON.stringify({ workflow_runs: [] }));
} else if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
  process.stdout.write(JSON.stringify({ id: 1, draft: false, assets: [] }));
}
`);
  const script = fileURLToPath(new URL('../scripts/dispatch-native-release.mjs', import.meta.url));
  await execFileAsync(process.execPath, [script, 'greedy', 'greedy-v0.1.20261231', '--repo', 'owner/other'], {
    env: { ...process.env, ...stub },
  });
  const recorded = (await readFile(logFile, 'utf8')).trim().split(/\r?\n/);
  assert.ok(recorded.some((line) => line.startsWith('api repos/owner/other/actions/workflows/greedy-native.yml/runs?')));
  assert.ok(recorded.some((line) => line === 'api repos/owner/other/releases/tags/greedy-v0.1.20261231'));
  assert.ok(recorded.some((line) => line === 'workflow run greedy-native.yml --repo owner/other --ref greedy-v0.1.20261231 -f sign_release=true'));
});

async function writeArchiveSet(dir, archiveName, archiveBody, { receiptNames = [`${archiveName}.validation.txt`], receiptBody = null, checksumBody = null } = {}) {
  const archivePath = join(dir, archiveName);
  await writeFile(archivePath, archiveBody);
  const digest = sha256Hex(archiveBody);
  const checksumPath = join(dir, `${archiveName}.sha256`);
  await writeFile(checksumPath, checksumBody ?? `${digest}  ${archiveName}\n`);
  const receiptPaths = [];
  for (const name of receiptNames) {
    const receiptPath = join(dir, name);
    await writeFile(receiptPath, receiptBody ?? `PASS\nsha256: ${digest}  ${archiveName}\n`);
    receiptPaths.push(receiptPath);
  }
  return {
    archiveName,
    digest,
    size: Buffer.byteLength(archiveBody),
    files: [archivePath, checksumPath, ...receiptPaths],
  };
}

function makeRemoteSet(archiveName, archiveBody, startId = 600, { includeChecksum = true, includeReceipt = true, receiptOverride = null, checksumOverride = null } = {}) {
  const digest = sha256Hex(archiveBody);
  const assets = [
    {
      id: startId,
      name: archiveName,
      size: Buffer.byteLength(archiveBody),
      digest: `sha256:${digest}`,
      state: 'uploaded',
      content: archiveBody,
    },
  ];
  if (includeChecksum) {
    const content = checksumOverride ?? `${digest}  ${archiveName}\n`;
    assets.push({
      id: startId + 1,
      name: `${archiveName}.sha256`,
      size: Buffer.byteLength(content),
      digest: `sha256:${sha256Hex(content)}`,
      state: 'uploaded',
      content,
    });
  }
  if (includeReceipt) {
    const content = receiptOverride ?? `PASS\nsha256: ${digest}  ${archiveName}\n`;
    assets.push({
      id: startId + 2,
      name: `${archiveName}.validation.txt`,
      size: Buffer.byteLength(content),
      digest: `sha256:${sha256Hex(content)}`,
      state: 'uploaded',
      content,
    });
  }
  return { digest, assets };
}

test('attachReleaseSets uploads three platforms plus Greedy npm set with receipts last and rejects orphan files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'attach-sets-normal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tag = 'greedy-v0.11.20261230';
  const linux = await writeArchiveSet(dir, 'greedy-0.11.20261230-linux-x64.tar.gz', 'linux-bytes');
  const win = await writeArchiveSet(dir, 'greedy-0.11.20261230-windows-x64.zip', 'win-bytes');
  const mac = await writeArchiveSet(dir, 'greedy-0.11.20261230-macos-arm64.pkg', 'mac-bytes');
  const npm = await writeArchiveSet(dir, 'neurodesk-greedy-0.11.20261230.tgz', 'npm-tarball-bytes', {
    receiptNames: ['greedy-npm-Linux.validation.txt', 'greedy-npm-Windows.validation.txt', 'greedy-npm-macOS.validation.txt'],
  });

  const publishedRelease = {
    id: 50,
    tag_name: tag,
    target_commitish: SHA_A,
    draft: false,
    upload_url: `https://uploads.github.test/repos/${REPO}/releases/50/assets{?name,label}`,
    assets: [],
  };
  const fake = createFakeGitHubRest({
    releases: [publishedRelease],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });

  // Pass files in deliberately shuffled order (receipts first) to prove receipts always upload last per set.
  const allFiles = [...linux.files.reverse(), ...win.files.reverse(), ...mac.files.reverse(), ...npm.files.reverse()];
  const result = await attachReleaseSets({
    tag,
    targetSha: SHA_A,
    files: allFiles,
    repo: REPO,
    client: fake.client,
    log: () => {},
    ...FAST,
  });

  assert.equal(result.status, 'added');
  assert.equal(result.uploadedSets.length, 4);
  const uploadOrder = fake.calls.filter((call) => call.method === 'UPLOAD').map((call) => call.name);
  assert.equal(uploadOrder.length, 14);
  for (const name of [linux.archiveName, win.archiveName, mac.archiveName]) {
    const archiveIdx = uploadOrder.indexOf(name);
    const shaIdx = uploadOrder.indexOf(`${name}.sha256`);
    const receiptIdx = uploadOrder.indexOf(`${name}.validation.txt`);
    assert.ok(archiveIdx >= 0 && shaIdx > archiveIdx && receiptIdx > shaIdx, `${name}: receipt must upload last`);
  }
  const npmArchiveIdx = uploadOrder.indexOf(npm.archiveName);
  const npmShaIdx = uploadOrder.indexOf(`${npm.archiveName}.sha256`);
  for (const osReceipt of ['greedy-npm-Linux.validation.txt', 'greedy-npm-Windows.validation.txt', 'greedy-npm-macOS.validation.txt']) {
    const idx = uploadOrder.indexOf(osReceipt);
    assert.ok(npmArchiveIdx >= 0 && npmShaIdx > npmArchiveIdx && idx > npmShaIdx, `${osReceipt} must upload after .tgz and .sha256`);
  }

  // Orphan receipt or checksum that fits no archive set is rejected clearly.
  const orphan = await hashFile(join(dir, 'greedy-npm-Linux.validation.txt'));
  assert.throws(() => groupAssetSets([orphan]), /does not belong to any archive set: greedy-npm-Linux\.validation\.txt/);
});

test('attachReleaseSets keeps complete sets byte for byte when rebuilding a missing platform, and supports allowCreate for qiba-msk', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'attach-sets-missing-platform-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tag = 'syncro-v1.0.20261231';

  // Local rebuild produces DIFFERENT bytes for all three platforms (non-reproducible builds).
  const linuxLocal = await writeArchiveSet(dir, 'syncro-1.0.20261231-linux-x64.tar.gz', 'rebuilt-linux-v2');
  const winLocal = await writeArchiveSet(dir, 'syncro-1.0.20261231-windows-x64.zip', 'fresh-windows-v2');
  const macLocal = await writeArchiveSet(dir, 'syncro-1.0.20261231-macos-arm64.pkg', 'rebuilt-macos-v2');

  // Release already has COMPLETE linux and macOS sets from build 1; windows is missing.
  const linuxRemote = makeRemoteSet('syncro-1.0.20261231-linux-x64.tar.gz', 'original-published-linux-v1', 610);
  const macRemote = makeRemoteSet('syncro-1.0.20261231-macos-arm64.pkg', 'original-published-macos-v1', 620);
  const publishedRelease = {
    id: 51,
    tag_name: tag,
    target_commitish: SHA_A,
    draft: false,
    upload_url: `https://uploads.github.test/repos/${REPO}/releases/51/assets{?name,label}`,
    assets: [...linuxRemote.assets, ...macRemote.assets],
  };
  const fake = createFakeGitHubRest({
    releases: [publishedRelease],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  const logs = [];

  const result = await attachReleaseSets({
    tag,
    targetSha: SHA_A,
    files: [...linuxLocal.files, ...winLocal.files, ...macLocal.files],
    repo: REPO,
    client: fake.client,
    log: (msg) => logs.push(msg),
    ...FAST,
  });

  assert.equal(result.status, 'added');
  assert.deepEqual(result.keptSets, [linuxLocal.archiveName, macLocal.archiveName]);
  assert.deepEqual(result.uploadedSets, [winLocal.archiveName]);
  assert.equal(fake.calls.some((call) => call.method === 'DELETE'), false, 'complete sets must never be deleted');
  assert.deepEqual(
    fake.calls.filter((call) => call.method === 'UPLOAD').map((call) => call.name),
    [winLocal.archiveName, `${winLocal.archiveName}.sha256`, `${winLocal.archiveName}.validation.txt`],
  );
  // Original published bytes for linux and macOS survive byte for byte.
  const finalAssets = fake.releaseById(51).assets;
  assert.equal(finalAssets.find((a) => a.name === linuxLocal.archiveName).digest, `sha256:${linuxRemote.digest}`);
  assert.equal(finalAssets.find((a) => a.name === macLocal.archiveName).digest, `sha256:${macRemote.digest}`);
  assert.equal(finalAssets.find((a) => a.name === winLocal.archiveName).digest, `sha256:${winLocal.digest}`);
  assert.ok(logs.some((msg) => msg.includes(linuxLocal.archiveName) && msg.includes('leaving out local')));

  // qiba-msk allowCreate: creates a new published release through part A's draft route when absent.
  const qibaTag = 'qiba-msk-v0.1.20261231';
  const qibaLinux = await writeArchiveSet(dir, 'qiba-msk-0.1.20261231-linux-x64.tar.gz', 'qiba-linux');
  const qibaWin = await writeArchiveSet(dir, 'qiba-msk-0.1.20261231-windows-x64.zip', 'qiba-win');
  const qibaFake = createFakeGitHubRest({});
  const qibaRes = await attachReleaseSets({
    tag: qibaTag,
    targetSha: SHA_A,
    allowCreate: true,
    title: 'qiba-msk v0.1.20261231',
    generateNotes: true,
    files: [...qibaLinux.files, ...qibaWin.files],
    repo: REPO,
    client: qibaFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(qibaRes.status, 'created');
  const qibaPublished = qibaFake.publishedForTag(qibaTag);
  assert.equal(qibaPublished.draft, false);
  assert.equal(qibaPublished.generate_release_notes, true);
  assert.equal(qibaPublished.assets.length, 6);
});

test('attachReleaseSets repairs matching incomplete sets, never deletes uploaded files under any read sequence, and uploads healthy sibling sets despite a refused set', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'attach-sets-interrupted-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tag = 'synthsr-v0.4.20261231';

  // 1. Interrupted after archive, re-run with SAME bytes -> adds only .sha256 and .validation.txt, zero DELETEs.
  const linuxSame = await writeArchiveSet(dir, 'synthsr-0.4.20261231-linux-x64.tar.gz', 'same-linux-bytes');
  const partialSame = makeRemoteSet('synthsr-0.4.20261231-linux-x64.tar.gz', 'same-linux-bytes', 700, {
    includeChecksum: false,
    includeReceipt: false,
  });
  const sameFake = createFakeGitHubRest({
    releases: [{
      id: 52,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/52/assets{?name,label}`,
      assets: partialSame.assets,
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  const sameRes = await attachReleaseSets({
    tag,
    targetSha: SHA_A,
    files: linuxSame.files,
    repo: REPO,
    client: sameFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(sameRes.status, 'added');
  assert.deepEqual(sameRes.repairedSets, [linuxSame.archiveName]);
  assert.equal(sameFake.calls.some((call) => call.method === 'DELETE'), false);
  assert.deepEqual(
    sameFake.calls.filter((call) => call.method === 'UPLOAD').map((call) => call.name),
    [`${linuxSame.archiveName}.sha256`, `${linuxSame.archiveName}.validation.txt`],
  );

  // 2. Refused set (other build) next to a missing set and a complete set:
  //    uploads the missing set, keeps the complete set, verifies both consistent, deletes NOTHING, and fails naming the refused set & manual command.
  const linuxOther = await writeArchiveSet(dir, 'synthsr-0.4.20261231-linux-x64.tar.gz', 'new-build-linux-bytes');
  const winMissing = await writeArchiveSet(dir, 'synthsr-0.4.20261231-windows-x64.zip', 'fresh-win-bytes');
  const macOther = await writeArchiveSet(dir, 'synthsr-0.4.20261231-macos-arm64.pkg', 'rebuilt-mac-bytes');
  const interruptedLinux = makeRemoteSet('synthsr-0.4.20261231-linux-x64.tar.gz', 'interrupted-old-linux-bytes', 710, {
    includeChecksum: true,
    includeReceipt: false,
  });
  const completeMac = makeRemoteSet('synthsr-0.4.20261231-macos-arm64.pkg', 'published-mac-bytes', 720);
  const siblingFake = createFakeGitHubRest({
    releases: [{
      id: 53,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/53/assets{?name,label}`,
      assets: [...interruptedLinux.assets, ...completeMac.assets],
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  await assert.rejects(
    attachReleaseSets({
      tag,
      targetSha: SHA_A,
      files: [...linuxOther.files, ...winMissing.files, ...macOther.files],
      repo: REPO,
      client: siblingFake.client,
      log: () => {},
      ...FAST,
    }),
    (error) => {
      assert.match(error.message, /release #53/);
      assert.match(error.message, /synthsr-0\.4\.20261231-linux-x64\.tar\.gz/);
      assert.match(error.message, /present: synthsr-0\.4\.20261231-linux-x64\.tar\.gz, synthsr-0\.4\.20261231-linux-x64\.tar\.gz\.sha256/);
      assert.match(error.message, /missing: synthsr-0\.4\.20261231-linux-x64\.tar\.gz\.validation\.txt/);
      assert.match(error.message, /no uploaded files were deleted/);
      assert.match(error.message, /registry\/standalone\.json/);
      assert.match(error.message, /do not delete anything and release a new version/);
      assert.doesNotMatch(error.message, /delete-asset/);
      return true;
    },
  );
  assert.equal(siblingFake.calls.some((call) => call.method === 'DELETE'), false, 'never deletes uploaded assets');
  // Missing windows set WAS uploaded (receipt last) and complete macOS set survived byte for byte!
  assert.deepEqual(
    siblingFake.calls.filter((call) => call.method === 'UPLOAD').map((call) => call.name),
    [winMissing.archiveName, `${winMissing.archiveName}.sha256`, `${winMissing.archiveName}.validation.txt`],
  );
  assert.equal(siblingFake.releaseById(53).assets.find((a) => a.name === macOther.archiveName).digest, `sha256:${completeMac.digest}`);
  assert.equal(siblingFake.releaseById(53).assets.find((a) => a.name === linuxOther.archiveName).digest, `sha256:${interruptedLinux.digest}`);

  // 3. Astra's review sequence 2: release read by tag shows a complete set, three later reads by ID hide the receipt ->
  //    ZERO DELETEs, and refusal names present/missing files with NO delete-asset command!
  const completeLinux = makeRemoteSet('synthsr-0.4.20261231-linux-x64.tar.gz', 'finished-linux-bytes', 730);
  const hiddenReceiptFake = createFakeGitHubRest({
    releases: [{
      id: 54,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/54/assets{?name,label}`,
      assets: completeLinux.assets,
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
    faults: { staleGetByIdHideReceiptReads: 3 },
  });
  await assert.rejects(
    attachReleaseSets({
      tag,
      targetSha: SHA_A,
      files: linuxOther.files,
      repo: REPO,
      client: hiddenReceiptFake.client,
      log: () => {},
      ...FAST,
    }),
    (error) => {
      assert.match(error.message, /present: synthsr-0\.4\.20261231-linux-x64\.tar\.gz, synthsr-0\.4\.20261231-linux-x64\.tar\.gz\.sha256/);
      assert.match(error.message, /missing: synthsr-0\.4\.20261231-linux-x64\.tar\.gz\.validation\.txt/);
      assert.match(error.message, /no uploaded files were deleted/);
      assert.match(error.message, /registry\/standalone\.json/);
      assert.doesNotMatch(error.message, /delete-asset/);
      return true;
    },
  );
  assert.equal(hiddenReceiptFake.calls.some((call) => call.method === 'DELETE'), false, 'stale reads hiding receipt must never cause any DELETE');
  assert.equal(hiddenReceiptFake.releaseById(54).assets.length, 3, 'all 3 finished assets remain intact on release');
  assert.equal(hiddenReceiptFake.releaseById(54).assets.find((a) => a.name === linuxOther.archiveName).digest, `sha256:${completeLinux.digest}`);

  // 4. Starter asset that settles to uploaded with OTHER bytes during guarded cleanup -> refused without deleting any uploaded file!
  const starterSettleFake = createFakeGitHubRest({
    releases: [{
      id: 55,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/55/assets{?name,label}`,
      assets: [
        ...makeRemoteSet('synthsr-0.4.20261231-linux-x64.tar.gz', 'same-linux-bytes', 740, { includeChecksum: false, includeReceipt: false }).assets,
        { id: 741, name: `${linuxSame.archiveName}.sha256`, size: 0, digest: null, state: 'starter' },
      ],
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
    faults: { starterSettlesOnAssetRead: true },
  });
  await assert.rejects(
    attachReleaseSets({
      tag,
      targetSha: SHA_A,
      files: linuxSame.files,
      repo: REPO,
      client: starterSettleFake.client,
      log: () => {},
      ...FAST,
    }),
    /refusing incomplete set synthsr-0\.4\.20261231-linux-x64\.tar\.gz.*no uploaded files were deleted/,
  );
  assert.equal(starterSettleFake.calls.some((call) => call.method === 'DELETE'), false, 'starter that settled to uploaded with other bytes must never be deleted');

  // 5. Refused set + complete set without a digest + missing healthy set:
  //    healthy set is still uploaded AND verified consistent even after the digestless set times out, and BOTH problems are reported together!
  const macNoDigest = makeRemoteSet('synthsr-0.4.20261231-macos-arm64.pkg', 'published-mac-bytes', 750);
  macNoDigest.assets[0].digest = null;
  const combinedFake = createFakeGitHubRest({
    releases: [{
      id: 56,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/56/assets{?name,label}`,
      assets: [...interruptedLinux.assets, ...macNoDigest.assets],
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  const combinedLogs = [];
  await assert.rejects(
    attachReleaseSets({
      tag,
      targetSha: SHA_A,
      files: [...linuxOther.files, ...macOther.files, ...winMissing.files],
      repo: REPO,
      client: combinedFake.client,
      log: (msg) => combinedLogs.push(msg),
      ...FAST,
    }),
    (error) => {
      assert.match(error.message, /refusing incomplete set synthsr-0\.4\.20261231-linux-x64\.tar\.gz/);
      assert.match(error.message, /synthsr-0\.4\.20261231-macos-arm64\.pkg.*has no SHA-256 digest yet/);
      return true;
    },
  );
  assert.equal(combinedFake.calls.some((call) => call.method === 'DELETE'), false);
  assert.deepEqual(
    combinedFake.calls.filter((call) => call.method === 'UPLOAD').map((call) => call.name),
    [winMissing.archiveName, `${winMissing.archiveName}.sha256`, `${winMissing.archiveName}.validation.txt`],
  );
  assert.ok(
    combinedLogs.some((msg) => msg.includes(`verified release #56 consistency for ${winMissing.archiveName}`)),
    'healthy sibling set must still be verified consistent after another set times out waiting for its digest',
  );

  // 6. Final check requires ONE single read showing every ready set:
  //    read 1 has Linux ready but no Windows digest; read 2+ have Windows digest but no Linux archive -> MUST fail naming Linux!
  const completeWin = makeRemoteSet('synthsr-0.4.20261231-windows-x64.zip', 'published-win-bytes', 760);
  const splitReadFake = createFakeGitHubRest({
    releases: [{
      id: 57,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/57/assets{?name,label}`,
      assets: [...completeLinux.assets, ...completeWin.assets],
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  let splitByIdCalls = 0;
  const splitReadClient = {
    ...splitReadFake.client,
    async request(method, path, opts) {
      const res = await splitReadFake.client.request(method, path, opts);
      if (method === 'GET' && path === `/repos/${REPO}/releases/57`) {
        splitByIdCalls += 1;
        // Call 1 is reconcilePublishedSets; call 2 is read 1 of verifyPublishedSetsConsistency; call 3+ are reads 2+.
        if (splitByIdCalls === 2) {
          const winAsset = res.assets.find((asset) => asset.name === winMissing.archiveName);
          if (winAsset) winAsset.digest = null;
        } else if (splitByIdCalls >= 3) {
          res.assets = res.assets.filter((asset) => asset.name !== linuxOther.archiveName);
        }
      }
      return res;
    },
  };
  await assert.rejects(
    attachReleaseSets({
      tag,
      targetSha: SHA_A,
      files: [...linuxOther.files, ...winMissing.files],
      repo: REPO,
      client: splitReadClient,
      log: () => {},
      ...FAST,
    }),
    new RegExp(`${linuxOther.archiveName.replaceAll('.', '\\.')}.*is missing on release #57`),
  );

  // 7. Release turns into a draft during final check -> one error and NO "verified" log line!
  const draftFlipFake = createFakeGitHubRest({
    releases: [{
      id: 58,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/58/assets{?name,label}`,
      assets: [...completeLinux.assets, ...completeWin.assets],
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  let draftFlipCalls = 0;
  const draftFlipClient = {
    ...draftFlipFake.client,
    async request(method, path, opts) {
      const res = await draftFlipFake.client.request(method, path, opts);
      if (method === 'GET' && path === `/repos/${REPO}/releases/58`) {
        draftFlipCalls += 1;
        if (draftFlipCalls >= 2) res.draft = true;
      }
      return res;
    },
  };
  const draftFlipLogs = [];
  await assert.rejects(
    attachReleaseSets({
      tag,
      targetSha: SHA_A,
      files: [...linuxOther.files, ...winMissing.files],
      repo: REPO,
      client: draftFlipClient,
      log: (msg) => draftFlipLogs.push(msg),
      ...FAST,
    }),
    (error) => {
      assert.match(error.message, /release #58 is still a draft during post-upload verification/);
      assert.equal(error.message.includes('\n'), false, 'must report one error');
      return true;
    },
  );
  assert.equal(draftFlipLogs.some((msg) => /verified/i.test(msg)), false, 'must emit no verified log line when release is a draft');
});

test('attachReleaseSets and checkReleaseTarget retry HTTP 500 before and after mutations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'attach-sets-faults-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tag = 'topofit-v0.5.20261231';
  const linux = await writeArchiveSet(dir, 'topofit-0.5.20261231-linux-x64.tar.gz', 'rebuilt-linux-bytes');

  // 1. checkReleaseTarget retries HTTP 500 on both release-by-tag and git tag ref lookups.
  const targetFake = createFakeGitHubRest({
    releases: [{
      id: 60,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/60/assets{?name,label}`,
      assets: [],
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
    faults: {
      getTagError: { status: 500, message: 'Internal Server Error' },
      tagRef500Before: true,
    },
  });
  const checked = await checkReleaseTarget({ tag, targetSha: SHA_A, repo: REPO, client: targetFake.client, log: () => {}, ...FAST });
  assert.equal(checked.releaseId, 60);
  assert.equal(checked.tagCommit, SHA_A);

  // 2. HTTP 500 before & after UPLOAD and HTTP 500 on consistency download, plus starter cleanup on absent/matching set.
  const faultFake = createFakeGitHubRest({
    releases: [{
      id: 62,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/62/assets{?name,label}`,
      assets: [{ id: 740, name: linux.archiveName, size: 0, digest: null, state: 'starter' }],
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
    faults: {
      upload500Before: true,
      upload500After: true,
      download500Before: true,
    },
  });
  const faultRes = await attachReleaseSets({
    tag,
    targetSha: SHA_A,
    files: linux.files,
    repo: REPO,
    client: faultFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(faultRes.status, 'added');
  assert.equal(faultFake.releaseById(62).assets.find((a) => a.name === linux.archiveName).digest, `sha256:${linux.digest}`);
});

test('attachReleaseSets enforces consistency and target refusal cases naming tag, set, and disagreeing files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'attach-sets-refusals-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tag = 'synthseg-v0.6.20261231';
  const mac = await writeArchiveSet(dir, 'synthseg-0.6.20261231-macos-arm64.pkg', 'new-mac-bytes');

  // 1. Complete set on release whose existing receipt disagrees with the existing archive -> names tag, set, and both files!
  const inconsistentRemote = makeRemoteSet('synthseg-0.6.20261231-macos-arm64.pkg', 'old-mac-bytes', 780, {
    receiptOverride: `PASS\nsha256: ${'f'.repeat(64)}  synthseg-0.6.20261231-macos-arm64.pkg\n`,
  });
  const inconsistentFake = createFakeGitHubRest({
    releases: [{
      id: 73,
      tag_name: tag,
      target_commitish: SHA_A,
      draft: false,
      upload_url: `https://uploads.github.test/repos/${REPO}/releases/73/assets{?name,label}`,
      assets: inconsistentRemote.assets,
    }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  await assert.rejects(
    attachReleaseSets({ tag, targetSha: SHA_A, files: mac.files, repo: REPO, client: inconsistentFake.client, log: () => {}, ...FAST }),
    /synthseg-v0\.6\.20261231: set synthseg-0\.6\.20261231-macos-arm64\.pkg is inconsistent: synthseg-0\.6\.20261231-macos-arm64\.pkg\.validation\.txt disagrees with synthseg-0\.6\.20261231-macos-arm64\.pkg/,
  );

  // 2. Missing release (without allowCreate), draft-only release, and tag pointing to another commit -> all refuse!
  const draftOnlyFake = createFakeGitHubRest({
    releases: [{ id: 74, tag_name: tag, target_commitish: SHA_A, draft: true, assets: [] }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  await assert.rejects(
    checkReleaseTarget({ tag, targetSha: SHA_A, repo: REPO, client: draftOnlyFake.client, log: () => {}, ...FAST }),
    /published GitHub release does not exist/,
  );
  await assert.rejects(
    attachReleaseSets({ tag, targetSha: SHA_A, files: mac.files, repo: REPO, client: draftOnlyFake.client, log: () => {}, ...FAST }),
    /published GitHub release does not exist/,
  );

  const wrongTagFake = createFakeGitHubRest({
    releases: [{ id: 75, tag_name: tag, target_commitish: SHA_B, draft: false, assets: [] }],
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_B } } },
  });
  await assert.rejects(
    checkReleaseTarget({ tag, targetSha: SHA_A, repo: REPO, client: wrongTagFake.client, log: () => {}, ...FAST }),
    new RegExp(`${SHA_B}.*${SHA_A}`),
  );
  await assert.rejects(
    attachReleaseSets({ tag, targetSha: SHA_A, files: mac.files, repo: REPO, client: wrongTagFake.client, log: () => {}, ...FAST }),
    new RegExp(`${SHA_B}.*${SHA_A}`),
  );

  assert.throws(() => verifyChecksumText('a.tar.gz', 'a'.repeat(64), `${'b'.repeat(64)}  a.tar.gz\n`), /expected a{64}/);
});

test('compute-server target inspection and draft-route publish handle tag recovery, deliberate vs leftover drafts, marker placement, page limit, API errors, and already-published versions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'compute-server-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tag = 'neurodesk-compute-v0.9.20261231';
  const archive = join(dir, 'neurodesk-compute-0.9.20261231-linux-x64.tar.gz');
  const sha = join(dir, 'neurodesk-compute-0.9.20261231-linux-x64.tar.gz.sha256');
  const meta = join(dir, 'neurodesk-compute-0.9.20261231-linux-x64.json');
  const notes = join(dir, 'release-notes.md');
  await writeFile(archive, 'compute-server-tarball');
  await writeFile(sha, `${sha256Hex('compute-server-tarball')}  neurodesk-compute-0.9.20261231-linux-x64.tar.gz\n`);
  await writeFile(meta, JSON.stringify({ version: '0.9.20261231', platform: 'linux-x64' }));
  await writeFile(notes, 'Release notes for 0.9.20261231\n');
  const files = [archive, sha, meta];

  // 1. Tag without release pointing to SAME commit -> continues and publishes via marked draft, stripping marker on publish, make_latest='false'.
  const sameTagFake = createFakeGitHubRest({
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_A } } },
  });
  const sameTagCheck = await inspectComputeReleaseTarget({
    tag,
    targetSha: SHA_A,
    eventName: 'push',
    repo: REPO,
    client: sameTagFake.client,
    log: () => {},
    ...FAST,
  });
  assert.deepEqual(sameTagCheck, { publish: true, reason: 'tag-without-release', ignoredAutoDraftIds: [] });

  const publishedRes = await publishRelease({
    tag,
    targetSha: SHA_A,
    title: 'Neurodesk Compute 0.9.20261231 (Linux)',
    notesFile: notes,
    latest: false,
    markAutoDraft: true,
    respectDeliberateDrafts: true,
    noCompletePublished: true,
    files,
    repo: REPO,
    client: sameTagFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(publishedRes.status, 'created');
  const createCall = sameTagFake.calls.find((call) => call.method === 'POST' && call.path === `/repos/${REPO}/releases`);
  assert.equal(createCall.body.draft, true);
  assert.equal(createCall.body.make_latest, 'false');
  assert.equal(isAutoDraft({ draft: true, body: createCall.body.body }), true, 'staging draft must end with auto-draft marker');
  const live = sameTagFake.publishedForTag(tag);
  assert.equal(live.draft, false);
  assert.equal(live.make_latest, 'false');
  assert.equal(live.body, 'Release notes for 0.9.20261231\n', 'published release notes strip the auto-draft marker');
  assert.equal(live.assets.length, 3);

  // 2. Tag without release pointing to OTHER commit -> stops and names BOTH commits.
  const otherTagFake = createFakeGitHubRest({
    tags: { [tag]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: SHA_B } } },
  });
  await assert.rejects(
    inspectComputeReleaseTarget({ tag, targetSha: SHA_A, eventName: 'push', repo: REPO, client: otherTagFake.client, log: () => {}, ...FAST }),
    new RegExp(`${SHA_B}.*${SHA_A}`),
  );

  // 3. Deliberate (unmarked) draft -> push warns & returns publish=false (never published or deleted); workflow_dispatch throws; publishRelease refuses.
  const deliberateDraft = {
    id: 81,
    tag_name: tag,
    target_commitish: SHA_A,
    draft: true,
    body: 'Hand-crafted or draft_release notes without marker',
    assets: [],
  };
  assert.equal(isAutoDraft(deliberateDraft), false);
  const deliberateFake = createFakeGitHubRest({ releases: [deliberateDraft] });
  const warnings = [];
  const pushDeliberate = await inspectComputeReleaseTarget({
    tag,
    targetSha: SHA_A,
    eventName: 'push',
    repo: REPO,
    client: deliberateFake.client,
    log: () => {},
    warn: (msg) => warnings.push(msg),
    ...FAST,
  });
  assert.equal(pushDeliberate.publish, false);
  assert.equal(pushDeliberate.reason, 'deliberate-draft');
  assert.ok(warnings.some((msg) => msg.includes('#81')));
  assert.deepEqual(deliberateFake.releaseById(81), deliberateDraft, 'deliberate draft must stay untouched');
  await assert.rejects(
    inspectComputeReleaseTarget({ tag, targetSha: SHA_A, eventName: 'workflow_dispatch', repo: REPO, client: deliberateFake.client, log: () => {}, ...FAST }),
    /deliberate draft/,
  );
  await assert.rejects(
    publishRelease({
      tag,
      targetSha: SHA_A,
      notesFile: notes,
      latest: false,
      markAutoDraft: true,
      respectDeliberateDrafts: true,
      noCompletePublished: true,
      files,
      repo: REPO,
      client: deliberateFake.client,
      log: () => {},
      ...FAST,
    }),
    /deliberate draft release\(s\) #81/,
  );
  assert.equal(deliberateFake.calls.some((call) => call.method === 'DELETE' || call.method === 'PATCH'), false);

  // 3b. Marker in the middle of release notes OR indented with leading/trailing spaces counts as deliberate!
  for (const [id, body, label] of [
    [84, `Notes mentioning ${AUTO_DRAFT_MARKER}\n${AUTO_DRAFT_MARKER}\nManually edited follow-up line\n`, 'marker in middle'],
    [85, `Release notes\n\n  ${AUTO_DRAFT_MARKER}\n`, 'marker indented with spaces'],
    [86, `Release notes\n\n\t${AUTO_DRAFT_MARKER}\r\n`, 'marker indented with tab'],
    [87, `Release notes\n\n${AUTO_DRAFT_MARKER}  \n`, 'marker with trailing spaces'],
  ]) {
    const deliberateMarkerDraft = { id, tag_name: tag, target_commitish: SHA_A, draft: true, body, assets: [] };
    assert.equal(isAutoDraft(deliberateMarkerDraft), false, `${label} must count as deliberate`);
    const markerFake = createFakeGitHubRest({ releases: [deliberateMarkerDraft] });
    const markerCheck = await inspectComputeReleaseTarget({
      tag,
      targetSha: SHA_A,
      eventName: 'push',
      repo: REPO,
      client: markerFake.client,
      log: () => {},
      warn: () => {},
      ...FAST,
    });
    assert.equal(markerCheck.publish, false, label);
    assert.equal(markerCheck.reason, 'deliberate-draft', label);
  }

  // 4. Leftover auto-draft (marker as last non-empty line) -> ignored (never published or deleted), new draft created and published!
  const leftoverDraft = {
    id: 82,
    tag_name: tag,
    target_commitish: SHA_A,
    draft: true,
    body: `Release notes\n\n${AUTO_DRAFT_MARKER}\n\n`,
    assets: [],
  };
  assert.equal(isAutoDraft(leftoverDraft), true);
  const leftoverFake = createFakeGitHubRest({ releases: [leftoverDraft] });
  const leftoverCheck = await inspectComputeReleaseTarget({
    tag,
    targetSha: SHA_A,
    eventName: 'push',
    repo: REPO,
    client: leftoverFake.client,
    log: () => {},
    notice: () => {},
    ...FAST,
  });
  assert.deepEqual(leftoverCheck, { publish: true, reason: 'leftover-auto-draft', ignoredAutoDraftIds: [82] });
  const recoveredRes = await publishRelease({
    tag,
    targetSha: SHA_A,
    title: 'Neurodesk Compute 0.9.20261231 (Linux)',
    notesFile: notes,
    latest: false,
    markAutoDraft: true,
    respectDeliberateDrafts: true,
    noCompletePublished: true,
    files,
    repo: REPO,
    client: leftoverFake.client,
    log: () => {},
    notice: () => {},
    ...FAST,
  });
  assert.equal(recoveredRes.status, 'created');
  assert.notEqual(recoveredRes.releaseId, 82);
  assert.deepEqual(leftoverFake.releaseById(82), leftoverDraft, 'leftover auto-draft must never be published or deleted');
  assert.equal(leftoverFake.calls.some((call) => call.method === 'DELETE'), false);

  // 5. Both leftover auto-draft AND deliberate draft -> deliberate draft still blocks publishing.
  const mixedFake = createFakeGitHubRest({ releases: [leftoverDraft, deliberateDraft] });
  const mixedCheck = await inspectComputeReleaseTarget({
    tag,
    targetSha: SHA_A,
    eventName: 'push',
    repo: REPO,
    client: mixedFake.client,
    log: () => {},
    warn: () => {},
    ...FAST,
  });
  assert.equal(mixedCheck.publish, false);
  assert.equal(mixedCheck.reason, 'deliberate-draft');

  // 6. API error while looking is an error, NEVER "does not exist"!
  for (const faults of [
    { getTagError: { status: 403, message: 'Forbidden' }, persistGetTagError: true },
    { listReleasesError: { status: 500, message: 'Internal Server Error' }, persistListReleasesError: true },
    { tagRefError: { status: 403, message: 'Forbidden' }, persistTagRefError: true },
  ]) {
    const apiErrFake = createFakeGitHubRest({ faults });
    await assert.rejects(
      inspectComputeReleaseTarget({ tag, targetSha: SHA_A, eventName: 'push', repo: REPO, client: apiErrFake.client, log: () => {}, ...FAST }),
      /HTTP (403|500)/,
    );
  }

  // 7. Version already released -> push/schedule returns publish=false; workflow_dispatch throws; noCompletePublished refuses modification.
  const alreadyPublished = { id: 83, tag_name: tag, target_commitish: SHA_A, draft: false, assets: [] };
  const pubFake = createFakeGitHubRest({ releases: [alreadyPublished] });
  const pushPub = await inspectComputeReleaseTarget({ tag, targetSha: SHA_A, eventName: 'push', repo: REPO, client: pubFake.client, log: () => {}, ...FAST });
  assert.deepEqual(pushPub, { publish: false, reason: 'already-published', releaseId: 83 });
  await assert.rejects(
    inspectComputeReleaseTarget({ tag, targetSha: SHA_A, eventName: 'workflow_dispatch', repo: REPO, client: pubFake.client, log: () => {}, ...FAST }),
    /already exists \(published, #83\)/,
  );
  await assert.rejects(
    publishRelease({ tag, targetSha: SHA_A, notesFile: notes, latest: false, noCompletePublished: true, files, repo: REPO, client: pubFake.client, log: () => {}, ...FAST }),
    /already published; refusing to modify/,
  );

  // Stale 404 on /releases/tags/{tag} still catches published release via paginated listAllReleases.
  const stale404PubFake = createFakeGitHubRest({ releases: [alreadyPublished], faults: { staleGetTag404: 1 } });
  const stalePushPub = await inspectComputeReleaseTarget({ tag, targetSha: SHA_A, eventName: 'push', repo: REPO, client: stale404PubFake.client, log: () => {}, ...FAST });
  assert.deepEqual(stalePushPub, { publish: false, reason: 'already-published', releaseId: 83 });

  // 8. HTTP 500 after PATCH publish on compute server recovers cleanly without error.
  const patch500Fake = createFakeGitHubRest({ faults: { publish500After: true } });
  const patch500Res = await publishRelease({
    tag,
    targetSha: SHA_A,
    title: 'Neurodesk Compute 0.9.20261231 (Linux)',
    notesFile: notes,
    latest: false,
    markAutoDraft: true,
    respectDeliberateDrafts: true,
    noCompletePublished: true,
    files,
    repo: REPO,
    client: patch500Fake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(patch500Res.status, 'created');
  assert.equal(patch500Fake.publishedForTag(tag).draft, false);

  // 9. listAllReleases fails when page 100 is full instead of stopping silently; ordinary app releases read only page 1.
  const full100Pages = {
    async request(method, path) {
      if (method === 'GET' && path.startsWith(`/repos/${REPO}/releases?`)) {
        return Array.from({ length: 100 }, (_, i) => ({ id: i + 1, tag_name: `other-v${i}`, draft: false }));
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  await assert.rejects(
    listAllReleases(full100Pages, REPO, { attempts: 1, retryDelays: [1], sleep: async () => {}, log: () => {} }),
    /Exceeded 100 pages/,
  );

  const manyOtherReleases = Array.from({ length: 105 }, (_, i) => ({ id: 1000 + i, tag_name: `other-v0.1.${20260101 + i}`, draft: false, assets: [] }));
  const page1OnlyFake = createFakeGitHubRest({
    releases: manyOtherReleases,
    faults: { listReleasesError: { status: 500, message: 'Page 2 should not be fetched' }, listReleasesErrorPage: 2, persistListReleasesError: true },
  });
  const appArchive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(appArchive, 'ordinary-app-bundle');
  const appRes = await publishRelease({
    tag: 'demo-v0.1.20261231',
    targetSha: SHA_A,
    files: [appArchive],
    repo: REPO,
    client: page1OnlyFake.client,
    log: () => {},
    ...FAST,
  });
  assert.equal(appRes.status, 'created');
  assert.equal(
    page1OnlyFake.calls.filter((call) => call.path?.startsWith(`/repos/${REPO}/releases?`)).length,
    1,
    'ordinary app releases must read only page 1 for draft reporting',
  );
});

test('publishRelease fails immediately without retrying when a local file changes size during upload', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-size-change-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'demo-0.1.20261231-web.zip');
  await writeFile(archive, 'initial-bytes');
  const fake = createFakeGitHubRest({});
  let uploadAttempts = 0;
  let sleeps = 0;
  const client = {
    apiBase: fake.client.apiBase,
    request: (...args) => fake.client.request(...args),
    async uploadAsset() {
      uploadAttempts += 1;
      const cause = Object.assign(new Error('Request body length does not match content-length header'), {
        code: 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
      });
      throw new TypeError('fetch failed', { cause });
    },
  };
  await assert.rejects(
    publishRelease({
      tag: 'demo-v0.1.20261231',
      targetSha: SHA_A,
      files: [archive],
      repo: REPO,
      client,
      log: () => {},
      retryDelays: [10, 20, 40],
      transientAttempts: 5,
      sleep: async () => { sleeps += 1; },
    }),
    /changed size while uploading/,
  );
  assert.equal(uploadAttempts, 1, 'must fail immediately without retrying a size-changed local file');
  assert.equal(sleeps, 0, 'must not sleep when failing fast on a size-changed local file');
});
