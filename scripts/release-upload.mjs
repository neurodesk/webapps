#!/usr/bin/env node
// Safely create, resume or complete a GitHub release without ever replacing an
// already-published file. Uses only Node built-ins and scripts/lib/github-release.mjs
// so release jobs with write permissions need no npm dependencies.
// Usage: node scripts/release-upload.mjs --tag TAG --target SHA [--title TITLE] [--notes-file FILE | --generate-notes] [--not-latest] FILE...
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readExistingRelease } from './lib/github-release.mjs';

const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function isCommitSha(value) {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

function firstErrorLine(error) {
  return String(error?.stderr || error?.message || error).trim().split(/\r?\n/)[0];
}

function defaultGh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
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
  if (!asset || !local) return false;
  if (asset.state != null && asset.state !== 'uploaded') return false;
  return (
    asset.name === local.name
    && asset.size === local.size
    && typeof asset.digest === 'string'
    && asset.digest.toLowerCase() === `sha256:${local.sha256}`
  );
}

export function readReleaseWithDigests(gh, tag) {
  const release = readExistingRelease(gh, tag);
  if (!release) return null;
  const assets = (release.assets ?? []).map((asset) => {
    if (asset.digest || !asset.apiUrl) return asset;
    const detail = JSON.parse(gh(['api', asset.apiUrl]));
    return {
      ...asset,
      digest: detail.digest ?? asset.digest,
      size: detail.size ?? asset.size,
      state: detail.state ?? asset.state,
    };
  });
  return { ...release, assets };
}

export function readTagCommit(gh, tag, { repo }) {
  const raw = gh(['api', `repos/${repo}/git/matching-refs/tags/${encodeURIComponent(tag)}`]);
  const refs = JSON.parse(raw);
  if (!Array.isArray(refs)) {
    throw new Error(`Unexpected response when checking tag ${tag}`);
  }
  const match = refs.find((entry) => entry?.ref === `refs/tags/${tag}`);
  if (!match) return null;
  let object = match.object;
  for (let depth = 0; depth < 10 && object?.type === 'tag'; depth += 1) {
    const tagObject = JSON.parse(gh(['api', `repos/${repo}/git/tags/${encodeURIComponent(object.sha)}`]));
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

export function uploadAndVerifyFile({ gh, tag, local, clobber = false, log = console.log }) {
  const args = ['release', 'upload', tag, local.path, ...(clobber ? ['--clobber'] : [])];
  let uploadError = null;
  try {
    gh(args);
  } catch (error) {
    uploadError = error;
  }
  const latest = readReleaseWithDigests(gh, tag);
  const asset = latest?.assets?.find((item) => item.name === local.name);
  if (assetMatchesLocal(asset, local)) {
    if (uploadError) {
      log(`${tag}: verified ${local.name} after upload error (${firstErrorLine(uploadError)}): ${local.size} bytes, sha256:${local.sha256}`);
    }
    return asset;
  }
  if (uploadError) {
    const detail = describeAssetMismatch(tag, local, asset);
    throw new Error(`${tag}: failed to upload ${local.name} (${firstErrorLine(uploadError)}); ${detail}`);
  }
  throw new Error(describeAssetMismatch(tag, local, asset));
}

function assertAllFilesVerified(release, tag, localFiles) {
  const assets = release?.assets ?? [];
  for (const local of localFiles) {
    const asset = assets.find((item) => item.name === local.name);
    if (!assetMatchesLocal(asset, local)) {
      throw new Error(describeAssetMismatch(tag, local, asset));
    }
  }
}

export async function publishRelease({
  tag,
  targetSha,
  title,
  notesFile = null,
  generateNotes = true,
  latest = true,
  files,
  repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  gh = defaultGh,
  log = console.log,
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
  const normalizedTarget = targetSha.toLowerCase();

  const existing = readReleaseWithDigests(gh, tag);

  if (existing && !existing.isDraft) {
    const kept = [];
    const uploaded = [];
    const missing = [];
    for (const local of localFiles) {
      const present = (existing.assets ?? []).find((asset) => asset.name === local.name);
      if (present) {
        if (present.state != null && present.state !== 'uploaded') {
          throw new Error(
            `${tag}: published release has incomplete asset ${local.name} (state=${present.state}); `
            + 'refusing to replace an asset on a published release',
          );
        }
        log(`${tag}: published release already has ${local.name}; keeping existing file`);
        kept.push(local.name);
      } else {
        missing.push(local);
      }
    }
    if (missing.length) {
      const tagCommit = readTagCommit(gh, tag, { repo });
      if (tagCommit && tagCommit !== normalizedTarget) {
        throw new Error(
          `${tag}: existing tag points to ${tagCommit}, expected pinned commit ${targetSha}; `
          + 'refusing to add files built from another commit',
        );
      }
      for (const local of missing) {
        uploadAndVerifyFile({ gh, tag, local, clobber: false, log });
        log(`${tag}: added missing ${local.name} (${local.size} bytes, sha256:${local.sha256})`);
        uploaded.push(local.name);
      }
    }
    return { status: uploaded.length ? 'added' : 'unchanged', tag, kept, uploaded };
  }

  const tagCommit = readTagCommit(gh, tag, { repo });
  if (tagCommit && tagCommit !== normalizedTarget) {
    throw new Error(
      `${tag}: existing tag points to ${tagCommit}, expected pinned commit ${targetSha}; `
      + 'refusing to publish release under a tag pointing at another commit',
    );
  }

  if (existing && existing.isDraft) {
    if (isCommitSha(existing.targetCommitish) && existing.targetCommitish.toLowerCase() !== normalizedTarget) {
      throw new Error(
        `${tag}: existing draft targets ${existing.targetCommitish}, expected pinned commit ${targetSha}; `
        + 'refusing to publish draft built for another commit',
      );
    }
    const kept = [];
    const uploaded = [];
    for (const local of localFiles) {
      const present = (existing.assets ?? []).find((asset) => asset.name === local.name);
      if (present && assetMatchesLocal(present, local)) {
        log(`${tag}: draft already has matching ${local.name}; keeping`);
        kept.push(local.name);
      } else {
        const clobber = Boolean(present);
        uploadAndVerifyFile({ gh, tag, local, clobber, log });
        log(`${tag}: ${clobber ? 'replaced' : 'uploaded'} draft asset ${local.name} (${local.size} bytes, sha256:${local.sha256})`);
        uploaded.push(local.name);
      }
    }
    const verified = readReleaseWithDigests(gh, tag);
    assertAllFilesVerified(verified, tag, localFiles);
    const editArgs = ['release', 'edit', tag, '--draft=false', '--target', targetSha];
    if (!latest) editArgs.push('--latest=false');
    gh(editArgs);
    log(`${tag}: completed and published draft release at ${targetSha}`);
    return { status: 'published-draft', tag, kept, uploaded };
  }

  if (tagCommit) {
    log(`${tag}: existing tag points to pinned commit ${targetSha}; creating draft release`);
  }
  const createArgs = ['release', 'create', tag, '--draft', '--target', targetSha, '--title', title || tag];
  if (notesFile) createArgs.push('--notes-file', notesFile);
  else if (generateNotes) createArgs.push('--generate-notes');
  if (!latest) createArgs.push('--latest=false');
  gh(createArgs);

  const uploaded = [];
  for (const local of localFiles) {
    uploadAndVerifyFile({ gh, tag, local, clobber: false, log });
    uploaded.push(local.name);
  }
  const verified = readReleaseWithDigests(gh, tag);
  assertAllFilesVerified(verified, tag, localFiles);
  const editArgs = ['release', 'edit', tag, '--draft=false', '--target', targetSha];
  if (!latest) editArgs.push('--latest=false');
  gh(editArgs);
  log(`${tag}: created and published release at ${targetSha} with ${uploaded.length} verified file(s)`);
  return { status: 'created', tag, kept: [], uploaded };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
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
    generateNotes: values['notes-file'] ? false : (values['generate-notes'] || true),
    latest: !values['not-latest'],
    files: positionals,
    repo: values.repo || process.env.GITHUB_REPOSITORY || 'neurodesk/webapps',
  });
}
