#!/usr/bin/env node
// Safely create or complete a GitHub release using REST calls by release ID.
// Never uses `gh release view|upload|edit`, never passes `--clobber`, never
// modifies or publishes pre-existing drafts, and never replaces a complete
// (`uploaded`) asset of a published release. Uses only Node built-ins so
// release jobs with write permissions need no npm dependencies.
// Usage: node scripts/release-upload.mjs --tag TAG --target SHA [--title TITLE] [--notes-file FILE | --generate-notes] [--not-latest] FILE...
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createSleepBudget, ghErrorSummary, isRetryableGhError, isRetryableHttpStatus } from './lib/github-release.mjs';

const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

// Total wait ~30 s across 5 retries to absorb GitHub eventual-consistency lag
// right after create, upload or publish.
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000, 15000]);
export const DEFAULT_TRANSIENT_ATTEMPTS = 3;

class VerificationTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VerificationTimeoutError';
  }
}

function isCommitSha(value) {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

function firstErrorLine(error) {
  return ghErrorSummary(error);
}

function isRetryableRestError(error) {
  if (error && typeof error.status === 'number') {
    return isRetryableHttpStatus(error.status);
  }
  return error instanceof TypeError || isRetryableGhError(error);
}

async function retryRest(operation, {
  attempts = DEFAULT_TRANSIENT_ATTEMPTS,
  retryDelays = DEFAULT_RETRY_DELAYS_MS,
  sleep = delay,
  budget = null,
  log = console.warn,
  label = 'GitHub REST',
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= attempts || !isRetryableRestError(error)) throw error;
      const waitMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 1000;
      if (budget) {
        if (budget.remaining() <= 0) throw error;
        const actual = Math.min(waitMs, budget.remaining());
        log(`${label} failed (${firstErrorLine(error)}); retrying in ${actual}ms (attempt ${attempt}/${attempts})`);
        const slept = await budget.sleep(waitMs);
        if (!slept) throw error;
      } else {
        log(`${label} failed (${firstErrorLine(error)}); retrying in ${waitMs}ms (attempt ${attempt}/${attempts})`);
        await sleep(waitMs);
      }
    }
  }
}

export function isUploadedAsset(asset) {
  return Boolean(asset) && (asset.state == null || asset.state === 'uploaded');
}

export async function hashFile(filePath) {
  const resolved = resolve(filePath);
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error(`Release asset is not a regular file: ${filePath}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(resolved)) {
    hash.update(chunk);
  }
  return {
    path: resolved,
    name: basename(resolved),
    size: info.size,
    sha256: hash.digest('hex'),
  };
}

export function assetMatchesLocal(asset, local) {
  if (!isUploadedAsset(asset) || !local) return false;
  return (
    asset.name === local.name
    && asset.size === local.size
    && typeof asset.digest === 'string'
    && asset.digest.toLowerCase() === `sha256:${local.sha256}`
  );
}

export class GitHubApiError extends Error {
  constructor(message, { status, data = null, method = '', url = '' } = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.data = data;
    this.method = method;
    this.url = url;
  }
}

function isAlreadyExistsError(error, field = null) {
  if (error?.status !== 422) return false;
  const errors = error?.data?.errors;
  if (Array.isArray(errors)) {
    return errors.some((entry) => entry?.code === 'already_exists' && (!field || entry?.field === field));
  }
  return /already_exists|already exists/i.test(String(error?.message ?? ''));
}

function stripUploadTemplate(uploadUrl, { apiBase, repo, releaseId }) {
  if (typeof uploadUrl === 'string' && uploadUrl) {
    return uploadUrl.replace(/\{[^}]*\}$/, '');
  }
  const uploadsBase = apiBase.replace('://api.github.com', '://uploads.github.com').replace(/\/+$/, '');
  return `${uploadsBase}/repos/${repo}/releases/${releaseId}/assets`;
}

export function createGitHubRestClient({
  token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
  apiBase = process.env.GITHUB_API_URL || 'https://api.github.com',
  fetchImpl = fetch,
} = {}) {
  const baseUrl = apiBase.replace(/\/+$/, '');
  const requireToken = () => {
    if (!token) {
      throw new Error('GH_TOKEN or GITHUB_TOKEN must be set to call the GitHub Releases REST API');
    }
    return token;
  };
  const baseHeaders = () => ({
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${requireToken()}`,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'neurodesk-webapps-release-upload',
  });

  async function parseResponse(response, method, url) {
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!response.ok) {
      const detail = typeof data === 'object' && data?.message
        ? `${data.message}${Array.isArray(data.errors) ? ` (${JSON.stringify(data.errors)})` : ''}`
        : (text || response.statusText || 'request failed');
      throw new GitHubApiError(`${method} ${url}: HTTP ${response.status} ${detail}`, {
        status: response.status,
        data,
        method,
        url,
      });
    }
    return data;
  }

  return {
    apiBase: baseUrl,
    async request(method, path, { body } = {}) {
      const url = /^https?:\/\//.test(path) ? path : `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
      const headers = baseHeaders();
      const init = { method, headers };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await fetchImpl(url, init);
      return parseResponse(response, method, url);
    },
    async uploadAsset(uploadUrl, local) {
      const separator = uploadUrl.includes('?') ? '&' : '?';
      const url = `${uploadUrl}${separator}name=${encodeURIComponent(local.name)}`;
      const headers = {
        ...baseHeaders(),
        'content-type': 'application/octet-stream',
        'content-length': String(local.size),
      };
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: createReadStream(local.path),
        duplex: 'half',
      });
      return parseResponse(response, 'POST', url);
    },
  };
}

/**
 * Re-read a GitHub resource until `check(value)` returns `{ status: 'ok', value }`.
 * `{ status: 'fail', message }` throws immediately without retrying;
 * `{ status: 'retry', message }` waits according to `retryDelays` before throwing.
 */
export async function waitForRelease({
  read,
  check,
  retryDelays = DEFAULT_RETRY_DELAYS_MS,
  sleep = delay,
  budget = null,
}) {
  for (let attempt = 0; ; attempt += 1) {
    const value = await read();
    const verdict = check(value);
    if (verdict.status === 'ok') return verdict.value;
    if (verdict.status === 'fail') {
      throw new Error(verdict.message);
    }
    if (attempt >= retryDelays.length) {
      throw new VerificationTimeoutError(verdict.message);
    }
    if (budget) {
      const slept = await budget.sleep(retryDelays[attempt]);
      if (!slept) throw new VerificationTimeoutError(verdict.message);
    } else {
      await sleep(retryDelays[attempt]);
    }
  }
}

export async function readPublishedReleaseByTag(client, repo, tag, retryOptions = {}) {
  return retryRest(async () => {
    try {
      return await client.request('GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  }, { ...retryOptions, label: `GET /repos/${repo}/releases/tags/${tag}` });
}

async function readReleaseById(client, repo, releaseId, retryOptions = {}) {
  return retryRest(async () => {
    try {
      return await client.request('GET', `/repos/${repo}/releases/${encodeURIComponent(String(releaseId))}`);
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  }, { ...retryOptions, label: `GET /repos/${repo}/releases/${releaseId}` });
}

async function readAssetById(client, repo, assetId, retryOptions = {}) {
  return retryRest(async () => {
    try {
      return await client.request('GET', `/repos/${repo}/releases/assets/${encodeURIComponent(String(assetId))}`);
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  }, { ...retryOptions, label: `GET /repos/${repo}/releases/assets/${assetId}` });
}

export async function readTagCommit(client, repo, tag, retryOptions = {}) {
  const refs = await retryRest(
    () => client.request('GET', `/repos/${repo}/git/matching-refs/tags/${encodeURIComponent(tag)}`),
    { ...retryOptions, label: `GET /repos/${repo}/git/matching-refs/tags/${tag}` },
  );
  if (!Array.isArray(refs)) {
    throw new Error(`Unexpected response when checking tag ${tag}`);
  }
  const match = refs.find((entry) => entry?.ref === `refs/tags/${tag}`);
  if (!match) return null;
  let object = match.object;
  for (let depth = 0; depth < 10 && object?.type === 'tag'; depth += 1) {
    const tagObject = await retryRest(
      () => client.request('GET', `/repos/${repo}/git/tags/${encodeURIComponent(object.sha)}`),
      { ...retryOptions, label: `GET /repos/${repo}/git/tags/${object.sha}` },
    );
    object = tagObject?.object;
  }
  if (object?.type !== 'commit' || !isCommitSha(object.sha)) {
    throw new Error(`Tag ${tag} does not resolve to a commit (${JSON.stringify(object)})`);
  }
  return object.sha.toLowerCase();
}

function describeAssetMismatch(tag, local, asset) {
  if (!asset) {
    return `${tag}: expected asset ${local.name} (${local.size} bytes, sha256:${local.sha256}) was not found after upload`;
  }
  return (
    `${tag}: asset ${local.name} on GitHub (size=${asset.size}, digest=${asset.digest ?? 'missing'}, state=${asset.state ?? 'unknown'}) `
    + `does not match local file (size=${local.size}, digest=sha256:${local.sha256})`
  );
}

function inspectUploadedAsset(tag, local, asset) {
  if (!asset) {
    return { status: 'retry', message: describeAssetMismatch(tag, local, null) };
  }
  if (!isUploadedAsset(asset)) {
    return { status: 'retry', message: describeAssetMismatch(tag, local, asset) };
  }
  if (asset.size !== local.size) {
    return { status: 'fail', message: describeAssetMismatch(tag, local, asset) };
  }
  if (!asset.digest) {
    return { status: 'retry', message: describeAssetMismatch(tag, local, asset) };
  }
  if (asset.digest.toLowerCase() !== `sha256:${local.sha256}`) {
    return { status: 'fail', message: describeAssetMismatch(tag, local, asset) };
  }
  return { status: 'ok', value: asset };
}

/**
 * Delete a `starter` asset by ID, re-reading its state directly before EVERY
 * DELETE attempt so a retry can never remove an asset that settled to `uploaded`.
 * Returns `{ status: 'uploaded', asset }` if the asset is uploaded, or
 * `{ status: 'deleted' }` once confirmed absent/deleted.
 */
async function deleteStarterAssetSafely({
  client,
  repo,
  tag,
  local,
  assetId,
  readRetry,
  log,
}) {
  const attempts = readRetry.attempts ?? DEFAULT_TRANSIENT_ATTEMPTS;
  const retryDelays = readRetry.retryDelays ?? DEFAULT_RETRY_DELAYS_MS;
  const budget = readRetry.budget ?? null;
  const sleep = readRetry.sleep ?? delay;
  for (let attempt = 1; ; attempt += 1) {
    const fresh = await readAssetById(client, repo, assetId, readRetry);
    if (!fresh) {
      return { status: 'deleted' };
    }
    if (isUploadedAsset(fresh)) {
      return { status: 'uploaded', asset: fresh };
    }
    if (fresh.state !== 'starter') {
      throw new Error(`${tag}: refusing to delete asset #${assetId} (${local.name}) in unexpected state ${fresh.state}`);
    }
    try {
      await client.request('DELETE', `/repos/${repo}/releases/assets/${encodeURIComponent(String(assetId))}`);
      return { status: 'deleted' };
    } catch (error) {
      if (error?.status === 404) {
        return { status: 'deleted' };
      }
      if (!isRetryableRestError(error) || attempt >= attempts) throw error;
      const waitMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 1000;
      if (budget) {
        if (budget.remaining() <= 0) throw error;
        const actual = Math.min(waitMs, budget.remaining());
        log(`${tag}: DELETE starter asset #${assetId} failed (${firstErrorLine(error)}); re-checking state in ${actual}ms (attempt ${attempt}/${attempts})`);
        const slept = await budget.sleep(waitMs);
        if (!slept) throw error;
      } else {
        log(`${tag}: DELETE starter asset #${assetId} failed (${firstErrorLine(error)}); re-checking state in ${waitMs}ms (attempt ${attempt}/${attempts})`);
        await sleep(waitMs);
      }
    }
  }
}

function validateDraftReadyToPublish(draft, { tag, draftId, localFiles }) {
  if (!draft || draft.id !== draftId || !draft.draft) {
    throw new Error(`${tag}: draft #${draftId} is missing or no longer a draft; refusing to publish`);
  }
  if (draft.tag_name !== tag) {
    throw new Error(
      `${tag}: draft #${draftId} has unexpected tag_name ${JSON.stringify(draft.tag_name)}; refusing to publish`,
    );
  }
  for (const local of localFiles) {
    const asset = (draft.assets ?? []).find((item) => item.name === local.name);
    const verdict = inspectUploadedAsset(tag, local, asset);
    if (verdict.status !== 'ok') {
      throw new Error(`${tag}: refusing to publish draft #${draftId}: ${verdict.message}`);
    }
  }
}

async function uploadAndVerifyById({
  client,
  repo,
  tag,
  releaseId,
  uploadBaseUrl,
  local,
  log,
  retryDelays,
  transientAttempts = DEFAULT_TRANSIENT_ATTEMPTS,
  sleep,
}) {
  const maxSleepMs = retryDelays.reduce((total, ms) => total + ms, 0);
  const budget = createSleepBudget(maxSleepMs, sleep);
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, budget, log };
  for (let attempt = 1; ; attempt += 1) {
    let uploadError = null;
    try {
      await client.uploadAsset(uploadBaseUrl, local);
    } catch (error) {
      uploadError = error;
    }
    const canRetryUpload = Boolean(uploadError && isRetryableRestError(uploadError) && attempt < transientAttempts);
    const verifyDelays = canRetryUpload ? retryDelays.slice(0, Math.min(2, retryDelays.length)) : retryDelays;
    try {
      const asset = await waitForRelease({
        read: () => readReleaseById(client, repo, releaseId, readRetry),
        check: (release) => {
          if (!release) return { status: 'retry', message: `${tag}: release #${releaseId} not visible yet after uploading ${local.name}` };
          const candidate = (release.assets ?? []).find((item) => item.name === local.name);
          return inspectUploadedAsset(tag, local, candidate);
        },
        retryDelays: verifyDelays,
        sleep,
        budget,
      });
      if (uploadError) {
        log(`${tag}: verified ${local.name} on release #${releaseId} after upload error (${firstErrorLine(uploadError)}): ${local.size} bytes, sha256:${local.sha256}`);
      }
      return asset;
    } catch (verifyError) {
      // Only retry upload on visibility timeout; propagate auth, validation, and integrity errors immediately.
      if (verifyError instanceof VerificationTimeoutError && canRetryUpload && budget.remaining() > 0) {
        const continueWaitingForDigest = async () => {
          const remainingDelays = retryDelays.slice(verifyDelays.length);
          const asset = await waitForRelease({
            read: () => readReleaseById(client, repo, releaseId, readRetry),
            check: (release) => {
              if (!release) return { status: 'retry', message: `${tag}: release #${releaseId} not visible yet after uploading ${local.name}` };
              const current = (release.assets ?? []).find((item) => item.name === local.name);
              return inspectUploadedAsset(tag, local, current);
            },
            retryDelays: remainingDelays.length ? remainingDelays : retryDelays,
            sleep,
            budget,
          });
          log(`${tag}: verified ${local.name} on release #${releaseId} after upload error (${firstErrorLine(uploadError)}): ${local.size} bytes, sha256:${local.sha256}`);
          return asset;
        };
        const latest = await readReleaseById(client, repo, releaseId, readRetry);
        const candidate = (latest?.assets ?? []).find((item) => item.name === local.name);
        if (candidate && isUploadedAsset(candidate)) {
          if (assetMatchesLocal(candidate, local)) return candidate;
          if (candidate.size === local.size && !candidate.digest) {
            const slept = await budget.sleep(retryDelays[verifyDelays.length] ?? retryDelays.at(-1) ?? 1000);
            if (slept) return continueWaitingForDigest();
          }
          throw new Error(`${tag}: failed to upload ${local.name} (${firstErrorLine(uploadError)}); ${verifyError.message}`);
        }
        if (candidate && candidate.state === 'starter' && candidate.id != null) {
          const cleanup = await deleteStarterAssetSafely({
            client,
            repo,
            tag,
            local,
            assetId: candidate.id,
            readRetry,
            log,
          });
          if (cleanup.status === 'uploaded') {
            if (assetMatchesLocal(cleanup.asset, local)) return cleanup.asset;
            if (cleanup.asset.size === local.size && !cleanup.asset.digest) {
              const slept = await budget.sleep(retryDelays[verifyDelays.length] ?? retryDelays.at(-1) ?? 1000);
              if (slept) return continueWaitingForDigest();
            }
            throw new Error(`${tag}: failed to upload ${local.name} (${firstErrorLine(uploadError)}); ${describeAssetMismatch(tag, local, cleanup.asset)}`);
          }
          log(`${tag}: deleted incomplete starter asset #${candidate.id} (${local.name}) before retrying upload`);
        }
        const waitMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 1000;
        const actual = Math.min(waitMs, budget.remaining());
        if (actual > 0) {
          log(`${tag}: upload ${local.name} failed (${firstErrorLine(uploadError)}); retrying in ${actual}ms (attempt ${attempt}/${transientAttempts})`);
          const slept = await budget.sleep(waitMs);
          if (slept) continue;
        }
      }
      if (uploadError && verifyError instanceof VerificationTimeoutError) {
        throw new Error(`${tag}: failed to upload ${local.name} (${firstErrorLine(uploadError)}); ${verifyError.message}`);
      }
      throw verifyError;
    }
  }
}

async function completePublishedRelease({
  client,
  repo,
  tag,
  targetSha,
  normalizedTarget,
  published,
  localFiles,
  log,
  retryDelays,
  transientAttempts = DEFAULT_TRANSIENT_ATTEMPTS,
  sleep,
}) {
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, log };
  const releaseId = published.id;
  const uploadBaseUrl = stripUploadTemplate(published.upload_url, {
    apiBase: client.apiBase || 'https://api.github.com',
    repo,
    releaseId,
  });
  const kept = [];
  const uploaded = [];
  const toUpload = [];
  const starterAssets = [];

  for (const local of localFiles) {
    const present = (published.assets ?? []).find((asset) => asset.name === local.name);
    if (present && isUploadedAsset(present)) {
      log(`${tag}: published release #${releaseId} already has ${local.name}; keeping existing file`);
      kept.push(local.name);
    } else if (present) {
      starterAssets.push({ local, asset: present });
    } else {
      toUpload.push(local);
    }
  }

  if (toUpload.length || starterAssets.length) {
    const tagCommit = await readTagCommit(client, repo, tag, readRetry);
    if (tagCommit && tagCommit !== normalizedTarget) {
      throw new Error(
        `${tag}: existing tag points to ${tagCommit}, expected pinned commit ${targetSha}; `
        + 'refusing to add files built from another commit',
      );
    }
    for (const { local, asset } of starterAssets) {
      if (asset.id == null) {
        throw new Error(`${tag}: incomplete asset ${local.name} (state=${asset.state}) has no asset id`);
      }
      // Re-read the asset by ID directly inside every delete attempt to guarantee we never delete an uploaded file.
      const cleanup = await deleteStarterAssetSafely({
        client,
        repo,
        tag,
        local,
        assetId: asset.id,
        readRetry,
        log,
      });
      if (cleanup.status === 'uploaded') {
        log(`${tag}: asset #${asset.id} (${local.name}) is now uploaded; keeping existing file`);
        kept.push(local.name);
        continue;
      }
      log(`${tag}: deleted incomplete starter asset #${asset.id} (${local.name}) before uploading`);
      await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
      log(`${tag}: uploaded ${local.name} to published release #${releaseId} (${local.size} bytes, sha256:${local.sha256})`);
      uploaded.push(local.name);
    }
    for (const local of toUpload) {
      await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
      log(`${tag}: added missing ${local.name} to published release #${releaseId} (${local.size} bytes, sha256:${local.sha256})`);
      uploaded.push(local.name);
    }
  }

  return { status: uploaded.length ? 'added' : 'unchanged', tag, releaseId, kept, uploaded };
}

async function reportExistingDrafts({ client, repo, tag, notice, retryOptions }) {
  const listed = await retryRest(
    () => client.request('GET', `/repos/${repo}/releases?per_page=100&page=1`),
    { ...retryOptions, label: `GET /repos/${repo}/releases` },
  );
  if (!Array.isArray(listed)) return;
  const drafts = listed.filter((release) => release?.draft === true && release?.tag_name === tag);
  for (const draft of drafts) {
    notice(
      `${tag}: leaving existing draft release #${draft.id} untouched (target=${draft.target_commitish ?? 'unknown'}); creating a new draft`,
    );
  }
}

export async function publishRelease({
  tag,
  targetSha,
  title,
  notesFile = null,
  generateNotes = false,
  latest = true,
  files,
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  client = null,
  log = console.log,
  notice = (message) => {
    if (process.env.GITHUB_ACTIONS) console.log(`::notice::${message}`);
    log(message);
  },
  retryDelays = DEFAULT_RETRY_DELAYS_MS,
  transientAttempts = DEFAULT_TRANSIENT_ATTEMPTS,
  sleep = delay,
}) {
  if (!tag) throw new Error('Release --tag is required');
  if (!isCommitSha(targetSha)) {
    throw new Error(`Release --target must be a full commit SHA, got ${JSON.stringify(targetSha ?? '')}`);
  }
  if (notesFile && generateNotes) {
    throw new Error('Cannot pass both --notes-file and --generate-notes');
  }
  if (!Array.isArray(files) || !files.length) {
    throw new Error('At least one release file is required');
  }
  const rest = client ?? createGitHubRestClient();
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, log };
  const localFiles = await Promise.all(files.map(hashFile));
  const seenNames = new Set();
  for (const local of localFiles) {
    if (seenNames.has(local.name)) {
      throw new Error(`Duplicate release file name: ${local.name}`);
    }
    seenNames.add(local.name);
  }
  const notesBody = notesFile ? await readFile(notesFile, 'utf8') : null;
  const normalizedTarget = targetSha.toLowerCase();

  // 1. Check whether a published release already exists for this tag.
  //    HTTP 404 = not published; transient 5xx/429/transport errors retry; client errors stop immediately.
  const existingPublished = await readPublishedReleaseByTag(rest, repo, tag, readRetry);
  if (existingPublished) {
    return completePublishedRelease({
      client: rest,
      repo,
      tag,
      targetSha,
      normalizedTarget,
      published: existingPublished,
      localFiles,
      log,
      retryDelays,
      transientAttempts,
      sleep,
    });
  }

  // 2. Not published: verify tag is absent or points to the pinned commit.
  const initialTagCommit = await readTagCommit(rest, repo, tag, readRetry);
  if (initialTagCommit && initialTagCommit !== normalizedTarget) {
    throw new Error(
      `${tag}: existing tag points to ${initialTagCommit}, expected pinned commit ${targetSha}; `
      + 'refusing to create release under a tag pointing at another commit',
    );
  }
  if (initialTagCommit) {
    log(`${tag}: existing tag points to pinned commit ${targetSha}; creating a new draft release`);
  }

  // 3. Report any pre-existing drafts for this tag without touching them.
  await reportExistingDrafts({ client: rest, repo, tag, notice, retryOptions: readRetry });

  // 4. Create a fresh draft release and keep its release ID.
  //    Note: target_commitish is the pinned commit (confirmed working on historical commits
  //    even when workflow files differ from main, without needing workflows permission).
  const createPayload = {
    tag_name: tag,
    target_commitish: targetSha,
    name: title || tag,
    draft: true,
    ...(notesBody !== null ? { body: notesBody } : {}),
    ...(generateNotes ? { generate_release_notes: true } : {}),
    ...(latest === false ? { make_latest: 'false' } : {}),
  };
  let created;
  for (let attempt = 1; ; attempt += 1) {
    try {
      created = await rest.request('POST', `/repos/${repo}/releases`, { body: createPayload });
      break;
    } catch (error) {
      if (isAlreadyExistsError(error, 'tag_name')) {
        const concurrent = await waitForRelease({
          read: () => readPublishedReleaseByTag(rest, repo, tag, readRetry),
          check: (release) => (release
            ? { status: 'ok', value: release }
            : { status: 'retry', message: `${tag}: published release reported as already_exists is not visible yet` }),
          retryDelays,
          sleep,
        });
        return completePublishedRelease({
          client: rest,
          repo,
          tag,
          targetSha,
          normalizedTarget,
          published: concurrent,
          localFiles,
          log,
          retryDelays,
          transientAttempts,
          sleep,
        });
      }
      if (isRetryableRestError(error) && attempt < transientAttempts) {
        const waitMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 1000;
        log(`${tag}: POST /releases failed (${firstErrorLine(error)}); retrying in ${waitMs}ms (attempt ${attempt}/${transientAttempts})`);
        await sleep(waitMs);
        const concurrent = await readPublishedReleaseByTag(rest, repo, tag, readRetry);
        if (concurrent) {
          return completePublishedRelease({
            client: rest,
            repo,
            tag,
            targetSha,
            normalizedTarget,
            published: concurrent,
            localFiles,
            log,
            retryDelays,
            transientAttempts,
            sleep,
          });
        }
        continue;
      }
      throw error;
    }
  }

  const draftId = created?.id;
  if (draftId == null) {
    throw new Error(`${tag}: GitHub did not return a release id when creating the draft`);
  }
  const uploadBaseUrl = stripUploadTemplate(created.upload_url, {
    apiBase: rest.apiBase || 'https://api.github.com',
    repo,
    releaseId: draftId,
  });

  await waitForRelease({
    read: () => readReleaseById(rest, repo, draftId, readRetry),
    check: (release) => (release
      ? { status: 'ok', value: release }
      : { status: 'retry', message: `${tag}: draft release #${draftId} is not visible yet after creation` }),
    retryDelays,
    sleep,
  });

  // 5. Upload and verify every file on our own draft by ID.
  const uploaded = [];
  for (const local of localFiles) {
    await uploadAndVerifyById({
      client: rest,
      repo,
      tag,
      releaseId: draftId,
      uploadBaseUrl,
      local,
      log,
      retryDelays,
      transientAttempts,
      sleep,
    });
    uploaded.push(local.name);
  }

  // Verify every local file and expected tag on our draft ID before publishing.
  const verifiedDraft = await waitForRelease({
    read: () => readReleaseById(rest, repo, draftId, readRetry),
    check: (release) => {
      if (!release) return { status: 'retry', message: `${tag}: draft release #${draftId} is not visible yet` };
      if (!release.draft) return { status: 'fail', message: `${tag}: draft release #${draftId} is no longer a draft` };
      if (release.tag_name !== tag) {
        return { status: 'fail', message: `${tag}: draft #${draftId} has unexpected tag_name ${JSON.stringify(release.tag_name)}; refusing to publish` };
      }
      for (const local of localFiles) {
        const asset = (release.assets ?? []).find((item) => item.name === local.name);
        const verdict = inspectUploadedAsset(tag, local, asset);
        if (verdict.status !== 'ok') return verdict;
      }
      return { status: 'ok', value: release };
    },
    retryDelays,
    sleep,
  });
  validateDraftReadyToPublish(verifiedDraft, { tag, draftId, localFiles });

  // 6. Re-verify the tag once more immediately before publishing.
  const prePublishTagCommit = await readTagCommit(rest, repo, tag, readRetry);
  if (prePublishTagCommit && prePublishTagCommit !== normalizedTarget) {
    throw new Error(
      `${tag}: tag now points to ${prePublishTagCommit}, expected pinned commit ${targetSha}; `
      + `leaving draft #${draftId} unpublished`,
    );
  }

  // 7. Publish our own draft by ID (retrying transient 5xx/429/transport errors only after revalidating draft tag + assets + git tag).
  const assertExpectedDraftTag = (release) => {
    if (release && release.tag_name && release.tag_name !== tag) {
      throw new Error(
        `${tag}: draft #${draftId} ${release.draft ? 'has' : 'was published under'} unexpected tag_name ${JSON.stringify(release.tag_name)}`,
      );
    }
  };
  const publishPayload = {
    draft: false,
    target_commitish: targetSha,
    ...(latest === false ? { make_latest: 'false' } : {}),
  };
  let publishError = null;
  let patched = null;
  for (let attempt = 1; ; attempt += 1) {
    publishError = null;
    patched = null;
    try {
      patched = await rest.request('PATCH', `/repos/${repo}/releases/${encodeURIComponent(String(draftId))}`, { body: publishPayload });
      break;
    } catch (error) {
      if (isAlreadyExistsError(error, 'tag_name')) {
        log(`${tag}: another release was published before draft #${draftId}; checking the published release`);
        const concurrent = await waitForRelease({
          read: () => readPublishedReleaseByTag(rest, repo, tag, readRetry),
          check: (release) => (release
            ? { status: 'ok', value: release }
            : { status: 'retry', message: `${tag}: concurrent published release is not visible yet` }),
          retryDelays,
          sleep,
        });
        return completePublishedRelease({
          client: rest,
          repo,
          tag,
          targetSha,
          normalizedTarget,
          published: concurrent,
          localFiles,
          log,
          retryDelays,
          transientAttempts,
          sleep,
        });
      }
      publishError = error;
      if (isRetryableRestError(error) && attempt < transientAttempts) {
        const waitMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 1000;
        log(`${tag}: PATCH draft #${draftId} failed (${firstErrorLine(error)}); checking release state in ${waitMs}ms (attempt ${attempt}/${transientAttempts})`);
        await sleep(waitMs);
        const [byId, byTag] = await Promise.all([
          readReleaseById(rest, repo, draftId, readRetry),
          readPublishedReleaseByTag(rest, repo, tag, readRetry),
        ]);
        assertExpectedDraftTag(byId);
        if (byTag && byTag.id !== draftId) {
          // Defer concurrent reconciliation to Step 8 so inconclusive `byId` reads are rechecked first.
          break;
        }
        if (byTag || (byId && !byId.draft)) {
          break;
        }
        if (byId && byId.draft) {
          validateDraftReadyToPublish(byId, { tag, draftId, localFiles });
          const retryTagCommit = await readTagCommit(rest, repo, tag, readRetry);
          if (retryTagCommit && retryTagCommit !== normalizedTarget) {
            throw new Error(
              `${tag}: tag now points to ${retryTagCommit}, expected pinned commit ${targetSha}; `
              + `leaving draft #${draftId} unpublished`,
            );
          }
          continue;
        }
      }
      break;
    }
  }
  assertExpectedDraftTag(patched);

  // 8. Verify by ID and by tag (handles both eventual consistency and HTTP 500 after publish succeeded).
  const requiredConcurrentRechecks = Math.min(2, retryDelays.length);
  let concurrentRechecks = 0;
  try {
    const confirmed = await waitForRelease({
      read: async () => {
        const [byId, byTag] = await Promise.all([
          readReleaseById(rest, repo, draftId, readRetry),
          readPublishedReleaseByTag(rest, repo, tag, readRetry),
        ]);
        return { byId, byTag };
      },
      check: ({ byId, byTag }) => {
        if (byId && byId.tag_name && byId.tag_name !== tag) {
          return {
            status: 'fail',
            message: `${tag}: draft #${draftId} ${byId.draft ? 'has' : 'was published under'} unexpected tag_name ${JSON.stringify(byId.tag_name)}`,
          };
        }
        if (byTag && byTag.id !== draftId) {
          if (!publishError) {
            return {
              status: 'retry',
              message: `${tag}: draft #${draftId} is not yet visible as published on ${tag} (tag currently points to release #${byTag.id})`,
            };
          }
          concurrentRechecks += 1;
          if (concurrentRechecks <= requiredConcurrentRechecks) {
            return {
              status: 'retry',
              message: `${tag}: rechecking draft #${draftId} before accepting concurrent release #${byTag.id}`,
            };
          }
          return { status: 'ok', value: { kind: 'concurrent', release: byTag } };
        }
        const release = byTag ?? (byId && !byId.draft ? byId : null);
        if (!release || release.draft) {
          return { status: 'retry', message: `${tag}: draft #${draftId} is not yet visible as published` };
        }
        if (release.tag_name !== tag) {
          return {
            status: 'fail',
            message: `${tag}: published release #${release.id} has unexpected tag_name ${JSON.stringify(release.tag_name)}`,
          };
        }
        for (const local of localFiles) {
          const asset = (release.assets ?? []).find((item) => item.name === local.name);
          const verdict = inspectUploadedAsset(tag, local, asset);
          if (verdict.status !== 'ok') return verdict;
        }
        return { status: 'ok', value: { kind: 'ours', release } };
      },
      retryDelays,
      sleep,
    });
    if (confirmed.kind === 'concurrent') {
      log(`${tag}: release #${confirmed.release.id} was published in the meantime; reconciling missing assets`);
      return completePublishedRelease({
        client: rest,
        repo,
        tag,
        targetSha,
        normalizedTarget,
        published: confirmed.release,
        localFiles,
        log,
        retryDelays,
        transientAttempts,
        sleep,
      });
    }
  } catch (verifyError) {
    if (publishError) {
      throw new Error(`${tag}: failed to publish draft #${draftId} (${firstErrorLine(publishError)}); ${verifyError.message}`);
    }
    throw verifyError;
  }

  if (publishError) {
    log(`${tag}: confirmed published release #${draftId} after publish error (${firstErrorLine(publishError)})`);
  } else {
    log(`${tag}: created and published release #${draftId} at ${targetSha} with ${uploaded.length} verified file(s)`);
  }
  return { status: 'created', tag, releaseId: draftId, kept: [], uploaded };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        tag: { type: 'string' },
        target: { type: 'string' },
        title: { type: 'string' },
        'notes-file': { type: 'string' },
        'generate-notes': { type: 'boolean', default: false },
        'not-latest': { type: 'boolean', default: false },
        repo: { type: 'string' },
      },
    });
    await publishRelease({
      tag: values.tag,
      targetSha: values.target,
      title: values.title,
      notesFile: values['notes-file'] || null,
      generateNotes: values['generate-notes'],
      latest: !values['not-latest'],
      files: positionals,
      repo: values.repo || process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
    });
  } catch (error) {
    if (error?.stderr) process.stderr.write(String(error.stderr));
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
