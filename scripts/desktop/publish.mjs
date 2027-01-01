import { resolveExistingReleaseAction } from '../lib/github-release.mjs';
import { createGitHubRestClient, publishRelease, readPublishedReleaseByTag, retryRest } from '../release-upload.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { signingEnabled, verifyWindowsArchive } from './windows-signing.mjs';
import { renderInstallationNotes } from './release-notes.mjs';
import { fileHash } from '../../packages/desktop/src/bundle.js';
import { catalogApps, loadAppsRegistry } from '../lib/apps-registry.mjs';
import { loadStandalone } from '../lib/standalone.mjs';
import { recordUrls, reusePlan } from '../lib/release-reuse.mjs';
import { suiteCatalog, suiteHasModels, suitePlatforms, suiteTag } from './suite.mjs';
import { testShards } from './ci-apps.mjs';
import { parseArgs } from 'node:util';

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: { catalog: { type: 'string' }, 'prepare-only': { type: 'boolean' }, 'keep-existing': { type: 'boolean' } } });
const directory = resolve(positionals[0] || 'release-artifacts');
const registry = await loadAppsRegistry();
const catalog = suiteCatalog(registry, options.catalog);
const { desktop } = catalog;
const apps = catalogApps(registry, catalog);
const sources = JSON.parse(await readFile('registry/offline-assets.sources.json', 'utf8'));
const hasModels = suiteHasModels(registry, catalog, sources);
const standalone = await loadStandalone(registry);
const version = JSON.parse(await readFile('packages/desktop/package.json')).version;
const tag = suiteTag(catalog, version);
const revision = process.env.GITHUB_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
// Large desktop suites (up to ~1.9 GB per file, ~8 GB total) regularly see
// transient GitHub 500s under load. Five attempts with a 370 s per-file sleep
// budget give 30 s, 45 s, 85 s and 145 s between upload attempts (at least the
// previous 30/60/90/120 s = 300 s patience) while leaving 65 s for final
// digest verification on attempt 5 and staying inside the 30-minute job limit.
const SUITE_TRANSIENT_ATTEMPTS = 5;
const SUITE_RETRY_DELAYS_MS = Object.freeze([5_000, 20_000, 60_000, 120_000, 165_000]);

function suiteRetryDelays() {
  const raw = process.env.DESKTOP_PUBLISH_RETRY_DELAYS_MS;
  if (!raw) return SUITE_RETRY_DELAYS_MS;
  const parsed = raw.split(',').map(part => Number(part.trim()));
  if (!parsed.length || parsed.some(ms => !Number.isFinite(ms) || ms < 0)) {
    throw new Error(`Invalid DESKTOP_PUBLISH_RETRY_DELAYS_MS: ${JSON.stringify(raw)}`);
  }
  return parsed;
}
const files = [];
async function visit(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await visit(child);
    else files.push(child);
  }
}
await visit(directory);
const find = name => {
  const matches = files.filter(path => basename(path) === name);
  if (matches.length !== 1) throw new Error(`Expected one ${name}, found ${matches.length}`);
  return matches[0];
};
const platforms = suitePlatforms(registry, catalog);
const container = platforms.includes('linux-x64-apptainer');
const uploads = new Set();
async function releaseRecord(platform) {
  const path = find(`${platform}.json`);
  const metadata = JSON.parse(await readFile(path));
  if (metadata.version !== version || metadata.platform !== platform) throw new Error(`Incomplete ${platform}`);
  const primary = find(basename(new URL(metadata.url).pathname));
  if (await fileHash(primary) !== metadata.sha256) throw new Error(`Corrupt ${primary}`);
  const built = [primary, path];
  const complete = createHash('sha256');
  for (const part of metadata.parts || []) {
    const partPath = find(part.filename);
    if (await fileHash(partPath) !== part.sha256) throw new Error(`Corrupt ${partPath}`);
    for await (const chunk of createReadStream(partPath)) complete.update(chunk);
    built.push(partPath);
  }
  if (metadata.parts && complete.digest('hex') !== metadata.archiveSha256) throw new Error(`Reassembled checksum differs for ${platform}`);
  if (platform === 'windows-x64' && signingEnabled()) {
    const archiveHash = metadata.archiveSha256 || metadata.sha256;
    if (metadata.windowsSigning?.verified !== true || metadata.windowsSigning.archiveSha256 !== archiveHash) throw new Error('Windows release lacks archive-bound signing verification');
    if (!metadata.parts) verifyWindowsArchive(primary, desktop.executable);
    else {
      const temporary = await mkdtemp(join(tmpdir(), 'desktop-signature-check-'));
      try {
        const archive = join(temporary, metadata.archiveFilename);
        async function* chunks() {
          for (const part of metadata.parts) yield* createReadStream(find(part.filename));
        }
        await pipeline(chunks(), createWriteStream(archive));
        verifyWindowsArchive(archive, desktop.executable);
      } finally { await rm(temporary, { recursive: true, force: true }); }
    }
  }
  return { metadata, built };
}
const available = async urls => {
  for (const url of urls) {
    const response = await fetch(url, { method: 'HEAD' }).catch(() => null);
    if (!response?.ok) return false;
  }
  return true;
};
const entries = [];
for (const platform of platforms) entries.push(await releaseRecord(platform));
if (hasModels) {
  entries.push(await releaseRecord('any'));
  if (entries.at(-1).metadata.kind !== 'models') throw new Error('The platform-independent model pack is missing');
}
const published = [];
for (const [index, { record, candidate }] of reusePlan(standalone.suites?.[catalog.id], entries.map(entry => entry.metadata)).entries()) {
  if (candidate && await available(recordUrls(candidate))) {
    console.log(`Reusing the published ${record.platform} ${record.kind} from ${candidate.version}`);
    published.push(candidate);
    continue;
  }
  if (candidate) console.log(`The published ${record.platform} ${record.kind} is unavailable, so its bytes are uploaded again`);
  for (const path of entries[index].built) uploads.add(path);
  published.push(record);
}
const downloads = published.slice(0, platforms.length);
const models = hasModels ? published.at(-1) : undefined;
async function checkReport(artifact, report, expected) {
  // A reports-only upload drops its outer directory. An upload that also
  // contains packages keeps it. In either case require exactly one match.
  const matching = files.filter(path => path.startsWith(join(directory, artifact) + sep)
    && path.endsWith(sep + join(report, 'startup.json')));
  if (matching.length !== 1) throw new Error(`Missing or duplicate ${report} from ${artifact}`);
  const results = JSON.parse(await readFile(matching[0]));
  if (results.some(result => result.passed !== true)) throw new Error(`Failed ${report} in ${artifact}`);
  if (JSON.stringify(results.map(result => result.app).sort()) !== JSON.stringify([...expected].sort())) {
    throw new Error(`Incomplete ${report} in ${artifact}`);
  }
  return results;
}

async function checkShards(platform, modelSources) {
  for (const { suffix, startup, workflows } of testShards(registry, catalog, modelSources)) {
    const artifact = `desktop-${catalog.id}-${platform}${suffix}`;
    if (startup.length) await checkReport(artifact, 'desktop-reports', startup);
    if (!workflows.length) continue;
    const results = await checkReport(artifact, 'desktop-workflow-reports', workflows);
    if (results.some(result => !result.workflow)) throw new Error(`Missing workflow result in ${artifact}`);
    if (modelSources && results.some(result => result.downloaded !== 0)) {
      throw new Error(`Downloaded a model instead of reading the pack in ${artifact}`);
    }
  }
}

for (const os of ['ubuntu-22.04', 'macos-15', 'windows-latest']) {
  await checkShards(os);
  await checkReport(`desktop-${catalog.id}-${os}`, 'packaged-desktop-reports', apps.map(app => app.id));
}
if (container && !files.some(path => path.includes(`desktop-${catalog.id}-ubuntu-22.04/`) && path.endsWith('/container-reports/batch.json'))) throw new Error('Missing HPC batch tests');
if (hasModels) await checkShards('models-offline', sources);
const suiteApps = await Promise.all(apps.map(async app => ({ id: app.id, version: JSON.parse(await readFile(`apps/${app.id}/package.json`)).version })));
standalone.suites = { ...standalone.suites, [catalog.id]: { version, revision, apps: suiteApps, downloads, ...(models ? { models } : {}) } };
const metadataPath = join(directory, 'standalone-catalog.json');
await writeFile(metadataPath, `${JSON.stringify(standalone, null, 2)}\n`);
uploads.add(metadataPath);
const notesPath = join(directory, 'release-notes.md');
const apptainer = container ? ' The Apptainer SIF supports HPC GUI sessions and JSON batch jobs.' : '';
const batch = container ? ', and a Docker batch job with networking disabled' : '';
const modelIntro = hasModels
  ? ' It downloads and caches a model the first time that model is needed. The separate model pack holds every model of these applications for every platform. Install the pack when the machine has no internet access, or share one extracted copy across an HPC cluster.'
  : ' Every bundled example and offline asset ships inside the archive, so no separate model pack is needed.';
const offlineProof = hasModels
  ? `CI also tested offline computations and exports against an extracted model pack with networking denied${batch}. Model accuracy and hardware-specific GPU coverage are documented in the repository test reports.`
  : `CI also tested offline computations and exports with networking denied${batch}.`;
await writeFile(notesPath, `# ${desktop.product_name} ${version}\n\nAll ${apps.length} applications of ${catalog.title} (${catalog.host}) ship in one archive per platform.${modelIntro}\n\nDownload every archive part for your platform and its installation instructions. macOS targets Apple silicon; Linux and Windows target x86-64.${apptainer} WebGPU methods require compatible GPU hardware.\n\nEvery installed application was launched with a fresh profile on macOS, Linux and Windows. ${offlineProof}\n\nSource: ${revision}\n\n${renderInstallationNotes(downloads, models, desktop)}`);
if (options['prepare-only']) {
  console.log(metadataPath);
} else {
  const repo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps';
  const client = createGitHubRestClient();
  const retryDelays = suiteRetryDelays();
  const readRetry = { attempts: SUITE_TRANSIENT_ATTEMPTS, retryDelays };
  const publishedRelease = await readPublishedReleaseByTag(client, repo, tag, readRetry);
  const existing = publishedRelease
    ? {
      isDraft: Boolean(publishedRelease.draft),
      targetCommitish: publishedRelease.target_commitish,
      assets: (publishedRelease.assets ?? []).map(asset => ({
        ...asset,
        url: asset.url || (asset.id != null
          ? `${client.apiBase}/repos/${repo}/releases/assets/${encodeURIComponent(String(asset.id))}`
          : asset.browser_download_url),
      })),
    }
    : null;
  const fetchJson = async (url) => {
    const asset = existing?.assets.find(item => item.url === url);
    const apiAssetUrl = asset?.id != null
      ? `${client.apiBase}/repos/${repo}/releases/assets/${encodeURIComponent(String(asset.id))}`
      : null;
    if (apiAssetUrl && url === apiAssetUrl) {
      return JSON.parse(await retryRest(
        () => client.downloadAssetText(repo, asset),
        { ...readRetry, label: `GET asset ${asset.name} (#${asset.id})` },
      ));
    }
    return retryRest(async () => {
      const headers = { accept: 'application/octet-stream' };
      const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await fetch(url, { headers });
      if (!response.ok) {
        const error = new Error(`${url}: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return response.json();
    }, { ...readRetry, label: `GET ${url}` });
  };
  const decision = await resolveExistingReleaseAction(existing, {
    catalogId: catalog.id,
    version,
    revision,
    keepExisting: Boolean(options['keep-existing']),
    fetchJson,
  });
  if (decision.action === 'keep') {
    if (decision.reason === 'same-revision') {
      console.log(`Already published ${tag} at ${revision}; keeping existing release`);
    } else {
      console.log(`Already published ${tag} at ${decision.publishedRevision}; keeping existing same-day release instead of replacing with ${revision}`);
    }
    process.exit(0);
  }
  if (decision.action === 'reject') {
    const detail = decision.publishedRevision
      ? ` (${tag} was published at ${decision.publishedRevision}; current revision is ${revision})`
      : '';
    throw new Error(`Refusing to replace an already published release${detail}`);
  }
  const uploadFiles = [...uploads].filter(path => path !== metadataPath);
  uploadFiles.push(metadataPath);
  await publishRelease({
    tag,
    targetSha: revision,
    title: `${desktop.product_name} ${version}`,
    notesFile: notesPath,
    latest: false,
    noCompletePublished: true,
    files: uploadFiles,
    repo,
    client,
    retryDelays,
    transientAttempts: SUITE_TRANSIENT_ATTEMPTS,
  });
  console.log(`Published ${tag}`);
}
