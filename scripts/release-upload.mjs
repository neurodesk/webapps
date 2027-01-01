#!/usr/bin/env node
// Safely create or complete a GitHub release using REST calls by release ID.
// Never uses `gh release view|upload|edit`, never passes `--clobber`, never
// modifies or publishes pre-existing drafts, and never replaces a complete
// (`uploaded`) asset of a published release. Uses only Node built-ins so
// release jobs with write permissions need no npm dependencies.
// Usage: node scripts/release-upload.mjs --tag TAG --target SHA [--title TITLE] [--notes-file FILE | --generate-notes] [--not-latest] FILE...
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createSleepBudget, ghErrorSummary, isRetryableGhError, isRetryableHttpStatus } from './lib/github-release.mjs';
import { checkReceipt } from './lib/standalone-import.mjs';

const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/i;

// Total wait ~30 s across 5 retries to absorb GitHub eventual-consistency lag
// right after create, upload or publish.
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000, 15000]);
export const DEFAULT_TRANSIENT_ATTEMPTS = 3;
export const DEFAULT_INCOMPLETE_RECHECK_DELAY_MS = 10_000;
export const AUTO_DRAFT_MARKER = '<!-- neurodesk-release-upload:auto-draft -->';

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
    async downloadAssetText(repo, asset) {
      if (asset?.id == null) {
        throw new Error(`Cannot download asset ${asset?.name ?? 'unknown'}: missing asset id`);
      }
      const url = `${baseUrl}/repos/${repo}/releases/assets/${encodeURIComponent(String(asset.id))}`;
      const headers = {
        ...baseHeaders(),
        accept: 'application/octet-stream',
      };
      const response = await fetchImpl(url, { method: 'GET', headers });
      const text = await response.text();
      if (!response.ok) {
        throw new GitHubApiError(`GET ${url}: HTTP ${response.status} ${text || response.statusText || 'request failed'}`, {
          status: response.status,
          data: text,
          method: 'GET',
          url,
        });
      }
      return text;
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

export function isAutoDraft(release) {
  return Boolean(release?.draft === true && typeof release?.body === 'string' && release.body.includes(AUTO_DRAFT_MARKER));
}

function appendAutoDraftMarker(body) {
  const text = typeof body === 'string' ? body : '';
  if (text.includes(AUTO_DRAFT_MARKER)) return text;
  return text ? `${text.replace(/\s+$/, '')}\n\n${AUTO_DRAFT_MARKER}\n` : `${AUTO_DRAFT_MARKER}\n`;
}

export async function listAllReleases(client, repo, retryOptions = {}) {
  const all = [];
  for (let page = 1; page <= 100; page += 1) {
    const batch = await retryRest(
      () => client.request('GET', `/repos/${repo}/releases?per_page=100&page=${page}`),
      { ...retryOptions, label: `GET /repos/${repo}/releases?page=${page}` },
    );
    if (!Array.isArray(batch)) {
      throw new Error(`Unexpected response when listing releases for ${repo} (page ${page})`);
    }
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function reportExistingDrafts({ client, repo, tag, notice, retryOptions, respectDeliberateDrafts = false }) {
  const listed = await listAllReleases(client, repo, retryOptions);
  const drafts = listed.filter((release) => release?.draft === true && release?.tag_name === tag);
  if (respectDeliberateDrafts) {
    const deliberate = drafts.filter((draft) => !isAutoDraft(draft));
    if (deliberate.length) {
      throw new Error(
        `${tag}: deliberate draft release(s) #${deliberate.map((d) => d.id).join(', #')} already exist; `
        + 'refusing to publish automatically (publish or delete the draft manually)',
      );
    }
    for (const draft of drafts) {
      notice(
        `${tag}: ignoring leftover auto-draft release #${draft.id} (target=${draft.target_commitish ?? 'unknown'}); creating a new draft`,
      );
    }
    return;
  }
  for (const draft of drafts) {
    notice(
      `${tag}: leaving existing draft release #${draft.id} untouched (target=${draft.target_commitish ?? 'unknown'}); creating a new draft`,
    );
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function groupAssetSets(localFiles) {
  const checksums = [];
  const receipts = [];
  const remaining = [];
  for (const file of localFiles) {
    if (file.name.endsWith('.sha256')) checksums.push(file);
    else if (file.name.endsWith('.validation.txt')) receipts.push(file);
    else remaining.push(file);
  }

  remaining.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  const sets = [];
  for (const file of remaining) {
    const owner = [...sets]
      .sort((a, b) => b.archive.name.length - a.archive.name.length)
      .find((set) => file.name.startsWith(`${set.archive.name}.`));
    if (owner) owner.others.push(file);
    else sets.push({ archive: file, checksums: [], others: [], receipts: [] });
  }

  const findPrefixOwner = (name) => [...sets]
    .sort((a, b) => b.archive.name.length - a.archive.name.length)
    .find((set) => name.startsWith(`${set.archive.name}.`)) ?? null;

  for (const file of checksums) {
    const owner = findPrefixOwner(file.name);
    if (!owner) {
      throw new Error(`Checksum file does not belong to any archive set: ${file.name}`);
    }
    owner.checksums.push(file);
  }

  for (const file of receipts) {
    let owner = findPrefixOwner(file.name);
    if (!owner) {
      const npmMatch = /^([a-z0-9][a-z0-9-]*)-npm-[A-Za-z0-9._-]+\.validation\.txt$/i.exec(file.name);
      if (npmMatch) {
        const stemRe = new RegExp(`(?:^|-)${escapeRegExp(npmMatch[1])}-[0-9].*\\.tgz$`, 'i');
        const matches = sets.filter((set) => stemRe.test(set.archive.name));
        if (matches.length === 1) owner = matches[0];
      }
    }
    if (!owner) {
      throw new Error(`Validation receipt does not belong to any archive set: ${file.name}`);
    }
    owner.receipts.push(file);
  }

  sets.sort((a, b) => a.archive.name.localeCompare(b.archive.name));
  for (const set of sets) {
    set.checksums.sort((a, b) => a.name.localeCompare(b.name));
    set.others.sort((a, b) => a.name.localeCompare(b.name));
    set.receipts.sort((a, b) => a.name.localeCompare(b.name));
    // Always order non-receipts before receipts so validation receipts are uploaded last.
    set.files = [set.archive, ...set.checksums, ...set.others, ...set.receipts];
  }
  return sets;
}

export function verifyChecksumText(archiveName, expectedDigest, rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) {
    throw new Error(`${archiveName}.sha256: checksum file is empty`);
  }
  const want = expectedDigest.toLowerCase();
  for (const line of lines) {
    const match = /^([a-f0-9]{64})\s+[ *]?(\S+)$/i.exec(line);
    if (!match) {
      throw new Error(`${archiveName}.sha256: unexpected checksum line ${JSON.stringify(line)}`);
    }
    const [, digest, file] = match;
    if (file.split('/').at(-1) !== archiveName) {
      throw new Error(`${archiveName}.sha256: checksum names ${file}, expected ${archiveName}`);
    }
    if (digest.toLowerCase() !== want) {
      throw new Error(`${archiveName}.sha256: checksum records ${digest.toLowerCase()}, expected ${want}`);
    }
  }
}

export async function readStandaloneCatalogOnMain(client, repo, retryOptions = {}) {
  const entry = await retryRest(
    () => client.request('GET', `/repos/${repo}/contents/registry/standalone.json?ref=main`),
    { ...retryOptions, label: `GET /repos/${repo}/contents/registry/standalone.json?ref=main` },
  );
  let rawText = null;
  if (typeof entry === 'string') {
    rawText = entry;
  } else if (entry?.encoding === 'base64' && typeof entry.content === 'string' && entry.content.trim()) {
    rawText = Buffer.from(entry.content.replace(/\s+/g, ''), 'base64').toString('utf8');
  } else if (typeof entry?.sha === 'string' && entry.sha) {
    const blob = await retryRest(
      () => client.request('GET', `/repos/${repo}/git/blobs/${encodeURIComponent(entry.sha)}`),
      { ...retryOptions, label: `GET /repos/${repo}/git/blobs/${entry.sha}` },
    );
    if (blob?.encoding === 'base64' && typeof blob.content === 'string') {
      rawText = Buffer.from(blob.content.replace(/\s+/g, ''), 'base64').toString('utf8');
    }
  }
  if (!rawText) {
    throw new Error(`Could not read registry/standalone.json from main in ${repo}`);
  }
  try {
    return JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Could not parse registry/standalone.json from main in ${repo}: ${error.message}`);
  }
}

export function findCatalogReferences(catalogJson, filenames) {
  const targets = [...new Set(filenames)];
  const matched = new Set();
  const visit = (value) => {
    if (typeof value === 'string') {
      for (const name of targets) {
        if (value === name || value.endsWith(`/${name}`) || value.endsWith(`/${encodeURIComponent(name)}`)) {
          matched.add(name);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(catalogJson);
  return [...matched].sort();
}

async function deleteAssetByIdWithRetry(client, repo, assetId, retryOptions) {
  await retryRest(async () => {
    try {
      await client.request('DELETE', `/repos/${repo}/releases/assets/${encodeURIComponent(String(assetId))}`);
    } catch (error) {
      if (error?.status === 404) return;
      throw error;
    }
  }, { ...retryOptions, label: `DELETE /repos/${repo}/releases/assets/${assetId}` });
}

function classifyRemoteSet(set, release) {
  const remoteByName = new Map();
  for (const asset of release?.assets ?? []) {
    remoteByName.set(asset.name, asset);
  }
  const uploaded = [];
  const starters = [];
  const missing = [];
  const unexpected = [];
  for (const local of set.files) {
    const remote = remoteByName.get(local.name);
    if (!remote) {
      missing.push(local);
    } else if (isUploadedAsset(remote)) {
      uploaded.push({ local, asset: remote });
    } else if (remote.state === 'starter') {
      starters.push({ local, asset: remote });
    } else {
      unexpected.push({ local, asset: remote });
    }
  }
  const uploadedReceipts = set.receipts
    .map((receipt) => ({ local: receipt, asset: remoteByName.get(receipt.name) }))
    .filter(({ asset }) => isUploadedAsset(asset));
  const complete = uploaded.length === set.files.length;
  const absent = uploaded.length === 0 && starters.length === 0 && unexpected.length === 0;
  const allUploadedMatchLocal = uploaded.every(({ local, asset }) => assetMatchesLocal(asset, local));
  const needsDigestWait = uploaded.some(({ local, asset }) => asset.size === local.size && !asset.digest);
  return {
    remoteByName,
    uploaded,
    starters,
    missing,
    unexpected,
    uploadedReceipts,
    complete,
    absent,
    allUploadedMatchLocal,
    needsDigestWait,
  };
}

async function verifyPublishedSetsConsistency({
  client,
  repo,
  tag,
  releaseId,
  sets,
  log,
  retryDelays,
  transientAttempts = DEFAULT_TRANSIENT_ATTEMPTS,
  sleep,
}) {
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, log };
  const expectedNames = sets.flatMap((set) => set.files.map((file) => file.name));
  const finalRelease = await waitForRelease({
    read: () => readReleaseById(client, repo, releaseId, readRetry),
    check: (release) => {
      if (!release) {
        return { status: 'retry', message: `${tag}: release #${releaseId} is not visible for post-upload verification` };
      }
      if (release.draft) {
        return { status: 'fail', message: `${tag}: release #${releaseId} is still a draft during post-upload verification` };
      }
      const byName = new Map((release.assets ?? []).map((asset) => [asset.name, asset]));
      for (const name of expectedNames) {
        const asset = byName.get(name);
        if (!asset) {
          return { status: 'retry', message: `${tag}: asset ${name} is missing on release #${releaseId}` };
        }
        if (!isUploadedAsset(asset)) {
          return { status: 'retry', message: `${tag}: asset ${name} on release #${releaseId} is in state ${asset.state}` };
        }
        if (!SHA256_DIGEST_RE.test(asset.digest || '')) {
          return { status: 'retry', message: `${tag}: asset ${name} on release #${releaseId} has no SHA-256 digest yet` };
        }
      }
      return { status: 'ok', value: release };
    },
    retryDelays,
    sleep,
  });

  const byName = new Map((finalRelease.assets ?? []).map((asset) => [asset.name, asset]));
  for (const set of sets) {
    const archiveAsset = byName.get(set.archive.name);
    const archiveDigest = SHA256_DIGEST_RE.exec(archiveAsset.digest || '')[1].toLowerCase();
    for (const checksum of set.checksums) {
      const asset = byName.get(checksum.name);
      const text = await retryRest(
        () => client.downloadAssetText(repo, asset),
        { ...readRetry, label: `GET asset ${asset.name} (#${asset.id})` },
      );
      verifyChecksumText(set.archive.name, archiveDigest, text);
    }
    for (const receipt of set.receipts) {
      const asset = byName.get(receipt.name);
      const text = await retryRest(
        () => client.downloadAssetText(repo, asset),
        { ...readRetry, label: `GET asset ${asset.name} (#${asset.id})` },
      );
      checkReceipt({
        name: set.archive.name,
        digest: archiveDigest,
        platform: null,
        native: { portable: false },
        text,
      });
    }
    log(`${tag}: verified release #${releaseId} consistency for ${set.archive.name} (sha256:${archiveDigest})`);
  }
}

async function reconcilePublishedSets({
  client,
  repo,
  tag,
  releaseId,
  uploadBaseUrl,
  sets,
  log,
  retryDelays,
  transientAttempts = DEFAULT_TRANSIENT_ATTEMPTS,
  incompleteRecheckDelayMs = DEFAULT_INCOMPLETE_RECHECK_DELAY_MS,
  sleep,
}) {
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, log };
  const kept = [];
  const uploaded = [];
  const keptSets = [];
  const uploadedSets = [];
  const repairedSets = [];
  const replacedSets = [];

  let release = await readReleaseById(client, repo, releaseId, readRetry);
  if (!release || release.draft) {
    throw new Error(`${tag}: published release #${releaseId} is missing or is a draft`);
  }

  for (const set of sets) {
    let state = classifyRemoteSet(set, release);
    if (state.unexpected.length) {
      const bad = state.unexpected.map(({ local, asset }) => `${local.name} (state=${asset.state})`).join(', ');
      throw new Error(`${tag}: release #${releaseId} has asset(s) in unexpected state: ${bad}`);
    }
    if (!state.complete && !state.absent && state.needsDigestWait) {
      release = await waitForRelease({
        read: () => readReleaseById(client, repo, releaseId, readRetry),
        check: (current) => {
          if (!current) return { status: 'retry', message: `${tag}: release #${releaseId} not visible` };
          const next = classifyRemoteSet(set, current);
          if (!next.complete && next.needsDigestWait) {
            return { status: 'retry', message: `${tag}: waiting for GitHub asset digest on set ${set.archive.name}` };
          }
          return { status: 'ok', value: current };
        },
        retryDelays,
        sleep,
      });
      state = classifyRemoteSet(set, release);
    }

    if (state.complete) {
      const skippedNames = set.files.map((file) => file.name);
      log(
        `${tag}: set ${set.archive.name} is already complete on release #${releaseId}; `
        + `keeping existing files and leaving out local ${skippedNames.join(', ')}`,
      );
      kept.push(...skippedNames);
      keptSets.push(set.archive.name);
      continue;
    }

    if (state.absent) {
      for (const local of set.files) {
        await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
        log(`${tag}: uploaded ${local.name} to published release #${releaseId} (${local.size} bytes, sha256:${local.sha256})`);
        uploaded.push(local.name);
      }
      uploadedSets.push(set.archive.name);
      release = (await readReleaseById(client, repo, releaseId, readRetry)) ?? release;
      continue;
    }

    // Incomplete set: try adding only missing files when all currently uploaded files match local bytes.
    let needsFullReplace = !state.allUploadedMatchLocal;
    if (!needsFullReplace) {
      const alreadyMatching = new Set(state.uploaded.map(({ local }) => local.name));
      for (const { local, asset } of state.starters) {
        if (asset.id == null) {
          throw new Error(`${tag}: incomplete asset ${local.name} (state=${asset.state}) has no asset id`);
        }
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
          if (assetMatchesLocal(cleanup.asset, local)) {
            log(`${tag}: starter asset #${asset.id} (${local.name}) settled to uploaded matching local bytes; keeping`);
            alreadyMatching.add(local.name);
          } else {
            needsFullReplace = true;
            break;
          }
        } else {
          log(`${tag}: deleted incomplete starter asset #${asset.id} (${local.name}) before adding missing files`);
        }
      }
      if (!needsFullReplace) {
        const setUploaded = [];
        const setKept = [];
        for (const local of set.files) {
          if (alreadyMatching.has(local.name)) {
            log(`${tag}: keeping matching ${local.name} on published release #${releaseId}`);
            setKept.push(local.name);
            continue;
          }
          await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
          log(`${tag}: added missing ${local.name} to published release #${releaseId} (${local.size} bytes, sha256:${local.sha256})`);
          setUploaded.push(local.name);
        }
        kept.push(...setKept);
        uploaded.push(...setUploaded);
        repairedSets.push(set.archive.name);
        release = (await readReleaseById(client, repo, releaseId, readRetry)) ?? release;
        continue;
      }
    }

    // Incomplete set with bytes from an interrupted OTHER build:
    // Require ALL safety guards before deleting any uploaded asset of this set.
    const guardRefusal = (observed, phase) => {
      const presentNames = observed.uploaded.map(({ local }) => local.name).join(', ') || 'none';
      const missingNames = observed.missing.map((local) => local.name).join(', ') || 'none';
      const receiptNames = observed.uploadedReceipts.map(({ local }) => local.name).join(', ');
      return new Error(
        `${tag}: set ${set.archive.name} on release #${releaseId} is incomplete (${phase}; uploaded: ${presentNames}; missing: ${missingNames}), `
        + `but validation receipt(s) ${receiptNames} are in state uploaded; refusing to delete uploaded files. `
        + `Inspect release #${releaseId} manually before retrying.`,
      );
    };

    const read1 = await readReleaseById(client, repo, releaseId, readRetry);
    if (!read1 || read1.draft) {
      throw new Error(`${tag}: published release #${releaseId} disappeared or became a draft during safety check`);
    }
    const state1 = classifyRemoteSet(set, read1);
    if (state1.complete) {
      const skippedNames = set.files.map((file) => file.name);
      log(
        `${tag}: set ${set.archive.name} is complete on re-read of release #${releaseId}; `
        + `keeping existing files and leaving out local ${skippedNames.join(', ')}`,
      );
      kept.push(...skippedNames);
      keptSets.push(set.archive.name);
      release = read1;
      continue;
    }
    if (state1.absent) {
      for (const local of set.files) {
        await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
        uploaded.push(local.name);
      }
      uploadedSets.push(set.archive.name);
      release = (await readReleaseById(client, repo, releaseId, readRetry)) ?? read1;
      continue;
    }
    if (state1.uploadedReceipts.length > 0 || set.receipts.length === 0) {
      throw guardRefusal(state1, 'first re-read');
    }

    log(
      `${tag}: set ${set.archive.name} on release #${releaseId} is incomplete from another build without an uploaded receipt; `
      + `waiting ${incompleteRecheckDelayMs}ms before second confirmation read`,
    );
    await sleep(incompleteRecheckDelayMs);

    const read2 = await readReleaseById(client, repo, releaseId, readRetry);
    if (!read2 || read2.draft) {
      throw new Error(`${tag}: published release #${releaseId} disappeared or became a draft during second safety read`);
    }
    const state2 = classifyRemoteSet(set, read2);
    if (state2.complete) {
      const skippedNames = set.files.map((file) => file.name);
      log(
        `${tag}: set ${set.archive.name} became complete by second read of release #${releaseId}; `
        + `keeping existing files and leaving out local ${skippedNames.join(', ')}`,
      );
      kept.push(...skippedNames);
      keptSets.push(set.archive.name);
      release = read2;
      continue;
    }
    if (state2.absent) {
      for (const local of set.files) {
        await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
        uploaded.push(local.name);
      }
      uploadedSets.push(set.archive.name);
      release = (await readReleaseById(client, repo, releaseId, readRetry)) ?? read2;
      continue;
    }
    if (state2.uploadedReceipts.length > 0 || set.receipts.length === 0) {
      throw guardRefusal(state2, 'second re-read');
    }
    if (state2.allUploadedMatchLocal && state2.starters.length === 0) {
      const setNames = new Set(state2.uploaded.map(({ local }) => local.name));
      for (const local of set.files) {
        if (setNames.has(local.name)) {
          kept.push(local.name);
        } else {
          await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
          uploaded.push(local.name);
        }
      }
      repairedSets.push(set.archive.name);
      release = (await readReleaseById(client, repo, releaseId, readRetry)) ?? read2;
      continue;
    }

    // Check registry/standalone.json on main before deleting any uploaded asset.
    const catalogJson = await readStandaloneCatalogOnMain(client, repo, readRetry);
    const listed = findCatalogReferences(catalogJson, set.files.map((file) => file.name));
    if (listed.length > 0) {
      throw new Error(
        `${tag}: refusing to replace incomplete set ${set.archive.name} on release #${releaseId} because `
        + `registry/standalone.json on main already references ${listed.join(', ')}. `
        + `Inspect release #${releaseId} and registry/standalone.json on main manually.`,
      );
    }

    // Delete ONLY the assets of this incomplete set.
    const setNames = new Set(set.files.map((file) => file.name));
    const receiptNames = new Set(set.receipts.map((file) => file.name));
    const assetsToDelete = (read2.assets ?? []).filter((asset) => setNames.has(asset.name));
    for (const asset of assetsToDelete) {
      if (asset.id == null) {
        throw new Error(`${tag}: cannot delete incomplete set asset ${asset.name} without an asset id`);
      }
      if (receiptNames.has(asset.name) && isUploadedAsset(asset)) {
        throw guardRefusal(state2, 'pre-delete check');
      }
      await deleteAssetByIdWithRetry(client, repo, asset.id, readRetry);
      log(`${tag}: deleted incomplete-set asset #${asset.id} (${asset.name}) from release #${releaseId}`);
    }

    // Wait until deleted assets are no longer visible on releaseId before uploading fresh bytes.
    await waitForRelease({
      read: () => readReleaseById(client, repo, releaseId, readRetry),
      check: (current) => {
        if (!current) return { status: 'retry', message: `${tag}: release #${releaseId} not visible after deleting incomplete set` };
        const lingering = (current.assets ?? []).filter((asset) => setNames.has(asset.name));
        if (lingering.length) {
          return { status: 'retry', message: `${tag}: deleted asset(s) ${lingering.map((a) => a.name).join(', ')} still visible on release #${releaseId}` };
        }
        return { status: 'ok', value: current };
      },
      retryDelays,
      sleep,
    });

    // Upload the fresh set (non-receipts first, receipts last).
    for (const local of set.files) {
      await uploadAndVerifyById({ client, repo, tag, releaseId, uploadBaseUrl, local, log, retryDelays, transientAttempts, sleep });
      log(`${tag}: uploaded replacement ${local.name} to published release #${releaseId} (${local.size} bytes, sha256:${local.sha256})`);
      uploaded.push(local.name);
    }
    replacedSets.push(set.archive.name);
    release = (await readReleaseById(client, repo, releaseId, readRetry)) ?? release;
  }

  const status = uploaded.length ? (replacedSets.length ? 'repaired' : 'added') : 'unchanged';
  return { status, tag, releaseId, kept, uploaded, keptSets, uploadedSets, repairedSets, replacedSets };
}

export async function checkReleaseTarget({
  tag,
  targetSha,
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  client = null,
  log = console.log,
  retryDelays = DEFAULT_RETRY_DELAYS_MS,
  transientAttempts = DEFAULT_TRANSIENT_ATTEMPTS,
  sleep = delay,
}) {
  if (!tag) throw new Error('Release --tag is required');
  if (!isCommitSha(targetSha)) {
    throw new Error(`Release --target must be a full commit SHA, got ${JSON.stringify(targetSha ?? '')}`);
  }
  const rest = client ?? createGitHubRestClient();
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, log };
  const normalizedTarget = targetSha.toLowerCase();

  const published = await readPublishedReleaseByTag(rest, repo, tag, readRetry);
  if (!published || published.draft) {
    throw new Error(`${tag}: published GitHub release does not exist; refusing to proceed`);
  }
  const tagCommit = await readTagCommit(rest, repo, tag, readRetry);
  if (!tagCommit) {
    throw new Error(`${tag}: git tag does not exist on GitHub; refusing to proceed`);
  }
  if (tagCommit !== normalizedTarget) {
    throw new Error(`${tag}: git tag points to ${tagCommit}, expected commit ${targetSha}; refusing to proceed`);
  }
  log(`${tag}: verified published release #${published.id} at ${tagCommit}`);
  return { release: published, releaseId: published.id, tagCommit };
}

export async function attachReleaseSets({
  tag,
  targetSha,
  files,
  allowCreate = false,
  title = null,
  notesFile = null,
  generateNotes = false,
  latest = true,
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  client = null,
  log = console.log,
  notice = (message) => {
    if (process.env.GITHUB_ACTIONS) console.log(`::notice::${message}`);
    log(message);
  },
  retryDelays = DEFAULT_RETRY_DELAYS_MS,
  transientAttempts = DEFAULT_TRANSIENT_ATTEMPTS,
  incompleteRecheckDelayMs = DEFAULT_INCOMPLETE_RECHECK_DELAY_MS,
  sleep = delay,
}) {
  if (!tag) throw new Error('Release --tag is required');
  if (!isCommitSha(targetSha)) {
    throw new Error(`Release --target must be a full commit SHA, got ${JSON.stringify(targetSha ?? '')}`);
  }
  if (!Array.isArray(files) || !files.length) {
    throw new Error('At least one release file is required');
  }
  const localFiles = await Promise.all(files.map(hashFile));
  const seenNames = new Set();
  for (const local of localFiles) {
    if (seenNames.has(local.name)) {
      throw new Error(`Duplicate release file name: ${local.name}`);
    }
    seenNames.add(local.name);
  }
  const sets = groupAssetSets(localFiles);
  if (!sets.length) {
    throw new Error('No archive sets found in the provided release files');
  }
  for (const set of sets) {
    if (!set.checksums.length) {
      throw new Error(`${set.archive.name}: archive set is missing its .sha256 checksum file`);
    }
    if (!set.receipts.length) {
      throw new Error(`${set.archive.name}: archive set is missing its .validation.txt receipt`);
    }
    // Verify local consistency before touching GitHub.
    for (const checksum of set.checksums) {
      verifyChecksumText(set.archive.name, set.archive.sha256, await readFile(checksum.path, 'utf8'));
    }
    for (const receipt of set.receipts) {
      checkReceipt({
        name: set.archive.name,
        digest: set.archive.sha256,
        platform: null,
        native: { portable: false },
        text: await readFile(receipt.path, 'utf8'),
      });
    }
  }

  const rest = client ?? createGitHubRestClient();
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, log };
  const normalizedTarget = targetSha.toLowerCase();

  const existingPublished = await readPublishedReleaseByTag(rest, repo, tag, readRetry);
  let result;
  if (!existingPublished) {
    if (!allowCreate) {
      throw new Error(`${tag}: published GitHub release does not exist; refusing to attach native assets`);
    }
    const orderedFiles = sets.flatMap((set) => set.files.map((file) => file.path));
    result = await publishRelease({
      tag,
      targetSha,
      title: title || tag,
      notesFile,
      generateNotes,
      latest,
      files: orderedFiles,
      repo,
      client: rest,
      log,
      notice,
      retryDelays,
      transientAttempts,
      sleep,
      reconcilePublished: async ({ published }) => {
        const tagCommit = await readTagCommit(rest, repo, tag, readRetry);
        if (!tagCommit) {
          throw new Error(`${tag}: git tag does not exist on GitHub for published release #${published.id}`);
        }
        if (tagCommit !== normalizedTarget) {
          throw new Error(
            `${tag}: existing tag points to ${tagCommit}, expected commit ${targetSha}; `
            + 'refusing to attach files built from another commit',
          );
        }
        const uploadBaseUrl = stripUploadTemplate(published.upload_url, {
          apiBase: rest.apiBase || 'https://api.github.com',
          repo,
          releaseId: published.id,
        });
        return reconcilePublishedSets({
          client: rest,
          repo,
          tag,
          releaseId: published.id,
          uploadBaseUrl,
          sets,
          log,
          retryDelays,
          transientAttempts,
          incompleteRecheckDelayMs,
          sleep,
        });
      },
    });
  } else {
    if (existingPublished.draft) {
      throw new Error(`${tag}: release #${existingPublished.id} is still a draft; refusing to attach native assets`);
    }
    const tagCommit = await readTagCommit(rest, repo, tag, readRetry);
    if (!tagCommit) {
      throw new Error(`${tag}: git tag does not exist on GitHub for published release #${existingPublished.id}`);
    }
    if (tagCommit !== normalizedTarget) {
      throw new Error(
        `${tag}: existing tag points to ${tagCommit}, expected commit ${targetSha}; `
        + 'refusing to attach files built from another commit',
      );
    }
    const uploadBaseUrl = stripUploadTemplate(existingPublished.upload_url, {
      apiBase: rest.apiBase || 'https://api.github.com',
      repo,
      releaseId: existingPublished.id,
    });
    result = await reconcilePublishedSets({
      client: rest,
      repo,
      tag,
      releaseId: existingPublished.id,
      uploadBaseUrl,
      sets,
      log,
      retryDelays,
      transientAttempts,
      incompleteRecheckDelayMs,
      sleep,
    });
  }

  await verifyPublishedSetsConsistency({
    client: rest,
    repo,
    tag,
    releaseId: result.releaseId,
    sets,
    log,
    retryDelays,
    transientAttempts,
    sleep,
  });
  return result;
}

export async function inspectComputeReleaseTarget({
  tag,
  targetSha,
  eventName = 'push',
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  client = null,
  log = console.log,
  warn = (message) => {
    if (process.env.GITHUB_ACTIONS) console.log(`::warning::${message}`);
    else console.warn(message);
  },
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
  const rest = client ?? createGitHubRestClient();
  const readRetry = { attempts: transientAttempts, retryDelays, sleep, log };
  const normalizedTarget = targetSha.toLowerCase();

  // 1. Published release check (API errors propagate after retries; never treated as "does not exist").
  const published = await readPublishedReleaseByTag(rest, repo, tag, readRetry);
  if (published && !published.draft) {
    if (eventName === 'workflow_dispatch') {
      throw new Error(
        `Release ${tag} already exists (published, #${published.id}); bump exes/compute-server/Cargo.toml to publish a new release.`,
      );
    }
    log(`Release ${tag} is already published (#${published.id}); bump exes/compute-server/Cargo.toml to publish a new release.`);
    return { publish: false, reason: 'already-published', releaseId: published.id };
  }

  // 2. Paginated release list catches stale 404 on /releases/tags/{tag} and inspects drafts.
  const listed = await listAllReleases(rest, repo, readRetry);
  const listedPublished = listed.find((release) => release?.draft === false && release?.tag_name === tag);
  if (listedPublished) {
    if (eventName === 'workflow_dispatch') {
      throw new Error(
        `Release ${tag} already exists (published, #${listedPublished.id}); bump exes/compute-server/Cargo.toml to publish a new release.`,
      );
    }
    log(`Release ${tag} is already published (#${listedPublished.id}); bump exes/compute-server/Cargo.toml to publish a new release.`);
    return { publish: false, reason: 'already-published', releaseId: listedPublished.id };
  }

  const drafts = listed.filter((release) => release?.draft === true && release?.tag_name === tag);
  const deliberateDrafts = drafts.filter((draft) => !isAutoDraft(draft));
  const autoDrafts = drafts.filter((draft) => isAutoDraft(draft));
  if (deliberateDrafts.length) {
    const ids = deliberateDrafts.map((draft) => `#${draft.id}`).join(', ');
    if (eventName === 'workflow_dispatch') {
      throw new Error(
        `Release ${tag} already exists as a deliberate draft (${ids}); publish/delete it or bump exes/compute-server/Cargo.toml.`,
      );
    }
    warn(`Draft release ${tag} already exists (${ids}); publish or delete it manually (publishing triggers standalone-catalog).`);
    return { publish: false, reason: 'deliberate-draft', draftIds: deliberateDrafts.map((draft) => draft.id) };
  }
  if (autoDrafts.length) {
    const ids = autoDrafts.map((draft) => `#${draft.id}`).join(', ');
    notice(`${tag}: ignoring leftover auto-draft release(s) ${ids} from an interrupted publishing run; a new draft will be created`);
  }

  // 3. Git tag without release: allow recovery when the tag points to the commit being built,
  //    otherwise refuse and name both commits.
  const tagCommit = await readTagCommit(rest, repo, tag, readRetry);
  if (tagCommit && tagCommit !== normalizedTarget) {
    throw new Error(
      `Git tag ${tag} exists without a GitHub release and points to ${tagCommit}, expected commit ${targetSha}; `
      + 'refusing to publish under a tag pointing at another commit.',
    );
  }
  if (tagCommit) {
    log(`${tag}: existing git tag points to commit ${targetSha} without a GitHub release; continuing publish recovery`);
  }
  return {
    publish: true,
    reason: tagCommit ? 'tag-without-release' : (autoDrafts.length ? 'leftover-auto-draft' : 'new'),
    ignoredAutoDraftIds: autoDrafts.map((draft) => draft.id),
  };
}

export async function publishRelease({
  tag,
  targetSha,
  title,
  notesFile = null,
  generateNotes = false,
  latest = true,
  markAutoDraft = false,
  respectDeliberateDrafts = false,
  noCompletePublished = false,
  reconcilePublished = null,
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

  const handleAlreadyPublished = async (published) => {
    if (noCompletePublished) {
      throw new Error(`${tag}: release #${published.id} is already published; refusing to modify a published release`);
    }
    if (reconcilePublished) {
      return reconcilePublished({ published, localFiles });
    }
    return completePublishedRelease({
      client: rest,
      repo,
      tag,
      targetSha,
      normalizedTarget,
      published,
      localFiles,
      log,
      retryDelays,
      transientAttempts,
      sleep,
    });
  };

  // 1. Check whether a published release already exists for this tag.
  //    HTTP 404 = not published; transient 5xx/429/transport errors retry; client errors stop immediately.
  const existingPublished = await readPublishedReleaseByTag(rest, repo, tag, readRetry);
  if (existingPublished) {
    return handleAlreadyPublished(existingPublished);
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

  // 3. Report any pre-existing drafts for this tag without touching them (and refuse if respectDeliberateDrafts sees an unmarked draft).
  await reportExistingDrafts({ client: rest, repo, tag, notice, retryOptions: readRetry, respectDeliberateDrafts });

  // 4. Create a fresh draft release and keep its release ID.
  //    Note: target_commitish is the pinned commit (confirmed working on historical commits
  //    even when workflow files differ from main, without needing workflows permission).
  const draftBody = markAutoDraft ? appendAutoDraftMarker(notesBody) : notesBody;
  const createPayload = {
    tag_name: tag,
    target_commitish: targetSha,
    name: title || tag,
    draft: true,
    ...(draftBody !== null ? { body: draftBody } : {}),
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
        return handleAlreadyPublished(concurrent);
      }
      if (isRetryableRestError(error) && attempt < transientAttempts) {
        const waitMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 1000;
        log(`${tag}: POST /releases failed (${firstErrorLine(error)}); retrying in ${waitMs}ms (attempt ${attempt}/${transientAttempts})`);
        await sleep(waitMs);
        const concurrent = await readPublishedReleaseByTag(rest, repo, tag, readRetry);
        if (concurrent) {
          return handleAlreadyPublished(concurrent);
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
    ...(markAutoDraft && notesBody !== null ? { body: notesBody } : {}),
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
        return handleAlreadyPublished(concurrent);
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
      return handleAlreadyPublished(confirmed.release);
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
        'check-target': { type: 'boolean', default: false },
        'attach-sets': { type: 'boolean', default: false },
        'allow-create': { type: 'boolean', default: false },
        'check-compute-target': { type: 'boolean', default: false },
        event: { type: 'string' },
        'github-output': { type: 'boolean', default: false },
        'mark-auto-draft': { type: 'boolean', default: false },
        'respect-deliberate-drafts': { type: 'boolean', default: false },
        'no-complete-published': { type: 'boolean', default: false },
        repo: { type: 'string' },
      },
    });
    const repo = values.repo || process.env.GITHUB_REPOSITORY || 'neurodesk/webapps';
    if (values['check-target']) {
      await checkReleaseTarget({
        tag: values.tag,
        targetSha: values.target,
        repo,
      });
    } else if (values['check-compute-target']) {
      const outcome = await inspectComputeReleaseTarget({
        tag: values.tag,
        targetSha: values.target,
        eventName: values.event || process.env.GITHUB_EVENT_NAME || 'push',
        repo,
      });
      if (values['github-output'] && process.env.GITHUB_OUTPUT) {
        await appendFile(process.env.GITHUB_OUTPUT, `publish=${outcome.publish ? 'true' : 'false'}\n`, 'utf8');
      } else {
        console.log(`publish=${outcome.publish ? 'true' : 'false'}`);
      }
    } else if (values['attach-sets']) {
      await attachReleaseSets({
        tag: values.tag,
        targetSha: values.target,
        allowCreate: values['allow-create'],
        title: values.title || null,
        notesFile: values['notes-file'] || null,
        generateNotes: values['generate-notes'],
        latest: !values['not-latest'],
        files: positionals,
        repo,
      });
    } else {
      await publishRelease({
        tag: values.tag,
        targetSha: values.target,
        title: values.title,
        notesFile: values['notes-file'] || null,
        generateNotes: values['generate-notes'],
        latest: !values['not-latest'],
        markAutoDraft: values['mark-auto-draft'],
        respectDeliberateDrafts: values['respect-deliberate-drafts'],
        noCompletePublished: values['no-complete-published'],
        files: positionals,
        repo,
      });
    }
  } catch (error) {
    if (error?.stderr) process.stderr.write(String(error.stderr));
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
