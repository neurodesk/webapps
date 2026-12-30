// Turn a released GitHub release into the Standalone catalog's command-line downloads, or into a desktop suite entry.
// Never guess URLs: every entry comes from an uploaded asset, GitHub's own digest and a validation receipt.
// An app can have several release sources (scripts/lib/native-releases.mjs). Each owns its platforms and
// can version independently, so an update replaces and version-checks only the platforms of the source it
// came from.
import { portableCommand, releasePlatform } from './portable-command.mjs';
import {
  SCANNER_REPOSITORIES,
  applyScannerReleases,
  assertNoScannerCoverageRegression,
  compareSemverTags,
  importScannerRelease,
  latestNewerScannerRelease,
  parseSemverTag,
  validDownloadScanner,
} from './scanner-releases.mjs';

export const RELEASE_ARGUMENT = /^([a-z0-9][a-z0-9-]*)@(\d+\.\d+\.\d{8})$/;
export const SCANNER_RELEASE_ARGUMENT = /^(pride|signaworks)@(v\d+\.\d+\.\d+)$/;
const RELEASE_TAG = /^([a-z0-9][a-z0-9-]*)-v(\d+\.\d+\.\d{8})$/;
const SAFE_UNALIASED_LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/;
export const COMPUTE_SERVER_ID = 'neurodesk-compute';
export const computeServerArchiveName = (version) => `${COMPUTE_SERVER_ID}-${version}-linux-x64.tar.gz`;
export const computeServerMetadataName = (version) => `${COMPUTE_SERVER_ID}-${version}-linux-x64.json`;

function managedComputeServerTargets(catalog) {
  const targets = [];
  for (const [id, app] of Object.entries(catalog.apps)) {
    for (const key of ['computeServer', 'pacsGateway']) {
      const entry = app[key];
      if (entry?.name === COMPUTE_SERVER_ID && entry.download?.preview !== true) {
        targets.push({ id, key, entry });
      }
    }
  }
  return targets;
}
// Each catalogue's nightly desktop suite releases as <release>-vVERSION (`desktop.release` in registry/apps.yml)
// with its own catalog, standalone-catalog.json, which scripts/desktop/publish.mjs writes after checking every
// archive. `suiteReleases` maps each suite's release id to its catalogue.
export function suiteReleases(registry) {
  return new Map(registry.site.catalogs.map((catalog) => [catalog.desktop.release, catalog.id]));
}

export function parseReleases(values) {
  return values.map((value) => {
    const trimmed = value.trim();
    const match = RELEASE_ARGUMENT.exec(trimmed);
    if (!match) throw new Error(`Expected app@MAJOR.MINOR.YYYYMMDD, got ${value}`);
    return { id: match[1], version: match[2] };
  });
}

export function parseCatalogReleaseArguments(values) {
  return values.map((value) => {
    const trimmed = value.trim();
    const scannerMatch = SCANNER_RELEASE_ARGUMENT.exec(trimmed);
    if (scannerMatch) {
      return { id: scannerMatch[1], version: scannerMatch[2], scannerPlatform: true };
    }
    const match = RELEASE_ARGUMENT.exec(trimmed);
    if (!match) throw new Error(`Expected app@MAJOR.MINOR.YYYYMMDD or (pride|signaworks)@vX.Y.Z, got ${value}`);
    return { id: match[1], version: match[2] };
  });
}

export function releaseFromTag(tag) {
  const match = RELEASE_TAG.exec(tag);
  return match ? { id: match[1], version: match[2] } : null;
}

// The one version the catalog lists for these platforms' command lines, or null when it lists none.
function listedVersion(id, platforms, downloads) {
  const owned = downloads.filter((download) => download.kind === 'cli' && platforms.includes(download.platform));
  const versions = [...new Set(owned.map((download) => download.version))];
  if (versions.length > 1) throw new Error(`${id}: command-line downloads for ${platforms.join(', ')} mix versions ${versions.join(', ')}`);
  return versions[0] ?? null;
}

// The release each source's catalog entries currently point at, so a refresh needs no hard-coded versions.
export function catalogReleases(catalog, natives) {
  return Object.entries(catalog.apps).flatMap(([id, app]) => {
    const sources = natives.get(id) ?? [];
    const unowned = app.downloads.filter((download) => download.kind === 'cli' && !sources.some((source) => source.targets.includes(download.platform)));
    if (unowned.length) throw new Error(`${id}: no release source builds ${unowned.map((download) => download.platform).join(', ')}`);
    // External releases are pinned in release.json, not imported from a webapps release.
    return sources.filter((source) => !source.external).flatMap((source) => {
      const version = listedVersion(id, source.targets, app.downloads);
      return version ? [{ id, version }] : [];
    });
  });
}

// The newest published release of each app (and desktop suite when `suites` is
// given) that carries archives the catalog does not link yet. A catalog run lost
// to an outage or a cancelled dispatch leaves its release unlisted; the scheduled
// run catches it up. Older releases need nothing: the catalog only ever moves to
// the newest.
export function unlistedReleases(catalog, releases, natives, suites = new Map()) {
  const linked = new Set(Object.values(catalog.apps).flatMap((app) => (app.downloads ?? []).map((download) => download.url)));
  const computeTargets = managedComputeServerTargets(catalog);
  const newest = new Map();
  const newestSuites = new Map();
  let newestCompute = null;
  for (const release of releases) {
    const parsed = releaseFromTag(release.tag_name);
    if (!parsed || release.draft || release.prerelease) continue;
    if (parsed.id === COMPUTE_SERVER_ID) {
      if (!computeTargets.length) continue;
      const archive = computeServerArchiveName(parsed.version);
      const hasAll = [archive, `${archive}.sha256`, computeServerMetadataName(parsed.version)]
        .every((name) => release.assets.some((asset) => asset.name === name));
      if (!hasAll) continue;
      if (!newestCompute || compareVersions(parsed.version, newestCompute.release.version) > 0) {
        newestCompute = {
          release: parsed,
          archiveUrl: release.assets.find((asset) => asset.name === archive).browser_download_url,
        };
      }
      continue;
    }
    if (suites.has(parsed.id)) {
      if (!release.assets.some((asset) => asset.name === 'standalone-catalog.json')) continue;
      const seen = newestSuites.get(parsed.id);
      if (!seen || compareVersions(parsed.version, seen.version) > 0) newestSuites.set(parsed.id, parsed);
      continue;
    }
    if (!catalog.apps[parsed.id]) continue;
    if (!releaseSources(natives.get(parsed.id) ?? [], release).length) continue;
    const seen = newest.get(parsed.id);
    if (!seen || compareVersions(parsed.version, seen.release.version) > 0) newest.set(parsed.id, { release: parsed, assets: release.assets });
  }
  const unlistedApps = [...newest.values()]
    .filter(({ release, assets }) => {
      const sources = releaseSources(natives.get(release.id) ?? [], { assets });
      return sources.some((source) =>
        assets.some((asset) => source.targets.includes(releasePlatform(source.spec, asset.name)) && !linked.has(asset.browser_download_url)),
      );
    })
    .map(({ release }) => release);
  const unlistedSuites = [...newestSuites.values()]
    .filter((release) => {
      const current = catalog.suites?.[suites.get(release.id)]?.version;
      return !current || compareVersions(release.version, current) > 0;
    });
  const unlistedCompute = newestCompute && computeTargets.some(({ entry }) => {
    const current = entry.download;
    if (!current?.version) return true;
    const order = compareVersions(newestCompute.release.version, current.version);
    return order > 0 || (order === 0 && current.url !== newestCompute.archiveUrl);
  }) ? [newestCompute.release] : [];
  return [...unlistedApps, ...unlistedSuites, ...unlistedCompute];
}

// The sources whose archives a release carries. Sources can attach to one shared tag or to their own.
export function releaseSources(sources, release) {
  return sources.filter((source) => !source.external && release.assets.some((asset) => source.targets.includes(releasePlatform(source.spec, asset.name))));
}

// The archive digests a receipt records: "archive_sha256=DIGEST" (exes/node-cli), "sha256: DIGEST"
// (SynthSR), and "sha256: DIGEST  FILE" or a shasum line "DIGEST  FILE" (Greedy, SynthSEG). A line that names
// a file counts only when the file is this archive, so a receipt renamed from another archive records nothing.
function recordedDigests(text, name) {
  const digests = [];
  for (const line of text.split('\n')) {
    const match = /^(?:archive_sha256=|sha256:\s*)?([a-f0-9]{64})(?:\s+[ *]?(\S+))?\s*$/.exec(line.trim());
    if (!match) continue;
    const [, digest, file] = match;
    const labelled = /^(?:archive_sha256=|sha256:)/.test(line.trim());
    if (file ? file.split('/').at(-1) === name : labelled) digests.push(digest);
  }
  return digests;
}

// A receipt must vouch for these exact bytes: it records this archive's digest, and no other digest for it.
// exes/node-cli receipts also open with "PASS <target>". The Rust tools' receipts otherwise vary (SynthSR's
// lists an expected "webgpu: FAILED" on GPU-less runners).
export function checkReceipt({ name, digest, platform, native, text: raw }) {
  const text = raw.replace(/\r\n/g, '\n');
  const recorded = recordedDigests(text, name);
  if (recorded.some((value) => value !== digest)) throw new Error(`${name}: its receipt validated different bytes`);
  if (!recorded.length) throw new Error(`${name}: its receipt records no SHA-256 of the archive`);
  if (native.portable && !text.startsWith(`PASS ${platform}\n`)) throw new Error(`${name}: its receipt does not pass these exact bytes`);
}

// The file-name stem of a source's archives: the portable executable's name (FLAMeS ships as flames-...),
// otherwise the app id.
function archiveStem(id, spec, platform) {
  return spec ? (spec.archiveStem ?? spec.targets[platform].executable.replace(/\.exe$/, '')) : id;
}

// Historical release tags predate `usesModels`; inherit a model-free classification from HEAD
// when the tagged spec has `bundleModels: false` and omits `usesModels`.
export function inheritHistoricalModelMetadata(taggedSpecs, currentSpecs) {
  const merged = new Map();
  for (const [app, entry] of taggedSpecs) {
    if (entry.spec.usesModels === undefined && entry.spec.bundleModels === false && currentSpecs.get(app)?.spec.usesModels === false) {
      merged.set(app, { ...entry, spec: { ...entry.spec, usesModels: false } });
    } else {
      merged.set(app, entry);
    }
  }
  return merged;
}

// Only a released (not draft, not prerelease) GitHub release with every target of its source verified is
// published, one archive per platform, each named for the release's own version.
export async function releaseDownloads({ id, version, release, native, previous = [], fetchText, resolveScannerMarker }) {
  if (release.draft || release.prerelease) throw new Error(`${id}: release ${release.tag_name} is not released yet`);
  const spec = native.spec;
  if (spec && spec.usesModels !== undefined && typeof spec.usesModels !== 'boolean') {
    throw new Error(`${id}: release.json usesModels must be boolean when present`);
  }
  if (spec && spec.usesModels === false && spec.bundleModels !== false) {
    throw new Error(`${id}: release.json cannot set usesModels: false without bundleModels: false`);
  }
  const previousOwned = previous.filter((download) => download.kind === 'cli' && native.targets.includes(download.platform));
  const embeddedModels = previousOwned.some((download) => download.modelsIncluded);
  // Historical release tags predating `usesModels` omitted the field on model-free CLIs
  // (`bundleModels: false`). Preserve an existing model-free catalog classification unless
  // the release's own spec explicitly sets `usesModels` (true or false).
  const modelFree = Boolean(
    spec && (
      spec.usesModels === false
      || (spec.usesModels === undefined && spec.bundleModels === false && previousOwned.length > 0 && previousOwned.every((download) => download.modelsIncluded === undefined))
    ),
  );
  const archiveLayout = native.archiveLayout ?? (native.portable === false ? 'flat' : 'single-top-dir');
  const downloads = [];
  for (const asset of release.assets) {
    const platform = releasePlatform(spec, asset.name);
    if (!native.targets.includes(platform)) continue;
    const expected = `${archiveStem(id, spec, platform)}-${version}-${platform}.`;
    if (!asset.name.startsWith(expected)) throw new Error(`${asset.name}: release ${release.tag_name} expects ${expected}* for ${platform}`);
    if (downloads.some((download) => download.platform === platform)) throw new Error(`${id}: release ${release.tag_name} has two ${platform} archives`);
    if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest || '')) throw new Error(`${asset.name}: GitHub has no asset digest`);
    const receipt = release.assets.find((item) => item.name === `${asset.name}.validation.txt`);
    if (!receipt) throw new Error(`${asset.name}: no validation receipt, so the archive was never verified`);
    const sha256 = asset.digest.slice(7);
    checkReceipt({ name: asset.name, digest: sha256, platform, native, text: await fetchText(receipt.browser_download_url) });
    let scanner = null;
    if (resolveScannerMarker && (platform === 'linux-x64' || platform === 'windows-x64')) {
      scanner = await resolveScannerMarker({
        id,
        version,
        platform,
        url: asset.browser_download_url,
        sha256,
        bytes: asset.size,
        archiveLayout,
      });
    }
    downloads.push({
      kind: 'cli',
      platform,
      version,
      url: asset.browser_download_url,
      sha256,
      bytes: asset.size,
      validationUrl: receipt.browser_download_url,
      ...(spec
        ? {
            ...(modelFree ? {} : { modelsIncluded: spec.bundleModels !== false }),
            command: portableCommand(spec, platform, asset.name),
          }
        : {}),
      ...(!spec && embeddedModels ? { modelsIncluded: true } : {}),
      ...(validDownloadScanner(scanner) ? { scanner: { displayName: scanner.displayName, descriptorSha256: scanner.descriptorSha256 } } : {}),
    });
  }
  const missing = native.targets.filter((platform) => !downloads.some((download) => download.platform === platform));
  if (missing.length) throw new Error(`${id}: release ${release.tag_name} lacks ${missing.join(', ')}`);
  return downloads;
}

export async function computeServerUpdate({ version }, { fetchRelease, fetchText }) {
  const tag = `${COMPUTE_SERVER_ID}-v${version}`;
  const release = await fetchRelease(tag);
  if (release.draft || release.prerelease) throw new Error(`${COMPUTE_SERVER_ID}: release ${tag} is not released yet`);
  const archiveName = computeServerArchiveName(version);
  const checksumName = `${archiveName}.sha256`;
  const metadataName = computeServerMetadataName(version);
  const archive = release.assets.find((item) => item.name === archiveName);
  if (!archive) throw new Error(`${COMPUTE_SERVER_ID}: release ${tag} lacks ${archiveName}`);
  if (!/^sha256:[a-f0-9]{64}$/.test(archive.digest || '')) throw new Error(`${archiveName}: GitHub has no asset digest`);
  if (!Number.isSafeInteger(archive.size) || archive.size <= 0) throw new Error(`${archiveName}: invalid asset size`);
  const checksum = release.assets.find((item) => item.name === checksumName);
  if (!checksum) throw new Error(`${COMPUTE_SERVER_ID}: release ${tag} lacks ${checksumName}`);
  const metadata = release.assets.find((item) => item.name === metadataName);
  if (!metadata) throw new Error(`${COMPUTE_SERVER_ID}: release ${tag} lacks ${metadataName}`);
  const digest = archive.digest.slice(7);
  const checksumText = (await fetchText(checksum.browser_download_url)).replace(/\r\n/g, '\n');
  const recorded = recordedDigests(checksumText, archiveName);
  if (!recorded.length || recorded.some((value) => value !== digest)) {
    throw new Error(`${archiveName}: ${checksumName} does not match GitHub's archive digest`);
  }
  const meta = JSON.parse(await fetchText(metadata.browser_download_url));
  if (
    meta?.version !== version
    || meta?.platform !== 'linux-x64'
    || meta?.archive !== archiveName
    || meta?.sha256 !== digest
    || meta?.bytes !== archive.size
  ) {
    throw new Error(`${archiveName}: ${metadataName} does not match the released archive`);
  }
  return {
    id: COMPUTE_SERVER_ID,
    version,
    computeServer: {
      filename: archiveName,
      version,
      url: archive.browser_download_url,
      checksumUrl: checksum.browser_download_url,
      bytes: archive.size,
      sha256: digest,
    },
  };
}

// Compute an update entry for an upstream MRI scanner platform (Philips PRIDE or GE SIGNAWorks).
export async function scannerPlatformUpdate(
  { platformId, tag },
  { pins, catalog, appTitles = {}, fetchExternalRelease, allowCoverageDrop = false },
) {
  const repository = SCANNER_REPOSITORIES[platformId];
  const platform = pins?.platforms?.[platformId];
  if (!repository || !platform) throw new Error(`${platformId}: unsupported scanner platform`);
  if (!parseSemverTag(tag)) throw new Error(`${platformId}: invalid semver release tag ${tag}`);
  if (platform.tag && compareSemverTags(tag, platform.tag) < 0) {
    throw new Error(`${platformId}: refusing downgrade from ${platform.tag} to ${tag}`);
  }
  const release = await fetchExternalRelease(repository, tag);
  const { adapter, packages } = importScannerRelease({
    platformId,
    repository,
    tag,
    release,
    appIds: Object.keys(catalog.apps),
    appTitles,
    aliases: platform.aliases,
    skip: platform.skip,
  });
  if (platform.tag === tag) {
    const sameAdapter = JSON.stringify(platform.adapter ?? null) === JSON.stringify(adapter ?? null);
    const samePackages = JSON.stringify(platform.packages ?? {}) === JSON.stringify(packages);
    if (!sameAdapter || !samePackages) {
      throw new Error(`${platformId}: tag ${tag} assets differ from pinned bytes; refusing silent same-tag mutation`);
    }
  }
  if (!allowCoverageDrop) {
    assertNoScannerCoverageRegression({
      platformId,
      tag,
      currentPins: pins,
      catalog,
      nextAdapter: adapter,
      nextPackages: packages,
    });
  }
  return {
    id: platformId,
    version: tag,
    scannerPlatform: {
      platformId,
      tag,
      adapter,
      packages,
    },
  };
}

// Compute unlisted scanner platform updates from upstream GitHub release lists.
export function unlistedScannerPlatforms(pins, releasesByPlatform) {
  const updates = [];
  for (const platformId of Object.keys(SCANNER_REPOSITORIES)) {
    const platform = pins?.platforms?.[platformId];
    if (!platform) continue;
    const newest = latestNewerScannerRelease(releasesByPlatform?.[platformId], platform.tag);
    if (newest) {
      updates.push({ id: platformId, version: newest.tag_name, scannerPlatform: true });
    }
  }
  return updates;
}

// Reconcile verified signed scanner-catalog markers onto existing CLI downloads in `catalog`.
// Emits entries only where a download lacks the verified marker or its marker differs.
export function scannerMarkerReconciliationUpdates(catalog, signedCatalogIndex) {
  const updates = [];
  for (const [appId, app] of Object.entries(catalog.apps ?? {})) {
    const markers = [];
    for (const download of app.downloads ?? []) {
      if (download.kind !== 'cli') continue;
      if (download.platform !== 'linux-x64' && download.platform !== 'windows-x64') continue;
      const hit = signedCatalogIndex.get(`${appId}\0${download.platform}\0${download.version}`);
      if (!hit) continue;
      if (hit.url !== download.url || hit.sha256 !== download.sha256 || hit.bytes !== download.bytes) continue;
      const current = download.scanner;
      if (
        current
        && current.displayName === hit.scanner.displayName
        && current.descriptorSha256 === hit.scanner.descriptorSha256
      ) {
        continue;
      }
      markers.push({
        platform: download.platform,
        version: download.version,
        url: download.url,
        sha256: download.sha256,
        bytes: download.bytes,
        scanner: { ...hit.scanner },
      });
    }
    if (markers.length) {
      const version = markers[0].version;
      updates.push({ id: appId, version, scannerMarkers: markers });
    }
  }
  return updates;
}

// The catalog changes for a set of releases, as [{ id, version, downloads }], one entry per source whose
// archives a release carries; each such source must have every one of its targets verified. A one-source
// app is held to its targets even before any archive is attached. Nothing is written here.
export async function catalogUpdate(
  catalog,
  releases,
  {
    fetchRelease,
    fetchText,
    nativeAt,
    suites = new Map(),
    pins = null,
    appTitles = {},
    fetchExternalRelease = null,
    resolveScannerMarker = null,
  },
) {
  const update = [];
  for (const releaseSpec of releases) {
    const { id, version } = releaseSpec;
    if (releaseSpec.scannerPlatform || Object.hasOwn(SCANNER_REPOSITORIES, id)) {
      if (!pins || !fetchExternalRelease) {
        throw new Error(`${id}: scanner platform updates require pins and fetchExternalRelease`);
      }
      update.push(await scannerPlatformUpdate(
        { platformId: id, tag: version },
        { pins, catalog, appTitles, fetchExternalRelease },
      ));
      continue;
    }
    if (id === COMPUTE_SERVER_ID) {
      if (!managedComputeServerTargets(catalog).length) throw new Error(`${COMPUTE_SERVER_ID}: no app in the Standalone catalog uses ${COMPUTE_SERVER_ID}`);
      update.push(await computeServerUpdate({ version }, { fetchRelease, fetchText }));
      continue;
    }
    if (suites.has(id)) {
      update.push(await suiteUpdate({ release: id, catalog: suites.get(id), version }, { fetchRelease, fetchText }));
      continue;
    }
    if (!catalog.apps[id]) throw new Error(`${id}: not in the Standalone catalog`);
    const tag = `${id}-v${version}`;
    const sources = (nativeAt(tag).get(id) ?? []).filter((source) => !source.external);
    if (!sources.length) throw new Error(`${id}: ${tag} ships no native command line built here`);
    const release = await fetchRelease(tag);
    const built = sources.length === 1 ? sources : releaseSources(sources, release);
    if (!built.length) throw new Error(`${id}: release ${tag} has no command-line archives`);
    for (const native of built) {
      const downloads = await releaseDownloads({
        id,
        version,
        release,
        native,
        previous: catalog.apps[id].downloads,
        fetchText,
        resolveScannerMarker,
      });
      update.push({ id, version, downloads });
    }
  }
  return update;
}

// Every file a suite entry lists, archive parts included. The publisher reuses unchanged archives from an
// earlier suite release, so a file can live under another tag.
function suiteFiles(suite) {
  return [...suite.downloads, suite.models].filter(Boolean).flatMap((record) => [record, ...(record.parts || [])]);
}

async function checkSuiteFiles(suite, fetchRelease) {
  const releases = new Map();
  for (const file of suiteFiles(suite)) {
    const [tag, name] = new URL(file.url).pathname.split('/').slice(-2).map(decodeURIComponent);
    if (!releases.has(tag)) releases.set(tag, await fetchRelease(tag));
    const release = releases.get(tag);
    if (release.draft || release.prerelease) throw new Error(`${name}: release ${tag} is not released yet`);
    const asset = release.assets.find((item) => item.name === name);
    if (!asset || asset.browser_download_url !== file.url || asset.digest !== `sha256:${file.sha256}`) {
      throw new Error(`${name}: release ${tag} does not serve the bytes the suite catalog records`);
    }
  }
}

// A catalogue's suite entry, taken from its release and held to GitHub's digests of every listed file.
export async function suiteUpdate({ release: id, catalog, version }, { fetchRelease, fetchText }) {
  const tag = `${id}-v${version}`;
  const release = await fetchRelease(tag);
  if (release.draft || release.prerelease) throw new Error(`${id}: release ${tag} is not released yet`);
  const asset = release.assets.find((item) => item.name === 'standalone-catalog.json');
  if (!asset) throw new Error(`${id}: release ${tag} has no standalone-catalog.json`);
  const suite = JSON.parse(await fetchText(asset.browser_download_url)).suites?.[catalog];
  if (suite?.version !== version) throw new Error(`${id}: release ${tag} describes ${catalog} suite ${suite?.version}`);
  await checkSuiteFiles(suite, fetchRelease);
  return { id, version, catalog, suite };
}

function assertScannerPlatformMatchesReDerived(entry, reDerived, aliases = {}) {
  if (JSON.stringify(entry.adapter ?? null) !== JSON.stringify(reDerived.adapter ?? null)) {
    throw new Error(`${entry.platformId}@${entry.tag}: adapter metadata does not match re-derived GitHub release`);
  }
  const entryKeys = Object.keys(entry.packages ?? {}).sort();
  const derivedKeys = Object.keys(reDerived.packages ?? {}).sort();
  if (JSON.stringify(entryKeys) !== JSON.stringify(derivedKeys)) {
    throw new Error(`${entry.platformId}@${entry.tag}: package set does not match re-derived GitHub release`);
  }
  for (const key of derivedKeys) {
    const actual = entry.packages[key];
    const expected = reDerived.packages[key];
    for (const field of ['app', 'relationship', 'distribution', 'platform', 'asset', 'sha256', 'bytes', 'command']) {
      if (actual?.[field] !== expected[field]) {
        throw new Error(`${entry.platformId}@${entry.tag}: package ${key}.${field} does not match re-derived GitHub release`);
      }
    }
    const alias = aliases?.[key];
    if (alias?.label) {
      if (actual.label !== alias.label) {
        throw new Error(`${entry.platformId}@${entry.tag}: package ${key}.label does not match alias`);
      }
    } else if (typeof actual.label !== 'string' || !SAFE_UNALIASED_LABEL.test(actual.label)) {
      throw new Error(`${entry.platformId}@${entry.tag}: package ${key}.label is invalid`);
    }
  }
}

// Publishers re-upload with --clobber, so an update computed before a re-upload names bytes the release no
// longer serves. The publish job calls this just before each commit; a changed asset stops the commit, and
// the run that re-uploaded it publishes its own update.
export async function checkUpdateAssets(
  update,
  fetchRelease,
  {
    pins = null,
    catalog = null,
    fetchExternalRelease = null,
    signedCatalogIndex = null,
    verifyDownloadScanner = null,
  } = {},
) {
  for (const { id, version, downloads, suite, computeServer, scannerPlatform, scannerMarkers } of update) {
    if (scannerPlatform) {
      const platformId = scannerPlatform.platformId;
      const repository = SCANNER_REPOSITORIES[platformId];
      const current = pins?.platforms?.[platformId];
      if (!repository || !current || platformId !== id || scannerPlatform.tag !== version) {
        throw new Error(`${id}@${version}: invalid scanner platform update`);
      }
      if (!parseSemverTag(version)) throw new Error(`${platformId}: invalid semver release tag ${version}`);
      if (current.tag && compareSemverTags(version, current.tag) < 0) {
        throw new Error(`${platformId}: refusing downgrade from ${current.tag} to ${version}`);
      }
      if (!fetchExternalRelease || !catalog) {
        throw new Error(`${platformId}@${version}: scanner platform verification requires fetchExternalRelease and catalog`);
      }
      const release = await fetchExternalRelease(repository, version);
      const reDerived = importScannerRelease({
        platformId,
        repository,
        tag: version,
        release,
        appIds: Object.keys(catalog.apps),
        aliases: current.aliases,
        skip: current.skip,
      });
      assertScannerPlatformMatchesReDerived(scannerPlatform, reDerived, current.aliases);
      assertNoScannerCoverageRegression({
        platformId,
        tag: version,
        currentPins: pins,
        catalog,
        nextAdapter: reDerived.adapter,
        nextPackages: reDerived.packages,
      });
      if (current.tag === version) {
        const sameAdapter = JSON.stringify(current.adapter ?? null) === JSON.stringify(reDerived.adapter ?? null);
        const samePackages = JSON.stringify(current.packages ?? {}) === JSON.stringify(reDerived.packages);
        if (!sameAdapter || !samePackages) {
          throw new Error(`${platformId}: tag ${version} assets changed; refusing silent same-tag mutation`);
        }
      }
      continue;
    }
    if (scannerMarkers) {
      if (!signedCatalogIndex) {
        throw new Error(`${id}@${version}: scanner marker verification requires a verified signed scanner catalog`);
      }
      if (!Array.isArray(scannerMarkers) || !scannerMarkers.length) {
        throw new Error(`${id}@${version}: scannerMarkers must be non-empty`);
      }
      for (const marker of scannerMarkers) {
        const hit = signedCatalogIndex.get(`${id}\0${marker.platform}\0${marker.version}`);
        const matches = hit
          && hit.url === marker.url
          && hit.sha256 === marker.sha256
          && hit.bytes === marker.bytes
          && validDownloadScanner(marker.scanner)
          && hit.scanner.displayName === marker.scanner.displayName
          && hit.scanner.descriptorSha256 === marker.scanner.descriptorSha256;
        if (!matches) {
          throw new Error(`${id}@${marker.version} (${marker.platform}): scanner marker does not match verified signed catalog`);
        }
      }
      continue;
    }
    if (suite) {
      await checkSuiteFiles(suite, fetchRelease);
      continue;
    }
    if (computeServer) {
      const tag = `${COMPUTE_SERVER_ID}-v${version}`;
      const release = await fetchRelease(tag);
      if (release.draft || release.prerelease) throw new Error(`${computeServer.filename}: release ${tag} is not released yet`);
      const archive = release.assets.find((item) => item.name === computeServer.filename);
      const sameArchive = archive
        && archive.browser_download_url === computeServer.url
        && archive.digest === `sha256:${computeServer.sha256}`
        && archive.size === computeServer.bytes;
      if (!sameArchive) throw new Error(`${computeServer.filename}: release ${tag} no longer serves the bytes this update verified`);
      const checksum = release.assets.find((item) => item.name === `${computeServer.filename}.sha256`);
      if (!checksum || checksum.browser_download_url !== computeServer.checksumUrl) {
        throw new Error(`${computeServer.filename}.sha256: release ${tag} no longer serves the checksum file this update verified`);
      }
      continue;
    }
    const tag = `${id}-v${version}`;
    const release = await fetchRelease(tag);
    for (const download of downloads) {
      const name = download.url.split('/').at(-1);
      const asset = release.assets.find((item) => item.name === name);
      const same = asset
        && asset.browser_download_url === download.url
        && asset.digest === `sha256:${download.sha256}`
        && asset.size === download.bytes;
      if (!same) throw new Error(`${name}: release ${tag} no longer serves the bytes this update verified`);
      if (download.scanner !== undefined) {
        if (!validDownloadScanner(download.scanner)) {
          throw new Error(`${name}: invalid download.scanner metadata`);
        }
        if (verifyDownloadScanner) {
          const verified = await verifyDownloadScanner({ id, version, download });
          if (
            !verified
            || verified.displayName !== download.scanner.displayName
            || verified.descriptorSha256 !== download.scanner.descriptorSha256
          ) {
            throw new Error(`${name}: download.scanner metadata does not match verified archive descriptor`);
          }
        }
      }
    }
  }
}

// Re-verifies each entry in a multi-entry update independently so one suite whose
// release changed or disappeared between compute and commit does not block the
// other verified entries. Throws if every entry fails.
export async function filterVerifiedUpdate(update, fetchRelease, { onDrop = () => {}, ...verifyOptions } = {}) {
  const verified = [];
  const dropped = [];
  for (const entry of update) {
    try {
      await checkUpdateAssets([entry], fetchRelease, verifyOptions);
      verified.push(entry);
    } catch (error) {
      dropped.push({ entry, error });
      onDrop(entry, error);
    }
  }
  if (!verified.length && dropped.length) {
    throw new Error(`No release in the batch still serves its verified bytes: ${dropped.map(({ entry, error }) => `${entry.id}@${entry.version}: ${error.message}`).join('; ')}`);
  }
  return { verified, dropped };
}

function versionKey(version) {
  return version.split('.').map(Number);
}

export function compareVersions(a, b) {
  const [left, right] = [versionKey(a), versionKey(b)];
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

// Replaces only the platforms each release's source owns and keeps every other download.
// Catalog runs are not serialised, so a slow run for an older release must not replace a newer one of the
// same source. Another source's version is never compared: the sources number their releases independently.
// When `pins` (registry/scanner-releases.json) is passed, scanner platform updates mutate it in place and
// catalog.scanners + per-app scanners are re-projected deterministically at the end.
export function applyCatalogUpdate(catalog, update, { pins = null } = {}) {
  if (!Array.isArray(update)) throw new Error('A catalog update is a list of { id, version, downloads } releases');
  for (const { id, version, downloads, suite, catalog: suiteCatalog, computeServer, scannerPlatform, scannerMarkers } of update) {
    if (scannerPlatform) {
      const platformId = scannerPlatform.platformId;
      const target = pins?.platforms?.[platformId];
      if (!target) throw new Error(`${platformId}: scanner platform update requires pins.platforms.${platformId}`);
      if (target.tag && compareSemverTags(version, target.tag) < 0) {
        console.log(`${platformId}: pins already list ${target.tag}; keeping it over ${version}`);
        continue;
      }
      target.tag = version;
      if (scannerPlatform.adapter) target.adapter = structuredClone(scannerPlatform.adapter);
      else delete target.adapter;
      target.packages = structuredClone(scannerPlatform.packages ?? {});
      continue;
    }
    if (scannerMarkers) {
      const app = catalog.apps[id];
      if (!app) throw new Error(`${id}: not in the Standalone catalog`);
      for (const marker of scannerMarkers) {
        const download = (app.downloads ?? []).find(
          (item) => item.kind === 'cli'
            && item.platform === marker.platform
            && item.version === marker.version
            && item.url === marker.url
            && item.sha256 === marker.sha256
            && item.bytes === marker.bytes,
        );
        if (!download) continue;
        download.scanner = {
          displayName: marker.scanner.displayName,
          descriptorSha256: marker.scanner.descriptorSha256,
        };
      }
      continue;
    }
    if (computeServer) {
      const targets = managedComputeServerTargets(catalog);
      if (!targets.length) throw new Error(`${COMPUTE_SERVER_ID}: no app in the Standalone catalog uses ${COMPUTE_SERVER_ID}`);
      for (const { id: appId, entry } of targets) {
        const current = entry.download?.version;
        if (current && compareVersions(version, current) < 0) {
          console.log(`${appId}: catalog already lists ${COMPUTE_SERVER_ID} ${current}; keeping it over ${version}`);
          continue;
        }
        entry.download = { ...computeServer };
      }
      continue;
    }
    if (suite) {
      const current = catalog.suites?.[suiteCatalog];
      if (current && compareVersions(version, current.version) < 0) {
        console.log(`${id}: catalog already lists ${suiteCatalog} suite ${current.version}; keeping it over ${version}`);
      } else catalog.suites = { ...catalog.suites, [suiteCatalog]: suite };
      continue;
    }
    const app = catalog.apps[id];
    if (!app) throw new Error(`${id}: not in the Standalone catalog`);
    const platforms = downloads.map((download) => download.platform);
    const current = listedVersion(id, platforms, app.downloads);
    if (current && compareVersions(version, current) < 0) {
      console.log(`${id}: catalog already lists ${current} for ${platforms.join(', ')}; keeping it over ${version}`);
      continue;
    }
    const kept = app.downloads.filter((download) => !(download.kind === 'cli' && platforms.includes(download.platform)));
    app.downloads = [...kept, ...downloads].sort((a, b) => (a.platform < b.platform ? -1 : a.platform > b.platform ? 1 : 0));
  }
  if (pins) applyScannerReleases(catalog, pins);
  return catalog;
}
