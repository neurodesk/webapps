import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { repoRoot, loadAppsRegistry } from './apps-registry.mjs';

export async function loadStandalone(registry, root = repoRoot) {
  return validateStandalone(JSON.parse(await readFile(join(root, 'registry/standalone.json'), 'utf8')), registry);
}

// Every themed app build runs this check on the whole catalog, so the CI
// planner runs it too before scoping a catalog change to the entries changed.
export function validateStandalone(value, registry) {
  if (value?.schema_version !== 1) throw new Error('Unsupported standalone catalog');
  const actual = Object.keys(value.apps).sort();
  const expected = registry.apps.map(app => app.id).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Standalone catalog must cover every registered app exactly once');
  const remote = new Map(registry.apps.map(app => [app.id, app.remote_compute]));
  for (const [id, app] of Object.entries(value.apps)) {
    if (app.desktop !== true) throw new Error(`${id}: desktop support is required`);
    if (!['interactive', 'batch'].includes(app.profile)) throw new Error(`${id}: declare an execution profile`);
    for (const key of ['assets', 'downloads', 'containers']) {
      if (!Array.isArray(app[key])) throw new Error(`${id}: missing ${key}`);
    }
    validateDownloads(app.downloads, id);
    if (app.commandLine && (!Array.isArray(app.commandLine.notes) || !app.commandLine.links?.every(link => link.label && /^https:\/\//.test(link.url)))) throw new Error(`${id}: commandLine needs notes and https links`);
    if (app.computeServer && app.pacsGateway) throw new Error(`${id}: cannot declare both computeServer and pacsGateway`);
    if (app.computeServer) validateComputeServer(app.computeServer, id, app.containers);
    if (app.pacsGateway) validatePacsGateway(app.pacsGateway, id);
    // The app's connection panel and catalogue card point at the dialog's server steps.
    if (Boolean(app.computeServer) !== Boolean(remote.get(id))) throw new Error(`${id}: remote_compute in apps.yml and computeServer in standalone.json go together`);
    if (Object.hasOwn(app, 'openrecon')) throw new Error(`${id}: list OpenRecon under scanners.openrecon`);
    if (app.scanners) validateAppScanners(app.scanners, value.scanners, id, app.downloads);
  }
  if (value.scanners) validateScannerPlatforms(value.scanners);
  // Each catalogue's desktop suite, once it has been published; a catalogue without one shows no download.
  if (Object.hasOwn(value, 'suite')) throw new Error('List desktop suites under suites, keyed by catalogue id');
  const catalogs = new Set(registry.site.catalogs.map(catalog => catalog.id));
  for (const [id, suite] of Object.entries(value.suites ?? {})) {
    if (!catalogs.has(id)) throw new Error(`suites.${id}: not a declared catalogue`);
    if (!/^\d+\.\d+\.\d{8}$/.test(suite.version ?? '')) throw new Error(`suites.${id}: missing version`);
    validateDownloads(suite.downloads, `suites.${id}`);
    if (suite.models) validateDownloads([suite.models], `suites.${id} model pack`);
  }
  return value;
}

function validateDownloads(downloads, id) {
  if (!Array.isArray(downloads)) throw new Error(`${id}: missing downloads`);
  for (const download of downloads) {
    for (const file of [download, ...(download.parts || [])]) {
      // A GitHub release asset: this repository's, or an external release pinned in release.json.
      if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+$/.test(file.url)) throw new Error(`${id}: invalid download URL`);
      if (!/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error(`${id}: download must have a checksum`);
    }
    if (!download.platform || !download.version || !['desktop', 'cli', 'container', 'models'].includes(download.kind)) throw new Error(`${id}: incomplete release metadata`);
    if (download.modelsIncluded !== undefined && typeof download.modelsIncluded !== 'boolean') throw new Error(`${id}: modelsIncluded must be boolean when present`);
    if (download.scanner !== undefined) {
      if (download.kind !== 'cli' || !['linux-x64', 'windows-x64'].includes(download.platform)) {
        throw new Error(`${id}: download.scanner is only valid on linux-x64 or windows-x64 cli downloads`);
      }
      if (!download.scanner || typeof download.scanner !== 'object' || Array.isArray(download.scanner)) {
        throw new Error(`${id}: download.scanner must be an object`);
      }
      if (typeof download.scanner.displayName !== 'string' || !download.scanner.displayName.trim()) {
        throw new Error(`${id}: download.scanner requires displayName`);
      }
      if (!/^[a-f0-9]{64}$/.test(download.scanner.descriptorSha256 || '')) {
        throw new Error(`${id}: download.scanner requires a 64-hex descriptorSha256`);
      }
    }
  }
}

/** Build or checksum instructions the Standalone dialog must never show users; a certificate's fingerprint is no download checksum. */
export const DIALOG_FORBIDDEN = /cargo build|compile from source|make macos-release|sha-256(?! fingerprint)|(?<!-fingerprint -)sha256|shasum|Prepare this upstream/i;

// Stable public URLs for lazy shell imports and styles. Their transitive
// dependencies below are also served individually in development.
export const SHELL_ENTRIES = [
  'ui/renderStandalone.js', 'ui/pageDrop.js', 'ui/memoryCrash.js', 'handoff/index.js', 'handoff/receive.js',
  'local-mounts/shell.js', 'webmcp/page.js', 'styles/imaging-workspace.css', 'styles/base.css',
];

export const SHELL_COMPONENTS = [
  ...SHELL_ENTRIES,
  'core/dom.js', 'ui/ConsoleOutput.js', 'ui/renderInfoDialog.js', 'file-io/detectFiles.js',
  // Local folder mounts, loaded lazily when the user opens Folders or Local folders…
  'local-mounts/browser-dialog.js', 'local-mounts/manager.js', 'local-mounts/handle-store.js', 'local-mounts/file-list-tree.js', 'local-mounts/folder-picker.js', 'local-mounts/permissions.js', 'local-mounts/paths.js', 'local-mounts/schema.js',
  // WebMCP tools, loaded only in a browser that exposes a model context.
  'webmcp/tools.js', 'webmcp/examples.js', 'webmcp/tool-inputs.js', 'webmcp/schema.js', 'webmcp/niivue-methods.js', 'ui/agentPrompt.js', 'ui/bindFileDrop.js', 'elements/define.js', 'elements/file-field.js',
  'automation/files.js', 'file-io/NiftiUtils.js', 'file-io/hash.js', 'worker/fetchModel.js', 'worker/publisherExample.js', 'elements/example-order.js', 'net/fetchWithRetry.js', 'net/stallGuard.js',
];

// Shell modules loaded only when an app carries `computeServer` (remote_compute)
// or `pacsGateway` in `registry/standalone.json`.
export const COMPUTE_SHELL_COMPONENTS = [
  'ui/renderComputeServer.js',
];

export function usesComputeShell(appEntry) {
  return Boolean(appEntry?.computeServer || appEntry?.pacsGateway);
}

export async function stageStandaloneAssets(destination, { remoteCompute, appId } = {}) {
  const standalone = await loadStandalone(await loadAppsRegistry());
  await cp(join(repoRoot, 'registry/standalone.json'), join(destination, 'standalone.json'));
  const components = join(destination, 'shell-adapters/components');
  const includeCompute = remoteCompute !== undefined
    ? Boolean(remoteCompute)
    : appId !== undefined
      ? usesComputeShell(standalone.apps[appId])
      : true;
  const entries = includeCompute ? [...SHELL_ENTRIES, ...COMPUTE_SHELL_COMPONENTS] : SHELL_ENTRIES;
  // Registry-only consumers of this module do not need the build toolchain.
  const { buildShellComponents } = await import('./shell-assets.mjs');
  await buildShellComponents(components, entries.map(name => ({
    in: join(repoRoot, 'packages/components/src', name),
    out: name.replace(/\.(js|css)$/, ''),
  })));
}

function validateServerDownload(file, id, label) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.gz$/.test(file.filename) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) {
    throw new Error(`${id}: ${label} download requires a safe filename, size and checksum`);
  }
  const previewPath = `/${id}/downloads/${file.filename}`;
  if (file.preview === true) {
    if (file.url !== previewPath || file.checksumUrl !== `${previewPath}.sha256`) throw new Error(`${id}: preview ${label} download must use its own app path`);
  } else {
    if (!/^https:\/\/github\.com\/neurodesk\/webapps\/releases\/download\//.test(file.url)) {
      throw new Error(`${id}: ${label} release must use the verified release catalog`);
    }
    if (!/^\d+\.\d+\.\d{8}$/.test(file.version ?? '')) {
      throw new Error(`${id}: ${label} release requires a MAJOR.MINOR.YYYYMMDD version`);
    }
    const expectedFilename = `neurodesk-compute-${file.version}-linux-x64.tar.gz`;
    const expectedUrl = `https://github.com/neurodesk/webapps/releases/download/neurodesk-compute-v${file.version}/${expectedFilename}`;
    if (file.filename !== expectedFilename || file.url !== expectedUrl || file.checksumUrl !== `${expectedUrl}.sha256`) {
      throw new Error(`${id}: ${label} release version, filename, url and checksumUrl must match`);
    }
  }
}

export function validateComputeServer(server, id, containers) {
  if (server.name !== 'neurodesk-compute' || !/^https:\/\/github\.com\/neurodesk\/webapps\//.test(server.documentation)) throw new Error(`${id}: invalid compute server metadata`);
  // The dialog's setup steps: docker on one machine (NeSVoR or another tool) or a user's own server on a Slurm cluster.
  if (server.runner !== undefined && server.runner !== 'slurm') throw new Error(`${id}: compute server runner must be slurm or left out`);
  if (server.tool !== undefined && (typeof server.tool !== 'string' || !server.tool.trim())) throw new Error(`${id}: compute server tool must be a non-empty string`);
  // The dialog pulls this container, whose id is the tool's unless `container` names it.
  if (server.runner !== 'slurm' && (!server.tool || !containers.find(item => item.id === (server.container ?? server.tool))?.dockerImage)) throw new Error(`${id}: a Docker compute server needs a tool and its container with a dockerImage`);
  if (Object.hasOwn(server, 'bundled')) throw new Error(`${id}: only the compute server packager sets bundled`);
  if (server.gpu !== undefined && !['required', 'optional', 'none'].includes(server.gpu)) throw new Error(`${id}: compute server gpu must be required, optional, or none`);
  // The dialog's app-specific steps, with control names in **bold**.
  for (const key of ['connect', 'run']) {
    const text = server[key];
    if (text === undefined) continue;
    if (typeof text !== 'string' || !text.trim() || text.split('**').length % 2 === 0) throw new Error(`${id}: compute server ${key} must be text with closed **bold** names`);
  }
  if (!server.download) return;
  validateServerDownload(server.download, id, 'compute server');
}

const PACS_OUTPUT_FAMILIES = new Set(['derivedMR', 'seg', 'sr']);

export function validatePacsGateway(gateway, id) {
  if (gateway.name !== 'neurodesk-compute' || !/^https:\/\/github\.com\/neurodesk\/webapps\//.test(gateway.documentation)) {
    throw new Error(`${id}: invalid PACS gateway metadata`);
  }
  if (Object.hasOwn(gateway, 'bundled')) throw new Error(`${id}: PACS gateway cannot set bundled`);
  if (
    !Array.isArray(gateway.outputFamilies)
    || !gateway.outputFamilies.length
    || !gateway.outputFamilies.every(family => PACS_OUTPUT_FAMILIES.has(family))
    || new Set(gateway.outputFamilies).size !== gateway.outputFamilies.length
  ) {
    throw new Error(`${id}: PACS gateway outputFamilies must list unique values from derivedMR, seg, sr`);
  }
  const hasDerivedMr = gateway.outputFamilies.includes('derivedMR');
  const hasSegOrSr = gateway.outputFamilies.includes('seg') || gateway.outputFamilies.includes('sr');
  if (hasDerivedMr && hasSegOrSr) {
    throw new Error(`${id}: PACS gateway outputFamilies cannot mix derivedMR with seg/sr`);
  }
  if (!gateway.download) return;
  validateServerDownload(gateway.download, id, 'PACS gateway');
}

const SCANNER_PLATFORMS = new Set(['openrecon', 'pride', 'signaworks']);
// Kept local so standalone.mjs stays outside scanner-releases.mjs's import graph for planner/mutation sandboxes.
const SCANNER_PLATFORM_TARGETS = { pride: 'windows-x64', signaworks: 'linux-x64' };
const GITHUB_RELEASE_ASSET = /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+$/;

function validatePlatformArchive(archive, label, id, platform) {
  if (!archive || typeof archive !== 'object' || Array.isArray(archive)) {
    throw new Error(`scanners.${id}: ${label} must be an object`);
  }
  if (!GITHUB_RELEASE_ASSET.test(archive.url || '')) throw new Error(`scanners.${id}: ${label} has invalid download URL`);
  const expectedPrefix = `https://github.com/${platform.repository}/releases/download/${platform.tag}/`;
  if (!archive.url.startsWith(expectedPrefix)) {
    throw new Error(`scanners.${id}: ${label} URL must belong to ${platform.repository}@${platform.tag}`);
  }
  if (!/^[a-f0-9]{64}$/.test(archive.sha256 || '')) throw new Error(`scanners.${id}: ${label} must have a checksum`);
  if (!Number.isSafeInteger(archive.bytes) || archive.bytes <= 0) throw new Error(`scanners.${id}: ${label} must have positive bytes`);
  if (archive.platform !== SCANNER_PLATFORM_TARGETS[id] || archive.version !== platform.tag) {
    throw new Error(`scanners.${id}: ${label} requires platform ${SCANNER_PLATFORM_TARGETS[id]} and version ${platform.tag}`);
  }
}

export function validateScannerPlatforms(scanners) {
  if (!scanners || typeof scanners !== 'object' || Array.isArray(scanners)) {
    throw new Error('scanners: must be an object keyed by scanner platform id');
  }
  for (const [id, platform] of Object.entries(scanners)) {
    if (!SCANNER_PLATFORMS.has(id)) throw new Error(`scanners.${id}: unsupported scanner platform`);
    if (typeof platform?.vendor !== 'string' || !platform.vendor.trim()) throw new Error(`scanners.${id}: missing vendor`);
    if (typeof platform?.platform !== 'string' || !platform.platform.trim()) throw new Error(`scanners.${id}: missing platform`);
    if (typeof platform?.repository !== 'string' || !/^[^/]+\/[^/]+$/.test(platform.repository)) throw new Error(`scanners.${id}: invalid repository`);
    if (typeof platform?.guideUrl !== 'string' || !/^https:\/\//.test(platform.guideUrl)) throw new Error(`scanners.${id}: invalid guideUrl`);
    if (id === 'openrecon') {
      if (typeof platform?.exchangeUrl !== 'string' || !/^https:\/\//.test(platform.exchangeUrl)) throw new Error(`scanners.${id}: invalid exchangeUrl`);
    } else {
      if (typeof platform?.tag !== 'string' || !platform.tag.trim()) throw new Error(`scanners.${id}: missing tag`);
      if (typeof platform?.releaseUrl !== 'string' || !/^https:\/\//.test(platform.releaseUrl)) throw new Error(`scanners.${id}: invalid releaseUrl`);
      if (platform.catalogUrl !== undefined && (typeof platform.catalogUrl !== 'string' || !/^https:\/\//.test(platform.catalogUrl))) {
        throw new Error(`scanners.${id}: invalid catalogUrl`);
      }
      if (platform.adapter !== undefined) {
        validatePlatformArchive(platform.adapter, 'adapter', id, platform);
      }
      if (platform.toolsBundle !== undefined) {
        validatePlatformArchive(platform.toolsBundle, 'toolsBundle', id, platform);
        if (typeof platform.toolsBundle.toolsDir !== 'string' || !/^[A-Za-z0-9._-]+$/.test(platform.toolsBundle.toolsDir)) {
          throw new Error(`scanners.${id}: toolsBundle requires a safe toolsDir`);
        }
      }
    }
  }
}

export function validateAppScanners(scanners, platforms, id, downloads = []) {
  if (!scanners || typeof scanners !== 'object' || Array.isArray(scanners) || !Object.keys(scanners).length) {
    throw new Error(`${id}: scanners must be a non-empty object`);
  }
  for (const [platformId, entry] of Object.entries(scanners)) {
    if (!SCANNER_PLATFORMS.has(platformId)) throw new Error(`${id}: unsupported scanner platform ${platformId}`);
    if (platforms && !platforms[platformId]) throw new Error(`${id}: scanner platform ${platformId} is not declared in top-level scanners`);
    if (typeof entry?.label !== 'string' || !entry.label.trim()) throw new Error(`${id}: scanners.${platformId} requires a label`);
    if (entry.relationship !== undefined && !['direct', 'related'].includes(entry.relationship)) {
      throw new Error(`${id}: scanners.${platformId} relationship must be direct or related`);
    }
    if (platformId === 'openrecon') {
      if (typeof entry.recipe !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(entry.recipe)) {
        throw new Error(`${id}: OpenRecon requires a package label and recipe name`);
      }
      continue;
    }
    if (typeof entry.packageId !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(entry.packageId)) {
      throw new Error(`${id}: scanners.${platformId} requires a valid packageId`);
    }
    if (!['bundle', 'adapter-and-cli'].includes(entry.distribution)) {
      throw new Error(`${id}: scanners.${platformId} distribution must be bundle or adapter-and-cli`);
    }
    if (entry.distribution === 'adapter-and-cli') {
      if (entry.download !== undefined) {
        throw new Error(`${id}: scanners.${platformId} adapter-and-cli must not carry a bundle download`);
      }
      const target = SCANNER_PLATFORM_TARGETS[platformId];
      const matches = (downloads ?? []).filter(
        (download) => download.kind === 'cli' && download.platform === target && download.scanner,
      );
      if (matches.length !== 1) {
        throw new Error(`${id}: scanners.${platformId} adapter-and-cli requires exactly one scanner-verified ${target} CLI download`);
      }
      continue;
    }
    if (entry.distribution === 'bundle') {
      const download = entry.download;
      if (!download || typeof download !== 'object') throw new Error(`${id}: scanners.${platformId} bundle requires download metadata`);
      if (!GITHUB_RELEASE_ASSET.test(download.url || '')) throw new Error(`${id}: scanners.${platformId} has invalid download URL`);
      const platform = platforms?.[platformId];
      if (platform?.repository && platform?.tag) {
        const expectedPrefix = `https://github.com/${platform.repository}/releases/download/${platform.tag}/`;
        if (!download.url.startsWith(expectedPrefix)) {
          throw new Error(`${id}: scanners.${platformId} download URL must belong to ${platform.repository}@${platform.tag}`);
        }
      }
      if (!/^[a-f0-9]{64}$/.test(download.sha256 || '')) throw new Error(`${id}: scanners.${platformId} download must have a checksum`);
      if (!Number.isSafeInteger(download.bytes) || download.bytes <= 0) throw new Error(`${id}: scanners.${platformId} download must have positive bytes`);
      if (!download.platform || !download.version) throw new Error(`${id}: scanners.${platformId} download requires platform and version`);
    }
  }
}
