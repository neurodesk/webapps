// Level-triggered planner for app releases: compares each app's committed
// package.json version against published GitHub releases and expected native
// CLI archives so missed releases and incomplete native builds can be
// reconciled without relying on HEAD~1 diffs.
import { execFileSync } from 'node:child_process';
import { releasePlatform } from './portable-command.mjs';

/** Non-external target platforms expected from an app's native release sources. */
export function expectedNativePlatforms(sources = []) {
  return sources
    .filter((source) => !source.external)
    .flatMap((source) => source.targets.map((platform) => ({ platform, source })));
}

/** Expected native platforms missing either their archive or validation receipt on a release. */
export function missingNativePlatforms(sources = [], release) {
  const assets = release?.assets ?? [];
  const names = new Set(assets.map((asset) => asset.name));
  const missing = [];
  for (const { platform, source } of expectedNativePlatforms(sources)) {
    const archive = assets.find((asset) => releasePlatform(source.spec, asset.name) === platform);
    if (!archive || !names.has(`${archive.name}.validation.txt`)) {
      missing.push(platform);
    }
  }
  return missing;
}

/**
 * Compare current app versions against published GitHub releases.
 * - `untagged`: app's package.json version has no published `<id>-v<version>` release.
 * - `unbuilt`: `<id>-v<version>` exists and is published, but lacks one or more
 *   expected native CLI archives (or receipts).
 */
export function planUnreleasedApps({ apps, releases, natives = new Map() }) {
  const publishedByTag = new Map();
  for (const release of releases) {
    if (!release || release.draft || release.prerelease) continue;
    publishedByTag.set(release.tag_name, release);
  }
  const untagged = [];
  const unbuilt = [];
  for (const { id, version } of [...apps].sort((a, b) => a.id.localeCompare(b.id))) {
    const tag = `${id}-v${version}`;
    const existing = publishedByTag.get(tag);
    if (!existing) {
      untagged.push({ id, version, tag });
      continue;
    }
    const sources = natives.get(id) ?? [];
    const missing = missingNativePlatforms(sources, existing);
    if (missing.length) {
      unbuilt.push({ id, version, tag, missingPlatforms: missing });
    }
  }
  return { untagged, unbuilt };
}

/**
 * Find the commit that introduced `version` in `apps/<appId>/package.json` on the
 * current branch history, so a catch-up release tags the version bump itself
 * rather than shipping later unreleased commits under an older version.
 */
export function versionCommit(appId, version, { cwd, git = defaultGit } = {}) {
  const manifestPath = `apps/${appId}/package.json`;
  const commits = git(['log', '--first-parent', '--format=%H', '--', manifestPath], { cwd })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let introduced = null;
  for (const sha of commits) {
    let manifest;
    try {
      manifest = JSON.parse(git(['show', `${sha}:${manifestPath}`], { cwd }));
    } catch {
      break;
    }
    if (manifest.version === version) {
      introduced = sha;
    } else if (introduced) {
      break;
    } else {
      return null;
    }
  }
  return introduced;
}

function defaultGit(args, { cwd }) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** Whether `value` is a full hexadecimal git commit SHA (never a symbolic ref like `HEAD`). */
export function isPinnedCommit(value) {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

/** Refuse to emit release outputs when any targeted unreleased app lacks a pinned version commit. */
export function requireVersionCommits(untagged, { onlyIds = null } = {}) {
  const missing = untagged.filter((entry) => (!onlyIds || onlyIds.has(entry.id)) && !isPinnedCommit(entry.commit));
  if (!missing.length) return;
  const list = missing
    .map((entry) => `${entry.id}@${entry.version}${entry.commit ? ` (${entry.commit})` : ''}`)
    .join(', ');
  throw new Error(
    `Cannot determine a pinned version commit for unreleased app(s): ${list}. `
    + 'Ensure full git history is checked out (fetch-depth: 0) and that each package.json version is committed.',
  );
}

/** Attach each app's pinned version-introducing commit to a release matrix; never fall back to HEAD or GITHUB_SHA. */
export function attachReleaseCommits(matrix, commits) {
  if (!matrix || !Array.isArray(matrix.include)) {
    throw new Error('release_apps matrix is missing its include array');
  }
  if (!commits || typeof commits !== 'object' || Array.isArray(commits)) {
    throw new Error('UNTAGGED_COMMITS must be a JSON object mapping app ids to commit SHAs');
  }
  const missing = [];
  const include = matrix.include.map((entry) => {
    const commit = Object.hasOwn(commits, entry.app) ? commits[entry.app] : undefined;
    if (!isPinnedCommit(commit)) {
      missing.push(commit ? `${entry.app} (${commit})` : entry.app);
      return entry;
    }
    return { ...entry, commit };
  });
  if (missing.length) {
    throw new Error(
      `Refusing to release apps without a pinned version commit: ${missing.join(', ')}. `
      + 'Each app in release_apps must have a full commit SHA in UNTAGGED_COMMITS.',
    );
  }
  return { ...matrix, include };
}

function lastOutputValue(outputText, key) {
  const prefix = `${key}=`;
  let found = null;
  for (const rawLine of outputText.split(/\r?\n/)) {
    if (rawLine.startsWith(prefix)) found = rawLine.slice(prefix.length);
  }
  return found;
}

/** Read `has_release_apps` and `release_apps` from a GITHUB_OUTPUT file and attach pinned commits when releases exist. */
export function attachReleaseCommitsToOutput(outputText, commits) {
  const hasReleaseApps = lastOutputValue(outputText, 'has_release_apps');
  if (hasReleaseApps === 'false') return null;
  if (hasReleaseApps !== 'true') {
    throw new Error(`Expected has_release_apps=true or false in GITHUB_OUTPUT, got ${JSON.stringify(hasReleaseApps)}`);
  }
  const rawMatrix = lastOutputValue(outputText, 'release_apps');
  if (!rawMatrix) {
    throw new Error('Expected release_apps in GITHUB_OUTPUT when has_release_apps=true');
  }
  return attachReleaseCommits(JSON.parse(rawMatrix), commits);
}
