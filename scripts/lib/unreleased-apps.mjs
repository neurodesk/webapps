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
 * Index published (non-draft, non-prerelease) GitHub releases by tag name.
 */
function publishedReleasesByTag(releases) {
  const publishedByTag = new Map();
  for (const release of releases) {
    if (!release || release.draft || release.prerelease) continue;
    publishedByTag.set(release.tag_name, release);
  }
  return publishedByTag;
}

/**
 * Compare current app versions against published GitHub releases.
 * - `untagged`: app's package.json version has no published `<id>-v<version>` release.
 * - `unbuilt`: `<id>-v<version>` exists and is published, but lacks one or more
 *   expected native CLI archives (or receipts).
 */
export function planUnreleasedApps({ apps, releases, natives = new Map() }) {
  const publishedByTag = publishedReleasesByTag(releases);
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
 * current branch history, so every release pins the version bump itself rather than
 * shipping later unreleased commits under an older version.
 * A commit where the manifest did not exist yet is not an error; any git read or
 * JSON parse failure throws instead of returning a later commit.
 */
export function versionCommit(appId, version, { cwd, git = defaultGit } = {}) {
  const manifestPath = `apps/${appId}/package.json`;
  const commits = git(['log', '--first-parent', '--format=%H', '--', manifestPath], { cwd })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let introduced = null;
  for (const sha of commits) {
    const treeEntry = git(['ls-tree', sha, '--', manifestPath], { cwd });
    if (!treeEntry) break;
    const raw = git(['show', `${sha}:${manifestPath}`], { cwd });
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Cannot parse ${sha}:${manifestPath}: ${error.message}`);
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
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
    throw new Error('commits must be a JSON object mapping app ids to commit SHAs');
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
      + 'Each app in release_apps must have a full commit SHA from its version-introducing commit.',
    );
  }
  return { ...matrix, include };
}

/**
 * Build the final release plan across all three modes (`unreleased`, `affected`,
 * or an explicit comma-separated list). Every mode resolves each released app's
 * pinned version commit with `resolveCommit` and refuses when unknown.
 */
export function buildReleasePlan({
  appsInput,
  base = 'HEAD~1',
  apps,
  releases,
  natives = new Map(),
  runAppPlan,
  resolveCommit,
  notice = () => {},
}) {
  const trimmedInput = String(appsInput ?? '').trim();
  if (!trimmedInput) {
    throw new Error('apps input must be "affected", "unreleased", or a comma-separated list of app ids');
  }
  const versionById = new Map(apps.map(({ id, version }) => [id, version]));
  const publishedByTag = publishedReleasesByTag(releases);

  let unbuilt = [];
  let candidateRows = [];
  const skippedPublished = [];

  if (trimmedInput === 'unreleased') {
    const plan = planUnreleasedApps({ apps, releases, natives });
    unbuilt = plan.unbuilt;
    if (plan.untagged.length) {
      const appPlan = runAppPlan(['--only', plan.untagged.map((entry) => entry.id).join(',')]);
      if (appPlan.has_release_apps === 'true') {
        candidateRows = JSON.parse(appPlan.release_apps).include;
      }
    }
  } else if (trimmedInput === 'affected') {
    const appPlan = runAppPlan(['--release', '--base', base || 'HEAD~1', '--head', 'HEAD']);
    const rawRows = appPlan.has_release_apps === 'true' ? JSON.parse(appPlan.release_apps).include : [];
    for (const row of rawRows) {
      const version = versionById.get(row.app);
      const tag = `${row.app}-v${version}`;
      if (publishedByTag.has(tag)) {
        skippedPublished.push({ id: row.app, version, tag });
      } else {
        candidateRows.push(row);
      }
    }
    if (skippedPublished.length) {
      const list = skippedPublished.map(({ id, version, tag }) => `${id}@${version} (${tag})`).join(', ');
      notice(`Skipping already published app release(s): ${list}`);
    }
  } else {
    const requestedIds = [...new Set(trimmedInput.split(',').map((id) => id.trim()).filter(Boolean))];
    if (!requestedIds.length) {
      throw new Error('apps input must contain at least one app id');
    }
    const alreadyPublished = requestedIds
      .map((id) => ({ id, version: versionById.get(id), tag: `${id}-v${versionById.get(id)}` }))
      .filter(({ version, tag }) => version && publishedByTag.has(tag));
    if (alreadyPublished.length) {
      const list = alreadyPublished.map(({ id, version, tag }) => `${id}@${version} (${tag})`).join(', ');
      throw new Error(
        `Refusing to release already published version(s): ${list}. `
        + 'Published releases are immutable; bump the app version to publish a fix.',
      );
    }
    const appPlan = runAppPlan(['--only', trimmedInput]);
    if (appPlan.has_release_apps === 'true') {
      candidateRows = JSON.parse(appPlan.release_apps).include;
    }
  }

  const commits = Object.fromEntries(candidateRows.map((row) => [
    row.app,
    resolveCommit(row.app, versionById.get(row.app)),
  ]));
  const releaseApps = candidateRows.length
    ? attachReleaseCommits({ include: candidateRows }, commits)
    : { include: [] };
  const unbuiltReleases = { include: unbuilt };

  return {
    releaseApps,
    hasReleaseApps: releaseApps.include.length > 0,
    unbuiltReleases,
    hasUnbuiltReleases: unbuilt.length > 0,
    skippedPublished,
  };
}
