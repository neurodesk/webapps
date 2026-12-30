import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { catalogApps, loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { COMPUTE_SHELL_COMPONENTS, DIALOG_FORBIDDEN, loadStandalone, stageStandaloneAssets, validateComputeServer, validatePacsGateway, validateStandalone } from '../scripts/lib/standalone.mjs';
import { catalogWorkflowApps, ciWorkflowApps, modelWorkflowApps } from '../scripts/desktop/ci-apps.mjs';
import { cpuWorkflowApps, hardwareWorkflowApps } from '../scripts/desktop/workflow-apps.mjs';
import { prepareWorkflow, workflowApps } from '../scripts/desktop/workflows.mjs';
import { renderComputeServer } from '../packages/components/src/ui/renderComputeServer.js';
import { openStandalone } from '../packages/components/src/ui/renderStandalone.js';
import { expectedComputeServerHeading } from './standalone-downloads.smoke.mjs';
import { portableCommand, releasePlatform } from '../scripts/lib/portable-command.mjs';
import { externalCatalog, nativeReleases, portableSpecs } from '../scripts/lib/native-releases.mjs';
import { applyScannerReleases, compareSemverTags, importScannerRelease, loadScannerReleases, scannerEntriesByApp, scannerPlatforms } from '../scripts/lib/scanner-releases.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

test('scanner packages match pinned scanner-releases.json and render unified MRI scanner console rows', async () => {
  const registry = await loadAppsRegistry();
  const catalog = await loadStandalone(registry);
  const pins = await loadScannerReleases();

  // Live-catalogue assertions stay strictly invariant so future automatic updates
  // (PRIDE adding an adapter, new/updated CLI releases, or qsmbly gaining a CLI) never break CI.
  assert.deepEqual(catalog.scanners, scannerPlatforms(pins), 'top-level scanners table matches registry/scanner-releases.json');
  assert.ok(catalog.scanners.pride.catalogUrl.endsWith('/releases/tag/scanner-catalog'));
  assert.ok(catalog.scanners.signaworks.catalogUrl.endsWith('/releases/tag/scanner-catalog'));
  assert.ok(catalog.scanners.signaworks.adapter?.url, 'GE SIGNAWorks pins its adapter tarball');
  const expectedByApp = scannerEntriesByApp(pins, catalog);
  for (const [id, app] of Object.entries(catalog.apps)) {
    assert.equal(Object.hasOwn(app, 'openrecon'), false, `${id}: legacy openrecon key must be removed`);
    assert.deepEqual(app.scanners ?? null, expectedByApp.get(id) ?? null, `${id}: regenerate scanners from registry/scanner-releases.json`);
    if (app.downloads.some((d) => d.kind === 'cli' && d.platform === 'windows-x64' && d.scanner)) {
      assert.ok(app.scanners?.pride, `${id}: verified Windows CLI must have a Philips PRIDE scanner row`);
    }
    if (app.downloads.some((d) => d.kind === 'cli' && d.platform === 'linux-x64' && d.scanner)) {
      assert.ok(app.scanners?.signaworks, `${id}: verified Linux CLI must have a GE SIGNAWorks scanner row`);
    }
  }
  const expectedOpenRecon = Object.fromEntries(
    Object.entries(pins.platforms.openrecon.recipes).map(([id, recipe]) => [id, recipe.recipe]),
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(catalog.apps).filter(([, app]) => app.scanners?.openrecon).map(([id, app]) => [id, app.scanners.openrecon.recipe])),
    expectedOpenRecon,
  );
  assert.ok(Object.values(catalog.apps).some((app) => app.scanners?.pride?.distribution === 'adapter-and-cli'));
  assert.ok(Object.values(catalog.apps).some((app) => app.scanners?.signaworks?.distribution === 'adapter-and-cli'));

  // Fixed-fixture rendering checks (independent of future live catalog churn).
  const fixedScanners = {
    openrecon: {
      vendor: 'Siemens Healthineers',
      platform: 'OpenRecon',
      repository: 'neurodesk/openrecon',
      exchangeUrl: 'https://webclient.us.api.teamplay.siemens-healthineers.com/c2p',
      guideUrl: 'https://github.com/neurodesk/openrecon/',
    },
    pride: {
      vendor: 'Philips',
      platform: 'PRIDE',
      repository: 'neurodesk/pride',
      tag: 'v0.4.4',
      releaseUrl: 'https://github.com/neurodesk/pride/releases/tag/v0.4.4',
      guideUrl: 'https://github.com/neurodesk/pride#readme',
      catalogUrl: 'https://github.com/neurodesk/webapps/releases/tag/scanner-catalog',
      toolsBundle: {
        platform: 'windows-x64',
        version: 'v0.4.4',
        url: 'https://github.com/neurodesk/pride/releases/download/v0.4.4/neurodesk-pride-qsmxt-v0.4.4-windows-x64.zip',
        sha256: 'e'.repeat(64),
        bytes: 25_857_313,
        toolsDir: 'inlineQSMxTPride',
        command: 'Expand-Archive -Path .\\neurodesk-pride-qsmxt-v0.4.4-windows-x64.zip -DestinationPath .',
      },
    },
    signaworks: {
      vendor: 'GE HealthCare',
      platform: 'SIGNAWorks',
      repository: 'neurodesk/gedataapps',
      tag: 'v0.3.3',
      releaseUrl: 'https://github.com/neurodesk/gedataapps/releases/tag/v0.3.3',
      guideUrl: 'https://github.com/neurodesk/gedataapps#readme',
      catalogUrl: 'https://github.com/neurodesk/webapps/releases/tag/scanner-catalog',
      adapter: {
        platform: 'linux-x64',
        version: 'v0.3.3',
        url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.3.3/neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz',
        sha256: 'c'.repeat(64),
        bytes: 1_096_243,
        command: 'tar -xzf neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz\ncd neurodesk-gedataapps-adapter-v0.3.3-linux-x64\nsudo ./install.sh',
      },
    },
  };

  // Bundle-backed related app (QSMbly -> OpenRecon + PRIDE QSMxT + SIGNAWorks QSMxT).
  const fixedQsmbly = {
    downloads: [],
    containers: [{ id: 'qsmxt', label: 'QSMxT', dockerImage: 'vnmd/qsmxt:1', url: 'https://hub.docker.com/r/vnmd/qsmxt' }],
    scanners: {
      openrecon: { recipe: 'qsmxt', label: 'QSMxT', relationship: 'related' },
      pride: {
        packageId: 'qsmxt',
        label: 'QSMxT',
        relationship: 'related',
        distribution: 'bundle',
        download: {
          platform: 'windows-x64',
          version: 'v0.4.4',
          url: fixedScanners.pride.toolsBundle.url,
          sha256: 'e'.repeat(64),
          bytes: 25_857_313,
          command: fixedScanners.pride.toolsBundle.command,
        },
      },
      signaworks: {
        packageId: 'qsmxt',
        label: 'QSMxT',
        relationship: 'related',
        distribution: 'bundle',
        download: {
          platform: 'linux-x64',
          version: 'v0.3.3',
          url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.3.3/neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz',
          sha256: 'f'.repeat(64),
          bytes: 24_910_410,
          command: 'tar -xzf neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz\ncd neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64\nsudo ./install.sh',
        },
      },
    },
  };
  const dom = new JSDOM('<html><body></body></html>');
  const dialog = openStandalone({ title: 'QSMbly', app: fixedQsmbly, scanners: fixedScanners }, dom.window.document);
  const sections = [...dialog.root.querySelectorAll('section > h3')].map(node => node.textContent);
  assert.deepEqual(sections.filter(name => name !== 'Command line'), ['Neurodesk containers', 'MRI scanner console']);
  const scanner = dialog.root.querySelector('section[aria-labelledby="standalone-scanners"]');
  assert.deepEqual(
    [...scanner.querySelectorAll('h4')].map(node => node.textContent.replace(/ · \d+ MB$/, '')),
    ['Siemens Healthineers · OpenRecon', 'Philips · PRIDE · Windows · x64', 'GE HealthCare · SIGNAWorks · Linux · x64'],
  );
  assert.match(scanner.textContent, /Run the QSMxT container on the MRI scanner console/);
  assert.match(scanner.textContent, /Related scanner implementation \(QSMxT\)/);
  assert.ok([...scanner.querySelectorAll('a')].some(node => node.href === 'https://webclient.us.api.teamplay.siemens-healthineers.com/c2p'));
  assert.ok([...scanner.querySelectorAll('a')].some(node => node.href === 'https://github.com/neurodesk/openrecon/tree/main/recipes/qsmxt'));
  assert.ok([...scanner.querySelectorAll('a')].some(node => node.href === fixedQsmbly.scanners.pride.download.url));
  assert.ok([...scanner.querySelectorAll('a')].some(node => node.href === fixedQsmbly.scanners.signaworks.download.url));
  dom.window.close();

  // adapter-and-cli rows render exact CLI archive basename (including stems like flames-),
  // sudo GE install command, real published PRIDE tools paths (inlineQSMxTPride), concise visible
  // summaries (< 90 chars), signed scanner catalog link, and no duplicate CLI anchor.
  const fixedWml = {
    downloads: [
      { kind: 'cli', platform: 'linux-x64', version: '0.7.20261219', url: 'https://github.com/neurodesk/webapps/releases/download/white-matter-lesions-v0.7.20261219/flames-0.7.20261219-linux-x64.tar.gz', sha256: 'a'.repeat(64), bytes: 100_000_000, modelsIncluded: true, scanner: { displayName: 'FLAMeS', descriptorSha256: '1'.repeat(64) } },
      { kind: 'cli', platform: 'windows-x64', version: '0.7.20261219', url: 'https://github.com/neurodesk/webapps/releases/download/white-matter-lesions-v0.7.20261219/flames-0.7.20261219-windows-x64.zip', sha256: 'b'.repeat(64), bytes: 100_000_000, modelsIncluded: false, scanner: { displayName: 'FLAMeS', descriptorSha256: '2'.repeat(64) } },
    ],
    containers: [],
    scanners: {
      pride: { packageId: 'white-matter-lesions', label: 'FLAMeS', relationship: 'direct', distribution: 'adapter-and-cli' },
      signaworks: { packageId: 'white-matter-lesions', label: 'FLAMeS', relationship: 'direct', distribution: 'adapter-and-cli' },
    },
  };
  const domWml = new JSDOM('<html><body></body></html>');
  const wmlDialog = openStandalone({ title: 'White matter lesions', app: fixedWml, scanners: fixedScanners }, domWml.window.document);
  const wmlScanner = wmlDialog.root.querySelector('section[aria-labelledby="standalone-scanners"]');
  assert.deepEqual(
    [...wmlScanner.querySelectorAll('h4')].map(node => node.textContent),
    ['Philips · PRIDE · Windows · x64', 'GE HealthCare · SIGNAWorks · Linux · x64'],
  );
  for (const row of wmlScanner.querySelectorAll('.nd-download-option')) {
    const summaryParagraph = row.querySelector(':scope > p');
    assert.ok(summaryParagraph.textContent.length <= 90, `scanner summary stays concise: ${summaryParagraph.textContent}`);
  }
  assert.match(wmlScanner.textContent, /Requires Philips PRIDE with EFO key/);
  assert.match(wmlScanner.textContent, /sudo \/opt\/gehc\/mr_neurodesk_dataapps\/run_ge_dataapp/);
  assert.match(wmlScanner.textContent, /--install-archive flames-0\.7\.20261219-linux-x64\.tar\.gz/);
  assert.match(wmlScanner.textContent, /--register/);
  assert.match(wmlScanner.textContent, /\.\\inlineQSMxTPride\\pride-runner\.exe install flames-0\.7\.20261219-windows-x64\.zip/);
  assert.match(wmlScanner.textContent, /--dcm2niix \.\\inlineQSMxTPride\\dcm2niix\.exe/);
  assert.match(wmlScanner.textContent, /--trampoline \.\\inlineQSMxTPride\\pride-launch\.pl/);
  assert.match(wmlScanner.textContent, /Models are not bundled in this archive/);
  assert.ok([...wmlScanner.querySelectorAll('a')].some(node => node.href === fixedScanners.signaworks.adapter.url));
  assert.ok([...wmlScanner.querySelectorAll('a')].some(node => node.href === fixedScanners.pride.toolsBundle.url));
  assert.ok([...wmlScanner.querySelectorAll('a')].some(node => node.href === fixedScanners.signaworks.catalogUrl));
  assert.ok([...wmlScanner.querySelectorAll('a')].some(node => node.href === fixedScanners.pride.releaseUrl));
  for (const download of fixedWml.downloads) {
    assert.equal(wmlDialog.root.querySelectorAll(`a[href="${download.url}"]`).length, 1, `no duplicate CLI link for ${download.platform}`);
  }
  assert.doesNotMatch(wmlDialog.root.textContent, DIALOG_FORBIDDEN);
  domWml.window.close();

  // Normalized fixture base (decoupled from live registry state so future automatic updates
  // to PRIDE, n4, or qsmbly never break simulation or schema-rejection tests).
  const normPins = structuredClone(pins);
  delete normPins.platforms.openrecon.recipes.n4;
  normPins.platforms.pride.tag = 'v0.4.4';
  delete normPins.platforms.pride.adapter;
  normPins.platforms.pride.packages = {
    qsmxt: {
      app: 'qsmbly',
      label: 'QSMxT',
      relationship: 'related',
      distribution: 'bundle',
      platform: 'windows-x64',
      asset: 'neurodesk-pride-qsmxt-v0.4.4-windows-x64.zip',
      sha256: 'e'.repeat(64),
      bytes: 25_857_313,
      command: 'Expand-Archive -Path .\\neurodesk-pride-qsmxt-v0.4.4-windows-x64.zip -DestinationPath .',
    },
  };
  normPins.platforms.signaworks.tag = 'v0.3.3';
  normPins.platforms.signaworks.adapter = {
    platform: 'linux-x64',
    asset: 'neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz',
    sha256: 'c'.repeat(64),
    bytes: 1_096_243,
    command: 'tar -xzf neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz\ncd neurodesk-gedataapps-adapter-v0.3.3-linux-x64\nsudo ./install.sh',
  };
  normPins.platforms.signaworks.packages = {
    qsmxt: {
      app: 'qsmbly',
      label: 'QSMxT',
      relationship: 'related',
      distribution: 'bundle',
      platform: 'linux-x64',
      asset: 'neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz',
      sha256: 'f'.repeat(64),
      bytes: 24_910_410,
      command: 'tar -xzf neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz\ncd neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64\nsudo ./install.sh',
    },
  };
  const normCatalog = structuredClone(catalog);
  normCatalog.apps.n4.downloads = [
    { kind: 'cli', platform: 'linux-x64', version: '0.8.20261219', url: 'https://github.com/neurodesk/webapps/releases/download/n4-v0.8.20261219/n4-0.8.20261219-linux-x64.tar.gz', sha256: 'a'.repeat(64), bytes: 100_000, scanner: { displayName: 'N4', descriptorSha256: '1'.repeat(64) } },
    { kind: 'cli', platform: 'windows-x64', version: '0.8.20261219', url: 'https://github.com/neurodesk/webapps/releases/download/n4-v0.8.20261219/n4-0.8.20261219-windows-x64.zip', sha256: 'b'.repeat(64), bytes: 100_000, scanner: { displayName: 'N4', descriptorSha256: '2'.repeat(64) } },
  ];
  normCatalog.apps.qsmbly.downloads = [];
  applyScannerReleases(normCatalog, normPins);

  // Future-evolution simulations: PRIDE publishes a dedicated adapter, an app loses a marker,
  // and qsmbly gains its own verified CLI — all pass validateStandalone and live-catalogue invariants.
  const futurePridePins = structuredClone(normPins);
  futurePridePins.platforms.pride.tag = 'v0.5.0';
  futurePridePins.platforms.pride.adapter = {
    platform: 'windows-x64',
    asset: 'neurodesk-pride-adapter-v0.5.0-windows-x64.zip',
    sha256: 'd'.repeat(64),
    bytes: 12_000_000,
    command: 'Expand-Archive -Path .\\neurodesk-pride-adapter-v0.5.0-windows-x64.zip -DestinationPath .',
  };
  futurePridePins.platforms.pride.packages.qsmxt = {
    ...futurePridePins.platforms.pride.packages.qsmxt,
    asset: 'neurodesk-pride-qsmxt-v0.5.0-windows-x64.zip',
    command: 'Expand-Archive -Path .\\neurodesk-pride-qsmxt-v0.5.0-windows-x64.zip -DestinationPath .',
  };
  const futureCatalog = structuredClone(normCatalog);
  for (const d of futureCatalog.apps.n4.downloads) delete d.scanner;
  futureCatalog.apps.qsmbly.downloads = [
    { kind: 'cli', platform: 'linux-x64', version: '0.32.20261219', url: 'https://github.com/neurodesk/webapps/releases/download/qsmbly-v0.32.20261219/qsmbly-0.32.20261219-linux-x64.tar.gz', sha256: 'b'.repeat(64), scanner: { displayName: 'QSMbly', descriptorSha256: 'c'.repeat(64) } },
  ];
  applyScannerReleases(futureCatalog, futurePridePins);
  validateStandalone(futureCatalog, registry);
  assert.equal(futureCatalog.scanners.pride.toolsBundle, undefined, 'toolsBundle drops once PRIDE ships an adapter');
  assert.ok(futureCatalog.scanners.pride.adapter.url.endsWith('/neurodesk-pride-adapter-v0.5.0-windows-x64.zip'));
  assert.equal(futureCatalog.apps.n4.scanners, undefined, 'removing verified markers removes adapter-and-cli rows');
  assert.equal(futureCatalog.apps.qsmbly.scanners.signaworks.distribution, 'adapter-and-cli', 'direct CLI supersedes related bundle');
  assert.equal(futureCatalog.apps.qsmbly.scanners.pride.distribution, 'bundle');
  const domFuture = new JSDOM('<html><body></body></html>');
  const futureDialog = openStandalone({ title: 'White matter lesions', app: fixedWml, scanners: futureCatalog.scanners }, domFuture.window.document);
  const futureScanner = futureDialog.root.querySelector('section[aria-labelledby="standalone-scanners"]');
  assert.ok([...futureScanner.querySelectorAll('a')].some(node => node.href === futureCatalog.scanners.pride.adapter.url));
  assert.match(futureScanner.textContent, /\.\\pride-runner\.exe install flames-0\.7\.20261219-windows-x64\.zip/);
  assert.doesNotMatch(futureScanner.textContent, /inlineQSMxTPride/);
  assert.doesNotMatch(futureDialog.root.textContent, DIALOG_FORBIDDEN);
  domFuture.window.close();

  // Scanner-only app (no CLI downloads) must not show the empty-state fallback, and checksum lines are filtered.
  const dom2 = new JSDOM('<html><body></body></html>');
  const scannerOnly = {
    downloads: [],
    containers: [],
    scanners: {
      signaworks: {
        packageId: 'demo',
        label: 'Demo',
        relationship: 'direct',
        distribution: 'bundle',
        download: {
          platform: 'linux-x64',
          version: 'v0.1.6',
          url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.1.6/neurodesk-gedataapps-demo-v0.1.6-linux-x64.tar.gz',
          sha256: 'a'.repeat(64),
          bytes: 5_000_000,
          command: 'sha256sum -c demo.tar.gz.sha256\ntar -xzf demo.tar.gz\nsudo ./install.sh',
        },
      },
    },
  };
  const d2 = openStandalone({ title: 'Demo', app: scannerOnly, scanners: fixedScanners }, dom2.window.document);
  assert.doesNotMatch(d2.root.textContent, /Standalone downloads have not been published yet/);
  assert.doesNotMatch(d2.root.textContent, DIALOG_FORBIDDEN);
  assert.match(d2.root.textContent, /sudo \.\/install\.sh/);
  dom2.window.close();

  // Importer classifies adapter archives before aliases, allows adapter-only releases, enforces GE adapter, and validates semver.
  assert.ok(compareSemverTags('v0.10.0', 'v0.2.0') > 0);
  assert.throws(() => compareSemverTags('0.4.4', 'v0.2.0'), /Invalid scanner release tag/);
  const validPride = {
    tag_name: 'v0.1.0',
    draft: false,
    prerelease: false,
    assets: [{ name: 'neurodesk-pride-n4-v0.1.0-windows-x64.zip', size: 100, digest: `sha256:${'a'.repeat(64)}`, browser_download_url: 'https://github.com/neurodesk/pride/releases/download/v0.1.0/neurodesk-pride-n4-v0.1.0-windows-x64.zip' }],
  };
  const importedPride = importScannerRelease({ platformId: 'pride', repository: 'neurodesk/pride', tag: 'v0.1.0', release: validPride, appIds: ['n4'], appTitles: { n4: 'N4' } });
  assert.equal(importedPride.adapter, null);
  assert.equal(importedPride.packages.n4.app, 'n4');
  const adapterOnlyGe = {
    tag_name: 'v0.3.3',
    draft: false,
    prerelease: false,
    assets: [{ name: 'neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz', size: 1024, digest: `sha256:${'d'.repeat(64)}`, browser_download_url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.3.3/neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz' }],
  };
  const importedGe = importScannerRelease({ platformId: 'signaworks', repository: 'neurodesk/gedataapps', tag: 'v0.3.3', release: adapterOnlyGe, appIds: [] });
  assert.equal(importedGe.adapter.asset, 'neurodesk-gedataapps-adapter-v0.3.3-linux-x64.tar.gz');
  assert.deepEqual(importedGe.packages, {});
  assert.throws(() => importScannerRelease({ platformId: 'signaworks', repository: 'neurodesk/gedataapps', tag: 'v0.3.3', release: { tag_name: 'v0.3.3', draft: false, prerelease: false, assets: [{ name: 'neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz', size: 100, digest: `sha256:${'a'.repeat(64)}`, browser_download_url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.3.3/neurodesk-gedataapps-qsmxt-v0.3.3-linux-x64.tar.gz' }] }, appIds: ['qsmbly'] }), /lacks required GE SIGNAWorks adapter/);
  assert.throws(() => importScannerRelease({ platformId: 'pride', repository: 'evil/pride', tag: 'v0.1.0', release: validPride, appIds: ['n4'] }), /unexpected repository/);
  assert.throws(() => importScannerRelease({ platformId: 'pride', repository: 'neurodesk/pride', tag: 'v0.1.0', release: { ...validPride, draft: true }, appIds: ['n4'] }), /not released yet/);
  assert.throws(() => importScannerRelease({ platformId: 'pride', repository: 'neurodesk/pride', tag: 'v0.1.0', release: validPride, appIds: [] }), /unknown webapps app/);

  // Schema validator enforces verified CLI download backing for adapter-and-cli and valid adapter/toolsBundle metadata.
  assert.throws(() => validateStandalone({ ...normCatalog, apps: { ...normCatalog.apps, n4: { ...normCatalog.apps.n4, openrecon: { label: 'N4', recipe: 'n4' } } } }, registry), /list OpenRecon under scanners\.openrecon/);
  const unbacked = structuredClone(normCatalog);
  for (const d of unbacked.apps.n4.downloads) delete d.scanner;
  assert.throws(() => validateStandalone(unbacked, registry), /adapter-and-cli requires exactly one scanner-verified/);
  const conflicting = structuredClone(normCatalog);
  conflicting.apps.n4.scanners.signaworks.download = { platform: 'linux-x64', version: 'v0.3.3', url: 'https://github.com/neurodesk/gedataapps/releases/download/v0.3.3/a.tar.gz', sha256: 'a'.repeat(64), bytes: 10 };
  assert.throws(() => validateStandalone(conflicting, registry), /must not carry a bundle download/);
  const badAdapter = structuredClone(normCatalog);
  badAdapter.scanners.signaworks.adapter.url = 'https://github.com/neurodesk/gedataapps/releases/download/v0.1.0/wrong.tar.gz';
  assert.throws(() => validateStandalone(badAdapter, registry), /adapter URL must belong to/);
  const badToolsDir = structuredClone(normCatalog);
  badToolsDir.scanners.pride.toolsBundle.toolsDir = '../evil';
  assert.throws(() => validateStandalone(badToolsDir, registry), /toolsBundle requires a safe toolsDir/);
  assert.ok(typeof applyScannerReleases === 'function');
});

test('no Standalone dialog shows build or checksum instructions', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const dom = new JSDOM('<html><body></body></html>');
  for (const [id, app] of Object.entries(catalog.apps)) {
    const dialog = openStandalone({ title: id, app, scanners: catalog.scanners, renderComputeServer }, dom.window.document);
    assert.doesNotMatch(dialog.root.textContent, DIALOG_FORBIDDEN, id);
    dialog.root.remove();
  }
  dom.window.close();
});

test('a future app cannot be silently omitted from desktop packaging', async t => {
  const root = await mkdtemp(join(tmpdir(), 'standalone-registry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'registry'));
  await writeFile(join(root, 'registry/standalone.json'), JSON.stringify({ schema_version: 1, apps: {} }));
  await assert.rejects(loadStandalone({ apps: [{ id: 'new-app' }] }, root), /every registered app/);
});

test('desktop suites are keyed by catalogue, and a catalogue may have none yet', async () => {
  const registry = await loadAppsRegistry();
  const catalog = await loadStandalone(registry);
  assert.equal(catalog.suite, undefined);
  for (const id of Object.keys(catalog.suites)) assert.ok(registry.site.catalogs.some(entry => entry.id === id), id);
  const { suites, ...withoutSuites } = catalog;
  assert.equal(validateStandalone(withoutSuites, registry), withoutSuites);
  assert.throws(() => validateStandalone({ ...withoutSuites, suite: suites.neuro }, registry), /keyed by catalogue id/);
  assert.throws(() => validateStandalone({ ...withoutSuites, suites: { hub: suites.neuro } }, registry), /suites\.hub: not a declared catalogue/);
  assert.throws(() => validateStandalone({ ...withoutSuites, suites: { msk: { ...suites.neuro, version: undefined } } }, registry), /suites\.msk: missing version/);
  const unverified = { ...suites.neuro, downloads: [{ ...suites.neuro.downloads[0], sha256: 'unknown' }] };
  assert.throws(() => validateStandalone({ ...withoutSuites, suites: { neuro: unverified } }, registry), /suites\.neuro: download must have a checksum/);
  const invalidModelFlag = structuredClone(withoutSuites);
  invalidModelFlag.apps.topofit.downloads[0].modelsIncluded = 'none';
  assert.throws(() => validateStandalone(invalidModelFlag, registry), /topofit: modelsIncluded must be boolean when present/);
});

test('shared dialog displays verified releases and keeps unpublished platforms unlinked', () => {
  const dom = new JSDOM('<html><body></body></html>');
  const app = { downloads: [{ kind: 'cli', platform: 'macOS ARM64', version: '0.1.20260915', url: 'https://github.com/neurodesk/webapps/releases/download/demo-v0.1.20260915/demo.zip' }], containers: [] };
  const dialog = openStandalone({ title: 'Demo', app }, dom.window.document);
  assert.match(dialog.root.textContent, /Command line/);
  assert.equal(dialog.root.querySelectorAll('a').length, 1);
  assert.match(dialog.root.querySelector('a').href, /demo.zip$/);
  assert.equal(dialog.root.querySelector('dialog'), null);
  dom.window.close();
});


test('every app has an executable offline workflow test', async () => {
  const registry = await loadAppsRegistry();
  assert.deepEqual([...workflowApps].sort(), registry.apps.map(app => app.id).sort(), 'Implement an offline computation or interactive workflow test before adding an app');
});

// Guards against the broad selector literals that trigger Playwright strict-mode errors when #resultList renders multiple rows.
const UNSCOPED_RESULT_DOWNLOAD = /(['"`])#resultList(?:\s*>\s*|\s+)(?:\.nd-volume-toggle(?:\s*>\s*|\s+))?(?:\.nd-download-btn|button(?::has-text\([^)]*\))?)\s*\1/;

test('offline workflow tests do not use broad unscoped #resultList download selector literals', async () => {
  for (const bad of [
    "'#resultList .nd-download-btn'",
    "'#resultList>.nd-download-btn'",
    '"#resultList .nd-volume-toggle .nd-download-btn"',
    '`#resultList button:has-text("Download")`',
  ]) {
    assert.match(bad, UNSCOPED_RESULT_DOWNLOAD, `contract regex must catch ${bad}`);
  }
  for (const good of [
    '\'#resultList .nd-volume-toggle[data-stage="output"] .nd-download-btn\'',
    '\'#resultList .nd-volume-toggle:has-text("Mask") .nd-download-btn\'',
    '\'#resultList button:has-text("Download") >> nth=0\'',
  ]) {
    assert.doesNotMatch(good, UNSCOPED_RESULT_DOWNLOAD, `contract regex must allow ${good}`);
  }
  const appDirs = (await readdir(join(repoRoot, 'apps'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => join('apps', entry.name, 'test/offline.mjs'))
    .filter(rel => existsSync(join(repoRoot, rel)));
  const files = [...appDirs.sort(), 'templates/app-template/test/offline.mjs', 'scripts/desktop/workflows.mjs'];
  const matcher = new RegExp(UNSCOPED_RESULT_DOWNLOAD.source, 'g');
  const violations = [];
  for (const rel of files) {
    const source = await readFile(join(repoRoot, rel), 'utf8');
    for (const match of source.matchAll(matcher)) {
      violations.push(`${rel}: ${match[0]}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    'Scope #resultList download selectors to one element (prefer `#resultList .nd-volume-toggle[data-stage="…"] .nd-download-btn`) so Playwright strict mode does not fail when multiple outputs render',
  );
});

test('standalone choices are ordered, omit technical clutter and never offer the all-apps suite', async () => {
  const dom = new JSDOM('<html><body></body></html>');
  const download = { kind: 'cli', platform: 'macos-arm64', version: '0.1.20260915', url: 'https://example.test/demo.zip', command: "echo 'hash' | shasum -a 256 -c -\nunzip app.zip" };
  const app = { downloads: [download], containers: [{ id: 'demo', label: 'Demo 1', url: 'https://hub.docker.com/r/demo', dockerImage: 'demo:1', apptainerUrl: 'https://neurocontainers.neurodesk.workers.dev/demo_1_20260915.simg' }] };
  const dialog = openStandalone({ title: 'Demo', app }, dom.window.document);
  assert.deepEqual([...dialog.root.querySelectorAll('section > h3')].map(node => node.textContent), ['Neurodesk containers', 'Command line']);
  const links = [...dialog.root.querySelectorAll('a')].map(node => node.href);
  assert.ok(links.every(href => !/\/webapps-v\d/.test(href)), 'an app links only its own releases, never the desktop suite');
  assert.doesNotMatch(dialog.root.textContent, /sha256|sha-256|shasum|Prepare this upstream|Model pack/i);
  assert.match(dialog.root.textContent, /docker pull demo:1/);
  assert.match(dialog.root.textContent, /curl -fLO https:\/\/neurocontainers\.neurodesk\.workers\.dev\/demo_1_20260915\.simg/);
  assert.equal(dialog.root.querySelector('details').open, false);
  assert.match(dialog.root.textContent, /unzip app.zip/);
  dom.window.close();
});


// An app's Standalone download is its own command line, never the all-apps desktop suite. Every app ships
// one (packages/<app>/release.json or a Rust release source) unless standalone-exceptions.json states why.
// Remove an entry in the change that adds its command line.
const WITHOUT_COMMAND_LINE = JSON.parse(await readFile(new URL('../registry/standalone-exceptions.json', import.meta.url), 'utf8'));

test('every app ships its own command line or states why it cannot', async () => {
  const registry = await loadAppsRegistry();
  const natives = nativeReleases(await portableSpecs());
  for (const { id } of registry.apps) {
    assert.notEqual(natives.has(id), id in WITHOUT_COMMAND_LINE, natives.has(id) ? `${id} has a command line: remove it from WITHOUT_COMMAND_LINE` : `${id}: add packages/${id}/release.json, or list it in WITHOUT_COMMAND_LINE with the reason`);
  }
  assert.deepEqual(Object.keys(WITHOUT_COMMAND_LINE).filter(id => !registry.apps.some(app => app.id === id)), []);
  for (const [id, reason] of Object.entries(WITHOUT_COMMAND_LINE)) {
    assert.ok(typeof reason === 'string' && reason.trim(), `${id}: explain why no command line is available`);
    if (reason.startsWith('template pass-through')) {
      const contract = JSON.parse(await readFile(new URL(`../apps/${id}/automation.json`, import.meta.url), 'utf8'));
      assert.deepEqual(Object.keys(contract.operations), ['copy-input'], `${id}: replace the scaffold's standalone reason when implementing the method`);
    }
  }
});

test('future apps automatically receive real offline workflow coverage on hosted CI', () => {
  assert.deepEqual(ciWorkflowApps({ apps: [{ id: 'future-app' }, { id: 'synthseg' }] }), ['future-app']);
});

test('an app whose browser tests need a hardware GPU keeps its desktop workflow off the hosted runners', async () => {
  const registry = await loadAppsRegistry();
  const hosted = new Set(ciWorkflowApps(registry));
  for (const app of registry.apps.filter(app => app.ci?.hardware_gpu && hosted.has(app.id) && !cpuWorkflowApps.has(app.id))) {
    // Only a workflow that computes on a compute server (prepareWorkflow provisions one) runs without the runner's GPU.
    const prepared = await prepareWorkflow(app.id);
    await prepared?.close();
    assert.ok(prepared, `${app.id} declares ci.hardware_gpu and computes in the browser: add it to hardwareWorkflowApps in scripts/desktop/workflow-apps.mjs with its hardware evidence, or to cpuWorkflowApps with its hosted runs`);
  }
});

test('each hosted offline workflow runs once, in its home catalogue suite, and every model pack is exercised', async () => {
  const registry = await loadAppsRegistry();
  const sources = JSON.parse(await readFile(new URL('../registry/offline-assets.sources.json', import.meta.url), 'utf8'));
  const runs = registry.site.catalogs.flatMap(catalog => catalogWorkflowApps(registry, catalog));
  assert.deepEqual([...runs].sort(), ciWorkflowApps(registry).sort());
  assert.deepEqual(catalogWorkflowApps(registry, registry.site.catalogs.find(catalog => catalog.id === 'preclinical')), ['brainchomp', 'brkraw', 'rodent-atlas', 'microct-bone', 'cest-mri', 'lung-ct-densitometry', 'cardiac-cine'], 'preclinical runs its home app workflows');
  for (const catalog of registry.site.catalogs) {
    const hasModels = catalogApps(registry, catalog).some(app => sources.apps[app.id]?.some(source => source.kind === 'model'));
    const tested = modelWorkflowApps(registry, catalog, sources);
    if (hasModels) {
      assert.ok(tested.length, `${catalog.id}: no hosted workflow reads its model pack`);
    } else {
      assert.deepEqual(tested, [], `${catalog.id}: has no model pack`);
    }
    for (const id of tested) assert.ok(catalogApps(registry, catalog).some(app => app.id === id), `${catalog.id} serves ${id}`);
  }
});

test('an app whose offline workflow completed on every hosted runner without a GPU stays in hosted coverage', async () => {
  const registry = await loadAppsRegistry();
  const hosted = new Set(ciWorkflowApps(registry));
  for (const id of cpuWorkflowApps) {
    assert.ok(registry.apps.some(app => app.id === id), `${id} is not a registered app`);
    assert.ok(registry.apps.find(app => app.id === id).ci?.hardware_gpu, `${id} does not declare ci.hardware_gpu, so cpuWorkflowApps has nothing to override`);
    assert.ok(!hardwareWorkflowApps.has(id) && hosted.has(id), `${id} completed its workflow on the hosted runners: remove it from hardwareWorkflowApps`);
  }
});

test('fastprep is in the hosted desktop workflow selection', async () => {
  // Named independently of cpuWorkflowApps: dropping fastprep from both sets would otherwise pass unnoticed.
  assert.ok(ciWorkflowApps(await loadAppsRegistry()).includes('fastprep'), 'fastprep completed its offline workflow on every hosted runner (standalone-validation.md, 19 October 2026)');
});

test('SDC retains its CPU-compatible hosted desktop workflow alongside its hardware browser gate', async () => {
  assert.ok(ciWorkflowApps(await loadAppsRegistry()).includes('sdc'), 'SDC completed its offline workflow on all three hosted runners (standalone-validation.md, 21 October 2026)');
});

test('compute server setup leads with download, startup and pairing for the current webapp origin', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const app = structuredClone(catalog.apps.nesvor);
  const filename = 'neurodesk-compute-0.1.20260921-linux-x64.tar.gz';
  app.computeServer.download = { filename, url: `/nesvor/downloads/${filename}`, checksumUrl: `/nesvor/downloads/${filename}.sha256`, bytes: 28000000, sha256: 'a'.repeat(64), preview: true };
  const dom = new JSDOM('<html><body></body></html>', { url: 'https://preview.example/nesvor/' });
  assert.throws(() => openStandalone({ title: 'NeSVoR', app }, dom.window.document), /Compute server renderer is required/);
  const dialog = openStandalone({ title: 'NeSVoR', app, renderComputeServer }, dom.window.document);
  const section = dialog.root.querySelector('section');
  assert.equal(section.getAttribute('aria-labelledby'), 'standalone-compute');
  assert.match(section.querySelector('a[download]').href, /neurodesk-compute-.*\.tar\.gz$/);
  assert.match(section.textContent, /Preview build for testing/);
  // A terminal has no page address, so the command names the whole one.
  assert.equal(section.querySelector('#compute-extract').textContent.split('\n')[0], `curl -fLO 'https://preview.example/nesvor/downloads/${filename}'`);
  assert.match(section.querySelector('#compute-extract').textContent, /\ntar -xzf neurodesk-compute/);
  assert.equal(section.querySelector('#compute-doctor').textContent, './neurodesk-compute doctor');
  assert.equal(section.querySelector('#compute-start').textContent, "./start.sh --runner docker --allow-origin 'https://preview.example'");
  assert.match(section.textContent, /Pairing code/);
  assert.match(section.textContent, /port 8765/);
  dom.window.close();
});

test('the compute server download command names an address that the compute machine can reach', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const app = structuredClone(catalog.apps.nesvor);
  const setup = ({ url, base = '', download = {}, installed }) => {
    const dom = new JSDOM(`<html><head>${base}</head><body></body></html>`, { url });
    app.computeServer.download = { filename: 'server.tar.gz', url: 'downloads/server.tar.gz', bytes: 1, ...download };
    const section = openStandalone({ title: 'NeSVoR', app, installed, renderComputeServer }, dom.window.document).root.querySelector('section');
    const result = { lines: section.querySelector('#compute-extract').textContent.split('\n'), text: section.textContent };
    dom.window.close();
    return result;
  };
  const extract = ['tar -xzf server.tar.gz', 'cd server'];
  assert.deepEqual(setup({ url: 'https://site.example/nesvor/', base: '<base href="https://files.example/it\'s/">' }).lines, ["curl -fLO 'https://files.example/it'\\''s/downloads/server.tar.gz'", ...extract]);
  // Only this computer has these archives, so the user copies them.
  for (const page of [{ url: 'http://127.0.0.1:41234/nesvor/' }, { url: 'http://localhost:5173/nesvor/' }, { url: 'http://127.0.0.1:41234/nesvor/', installed: true }, { url: 'file:///nesvor/index.html' }, { url: 'about:blank' }]) {
    const { lines, text } = setup(page);
    assert.deepEqual(lines, extract, page.url);
    assert.match(text, /Copy the archive to the compute machine/, page.url);
  }
  // A released archive has its own address, wherever the page comes from.
  assert.equal(setup({ url: 'http://127.0.0.1:41234/nesvor/', installed: true, download: { url: 'https://github.example/server.tar.gz' } }).lines[0], "curl -fLO 'https://github.example/server.tar.gz'");
});

test('every app with remote_compute explains its server from download to saved results', async () => {
  const registry = await loadAppsRegistry();
  const catalog = await loadStandalone(registry);
  const remote = registry.apps.filter(app => app.remote_compute);
  assert.ok(remote.length >= 4);
  for (const { id, title } of remote) {
    const app = catalog.apps[id];
    const dom = new JSDOM('<html><body></body></html>', { url: `https://webapps.example/${id}/` });
    const { root } = openStandalone({ title, app, renderComputeServer }, dom.window.document);
    const section = root.querySelector('#standalone-compute').parentElement;
    assert.equal(section.querySelector('a[download]').href, app.computeServer.download.url, id);
    assert.ok(section.querySelector('#compute-start'), id);
    // The server prints "pair code:"; the app's field is called Pairing code.
    assert.match(section.textContent, /printed after “pair code:” in Pairing code, then select Connect/, id);
    assert.match(section.textContent, /close (it|this tab)/, id);
    assert.doesNotMatch(root.textContent, /access token|local computer|test build|not yet been/i, id);
    if (app.computeServer.runner !== 'slurm') {
      assert.equal(section.querySelector('#compute-start').textContent, "./start.sh --runner docker --allow-origin 'https://webapps.example'", id);
      const pull = section.querySelector('#compute-pull');
      const doctor = section.querySelector('#compute-doctor');
      assert.ok(pull && doctor, id);
      assert.ok(Boolean(pull.compareDocumentPosition(doctor) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING), `${id}: pull image before running doctor`);
      assert.doesNotMatch(section.textContent, /missing until you run the next command|ignore missing images/i, id);
      assert.match(section.textContent, new RegExp(`Check that ${title} is reported as ready`), id);
      const headings = [...section.querySelectorAll('h4')].map(node => node.textContent);
      assert.equal(headings[1], '2. Get the container image and check the machine', id);
      if (app.computeServer.gpu === 'required') {
        assert.match(section.textContent, /without a GPU, see step 2/, id);
        assert.match(section.textContent, /Without an NVIDIA GPU, add --cpu to doctor and to the start command in step 3; a job then takes an estimated day or longer\./, id);
        assert.match(section.textContent, /If you started the server with --cpu, skip this check\. Otherwise, check that the message names your GPU\. If it says “no GPU visible” or “cannot use”, stop the server, fix what doctor reports and start it again\./, id);
      }
      const allow = headings.indexOf('4. Allow the server in your browser');
      assert.ok(allow > 0 && headings[allow + 1].startsWith('5. Connect'), id);
      const text = section.textContent;
      const [start, certificate] = [text.slice(text.indexOf('3. Start the server'), text.indexOf(headings[allow])), text.slice(text.indexOf(headings[allow]))];
      // The certificate is chosen before the first start, a trusted one for routine use first; no other command starts a server.
      assert.match(start, /For routine or clinical use, .*certificate that your browsers already trust.*--allow-origin 'https:\/\/webapps\.example' --tls-cert .*the name in the certificate, such as https:\/\/compute\.example\.org:8765.*For testing and development/s, id);
      assert.deepEqual([...section.querySelectorAll('code, pre')].filter(node => /start\.sh/.test(node.textContent)).map(node => node.id), ['compute-tls', 'compute-start'], id);
      // The server's own certificate is checked before it is accepted.
      assert.match(certificate, /path that the server prints after “tls:”.*openssl x509 .*-fingerprint.*Compare its SHA-256 fingerprint.*Only if they match.*no way to continue, use a trusted certificate/s, id);
      assert.match(certificate, /Server address, enter the name in your trusted certificate, such as https:\/\/compute\.example\.org:8765.*enter the address that you opened in step 4/s, id);
      // Many cloud machines know only the addresses of their own networks.
      assert.match(certificate, /open a new tab with a printed address that this computer can reach.*cloud machine’s public address is often not printed.*https:\/\/203\.0\.113\.10:8765/s, id);
      // The firewall rule is needed before the first attempt to open the server.
      assert.match(start, /cloud machine, also allow incoming TCP port 8765 in your provider’s firewall or security group\. Allow it only from this computer’s public address/, id);
      assert.ok(section.querySelector('#compute-extract').textContent.startsWith(`curl -fLO '${app.computeServer.download.url}'\ntar -xzf `), id);
      assert.match(certificate, /devices on your local network, or apps and services on this device\. Select Allow/, id);
      assert.match(certificate, /If you blocked local network access.*Local network.*Loopback network.*Firefox.*Local network devices.*same computer, open Device apps and services.*Safari does not need/s, id);
      assert.doesNotMatch(section.textContent, /checkpoint/, id);
      // Only an app that can use either a GPU or the CPU offers the CPU as a way out.
      assert.equal(/add --cpu to your start command/.test(text), app.computeServer.gpu === 'optional', id);
      assert.match(text, /deletes finished jobs after one hour.*add --retain 24h to your start command/, id);
      assert.ok(app.computeServer.connect && app.computeServer.run, `${id}: names its own controls`);
    }
    dom.window.close();
  }
  const unlisted = structuredClone(catalog);
  delete unlisted.apps.spinalcordtoolbox.computeServer;
  assert.throws(() => validateStandalone(unlisted, registry), /spinalcordtoolbox: remote_compute .* go together/);
});

test('the NeSVoR page a compute server serves explains connecting and saving results, not installing', async () => {
  const app = structuredClone((await loadStandalone(await loadAppsRegistry())).apps.nesvor);
  // As scripts/package-compute-server.mjs writes it.
  delete app.computeServer.download;
  app.computeServer.bundled = true;
  const dom = new JSDOM('<html><body></body></html>', { url: 'https://192.168.1.20:8765/nesvor/' });
  const { root } = openStandalone({ title: 'NeSVoR', app, renderComputeServer }, dom.window.document);
  const section = root.querySelector('#standalone-compute').parentElement;
  assert.deepEqual([...section.querySelectorAll('h4')].map(node => node.textContent), ['1. Connect from this webapp', '2. Run and save your results']);
  assert.match(section.textContent, /printed after “pair code:” in Pairing code, then select Connect/);
  assert.match(section.textContent, /INSTALL\.md/);
  // The panel keeps an address saved earlier, which may be another server's.
  assert.match(section.textContent, /Check that Server address is https:\/\/192\.168\.1\.20:8765, the address of this page/);
  assert.match(section.textContent, /deletes finished jobs after one hour/);
  assert.match(section.textContent, /add --retain 24h to your start command/);
  for (const id of ['compute-extract', 'compute-doctor', 'compute-tls', 'compute-start']) assert.equal(section.querySelector(`#${id}`), null, id);
  dom.window.close();
});

test('an installed application explains the servers and certificates it accepts instead of browser steps', async () => {
  const app = (await loadStandalone(await loadAppsRegistry())).apps.histo2mri;
  const dom = new JSDOM('<html><body></body></html>', { url: 'http://127.0.0.1:41234/histo2mri/' });
  const { root } = openStandalone({ title: 'Histology to MRI', app, installed: true, renderComputeServer }, dom.window.document);
  const section = root.querySelector('#standalone-compute').parentElement;
  const command = id => section.querySelector(`#compute-${id}`)?.textContent;
  assert.equal([...section.querySelectorAll('h4')][3].textContent, '4. Allow the server in this application');
  // Its links are blocked, so the archive comes through the terminal; its loopback page needs no --allow-origin.
  assert.ok(command('extract').startsWith(`curl -fLO '${app.computeServer.download.url}'\ntar -xzf `));
  assert.match(command('tls'), /^\.\/start\.sh --runner docker --tls-cert /);
  for (const id of ['start', 'fingerprint']) assert.equal(command(id), undefined, 'it cannot accept the server\'s own certificate');
  assert.match(command('origins'), /^export NEURODESK_COMPUTE_ORIGINS=https:/);
  assert.match(command('origins-windows'), /^\$env:NEURODESK_COMPUTE_ORIGINS = 'https:/);
  assert.doesNotMatch(section.textContent, /Firefox|Safari|local network/i);
  assert.match(section.textContent, /Enter the address from step 4 in Server address/);
  dom.window.close();
});

test('the server steps name controls as the apps label them', async () => {
  const { apps } = await loadStandalone(await loadAppsRegistry());
  const sources = {
    nesvor: ['index.html'],
    spinalcordtoolbox: ['web/js/controllers/SctAnalysis.js'],
    histo2mri: ['index.html', 'src/main.js'],
  };
  for (const [id, files] of Object.entries(sources)) {
    const text = (await Promise.all(files.map(file => readFile(join(repoRoot, 'apps', id, file), 'utf8')))).join('\n');
    const { connect, run } = apps[id].computeServer;
    const names = [...`${connect} ${run}`.matchAll(/\*\*(.+?)\*\*/g)].map(match => match[1]);
    assert.ok(names.length >= 2, id);
    for (const name of names) assert.match(text, new RegExp(`[>'"]${name}\\s*[<'"]`), `${id}: no control is called ${name}`);
  }
});

test('a compute server entry names its container and leaves the bundled mark to the packager', () => {
  const server = { name: 'neurodesk-compute', documentation: 'https://github.com/neurodesk/webapps/', tool: 'demo' };
  const containers = [{ id: 'demo', dockerImage: 'vnmd/demo:1' }, { id: 'other', dockerImage: 'vnmd/other:1' }, { id: 'sif-only' }];
  const check = changes => validateComputeServer({ ...server, ...changes }, 'demo', containers);
  assert.doesNotThrow(() => check({}));
  assert.doesNotThrow(() => check({ tool: 'renamed', container: 'other' }));
  assert.throws(() => check({ tool: undefined }), /demo: a Docker compute server needs a tool/);
  for (const tool of [42, '   ']) assert.throws(() => check({ tool, container: 'other' }), /demo: compute server tool must be a non-empty string/);
  for (const changes of [{ tool: 'renamed' }, { container: 'sif-only' }]) assert.throws(() => check(changes), /demo: .*its container with a dockerImage/);
  assert.doesNotThrow(() => check({ tool: undefined, runner: 'slurm' }), 'a cluster server pulls no Docker image');
  for (const bundled of [true, false, 'false']) assert.throws(() => check({ bundled }), /demo: only the compute server packager sets bundled/);
  assert.throws(() => check({ connect: 'Open **Compute server.' }), /demo: compute server connect must be text/);
});

test('Cryo-EM separates the SSH, allocation, compute shell, tmux and server prompts', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const dom = new JSDOM('<html><body></body></html>', { url: 'https://microscopyapps.sciget.org/cryo-em/' });
  const dialog = openStandalone({ title: 'Cryo-EM', app: catalog.apps['cryo-em'], renderComputeServer }, dom.window.document);
  assert.doesNotMatch(dialog.root.textContent, /Standalone downloads have not been published/);
  const section = dialog.root.querySelector('#standalone-compute').parentElement;
  assert.match(section.textContent, /Slurm cluster/);
  assert.doesNotMatch(section.textContent, /docker|NeSVoR/i);
  for (const id of ['compute-fetch', 'compute-slurm-config', 'compute-check']) assert.equal(section.querySelector(`#${id}`), null, id);
  const command = id => section.querySelector(`#compute-${id}`).textContent;
  assert.equal(command('login'), 'ssh YOUR_ID@bunya.rcc.uq.edu.au');
  assert.match(command('allocate'), /^salloc .*--partition=general .*--account=a_YOUR_GROUP$/s);
  assert.match(command('shell'), /^srun .*--pty \/bin\/bash -l$/);
  assert.equal(command('tmux'), 'tmux new -s cryo-em');
  assert.equal(command('module'), 'module load apptainer');
  assert.match(command('check-host'), /apptainer --version/);
  assert.equal(command('start'), './neurodesk-compute cryo-em --data-dir ../data');
  assert.equal(command('unlock'), './neurodesk-compute unlock --data-dir ../data');
  assert.match(section.textContent, /onBunya/);
  assert.match(section.textContent, /Firefox inside the same desktop/);
  assert.match(section.textContent, /Pairing code.*Connect/);
  assert.match(section.querySelector('#compute-tunnel').textContent, /^ssh -N -L 8765:127\.0\.0\.1:8765 /);
  assert.match(section.textContent, /localhost:8765\/cryo-em\//);
  assert.match(section.textContent, /--allow-origin https:\/\/microscopyapps\.sciget\.org/);
  assert.match(section.textContent, /--cpu-partition NAME/);
  assert.match(section.textContent, /"userns": true/);
  const download = catalog.apps['cryo-em'].computeServer.download;
  assert.equal(section.querySelector('a[download]').href, download.url);
  assert.ok(command('extract').includes(`wget -O ${download.filename} '${download.url}'`));
  const folder = download.filename.replace(/\.tar\.gz$/, '');
  assert.equal(command('unpack'), `tar -xzf ${download.filename} &&\ncd ${folder}`);
  assert.ok(command('extract').endsWith(command('unpack')));
  assert.ok(command('resume').includes(`/scratch/user/$USER/cryo-em/${folder}`));
  dom.window.close();
});

test('Cryo-EM Standalone in an installed desktop suite replaces dead links with readable addresses', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const dom = new JSDOM('<html><body></body></html>', { url: 'http://127.0.0.1:41234/cryo-em/' });
  const dialog = openStandalone({ title: 'Cryo-EM', app: catalog.apps['cryo-em'], installed: true, renderComputeServer }, dom.window.document);
  const section = dialog.root.querySelector('#standalone-compute').parentElement;
  assert.match(section.textContent, /does not open links/i);
  assert.equal(section.querySelectorAll('a[href]').length, 0, 'installed desktop suite blocks external links');
  assert.match(section.textContent, /https:\/\/onbunya\.rcc\.uq\.edu\.au\//);
  assert.match(section.textContent, /https:\/\/github\.com\/UQ-RCC\/hpc-docs\/blob\/main\/guides\/Bunya-User-Guide\.md/);
  assert.ok(section.querySelector('#compute-extract').textContent.includes(catalog.apps['cryo-em'].computeServer.download.url));
  dom.window.close();
});

test('Bunya setup writes a usable Slurm profile for every RELION step and keeps user edits', async t => {
  const app = (await loadStandalone(await loadAppsRegistry())).apps['cryo-em'];
  // The copy served by the archive itself has no download link.
  delete app.computeServer.download;
  const dom = new JSDOM('<html><body></body></html>');
  const dialog = openStandalone({ title: 'Cryo-EM', app, renderComputeServer }, dom.window.document);
  assert.equal(dialog.root.querySelector('#compute-extract'), null);
  const setup = dialog.root.querySelector('#compute-bunya').textContent;
  dom.window.close();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cryo-em-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'server');
  await mkdir(cwd);
  const apptainer = join(cwd, 'apptainer');
  await writeFile(apptainer, '#!/bin/sh\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${cwd}${delimiter}${process.env.PATH}`, SLURM_JOB_ACCOUNT: 'a_lab' };
  // Pasting from the opening "if" must work without a separate preamble or data folder.
  assert.match(setup, /^if /);
  const run = () => execFileSync('bash', ['-c', setup], { cwd, env, encoding: 'utf8' });
  assert.match(run(), /\.\.\/data\/slurm\.json/);
  // The profile holds paths as bash writes them, which differs from Node on Windows.
  const shellRoot = execFileSync('bash', ['-c', 'pwd'], { cwd: root, encoding: 'utf8' }).trim();
  const path = join(root, 'data/slurm.json');
  const config = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(config.apptainer, `${shellRoot}/server/apptainer`);
  assert.equal(config.scratch, '$TMPDIR', 'expand scratch in each batch job');
  const image = app.containers.find(container => container.id === 'relion').apptainerUrl.split('/').at(-1);
  assert.equal(config.image.path, `${shellRoot}/data/images/relion/${image}`);
  assert.equal(config.profiles.cpu.account, 'a_lab');
  assert.equal(config.profiles.cpu.partition, 'general');
  assert.equal(config.profiles.gpu.account, 'a_lab');
  assert.equal(config.profiles.gpu.partition, 'gpu_cuda');
  assert.equal(config.profiles.gpu.qos, 'gpu');
  assert.equal(config.profiles.gpu.gres, 'gpu:a100:1');
  const { commands } = JSON.parse(await readFile(join(repoRoot, 'packages/cryo-em/src/commands.json'), 'utf8'));
  for (const [name, { launch }] of Object.entries(commands)) {
    assert.equal(config.defaults[name], launch.gpu ? 'gpu' : 'cpu', name);
  }
  await writeFile(path, 'custom configuration');
  delete env.SLURM_JOB_ACCOUNT;
  run();
  assert.equal(await readFile(path, 'utf8'), 'custom configuration');
});

test('compute server setup does not fabricate an unpublished backend download', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const dom = new JSDOM('<html><body></body></html>');
  const app = structuredClone(catalog.apps.nesvor);
  app.computeServer.download = null;
  const dialog = openStandalone({ title: 'NeSVoR', app, renderComputeServer }, dom.window.document);
  const section = dialog.root.querySelector('#standalone-compute').parentElement;
  assert.match(section.textContent, /released server download is not available/);
  assert.equal(section.querySelector('a[download]'), null);
  dom.window.close();
});

test('histo2mri Standalone shows Docker compute server (optional GPU) and histo2mri container', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const dom = new JSDOM('<html><body></body></html>', { url: 'https://preview.example/histo2mri/' });
  const dialog = openStandalone({ title: 'Histology to MRI', app: catalog.apps['histo2mri'], renderComputeServer }, dom.window.document);
  const headings = [...dialog.root.querySelectorAll('section > h3')].map(node => node.textContent);
  assert.deepEqual(headings, ['Compute server · Linux with Docker (optional NVIDIA GPU)', 'Neurodesk containers']);
  const compute = dialog.root.querySelector('#standalone-compute').parentElement;
  assert.doesNotMatch(compute.textContent, /NeSVoR/i);
  assert.doesNotMatch(dialog.root.textContent, DIALOG_FORBIDDEN);
  assert.equal(compute.querySelector('#compute-doctor').textContent, './neurodesk-compute doctor');
  assert.equal(compute.querySelector('#compute-pull').textContent, 'docker pull vnmd/histo2mri_0.2.0:20261228');
  assert.equal(compute.querySelector('#compute-start').textContent, "./start.sh --runner docker --allow-origin 'https://preview.example'");
  assert.match(compute.textContent, /Turing generation \(2018\) or newer with driver 525\.60\.13 or newer \(tested with 535; Blackwell cards such as the RTX 50 series need 570\.26 or newer\)/);
  assert.match(compute.textContent, /Run on compute server/);
  const containers = dialog.root.querySelector('#standalone-neurodesk').parentElement;
  assert.match(containers.textContent, /docker pull vnmd\/histo2mri_0\.2\.0:20261228/);
  assert.match(containers.textContent, /curl -fLO https:\/\/neurocontainers\.neurodesk\.workers\.dev\/histo2mri_0\.2\.0_20261228\.simg/);
  dom.window.close();
});

test('deployed standalone smoke expects the same compute-server heading that openStandalone renders', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const dom = new JSDOM('<html><body></body></html>');
  const cases = [
    ...Object.entries(catalog.apps)
      .filter(([, app]) => app.computeServer)
      .map(([id, app]) => [id, app]),
    ['docker-cpu', {
      downloads: [],
      containers: [{ id: 'demo', label: 'Demo', dockerImage: 'vnmd/demo:1', url: 'https://hub.docker.com/r/vnmd/demo' }],
      computeServer: {
        name: 'neurodesk-compute',
        documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server',
        tool: 'demo',
        gpu: 'none',
      },
    }],
  ];
  for (const [label, app] of cases) {
    const dialog = openStandalone({ title: label, app, scanners: catalog.scanners, renderComputeServer }, dom.window.document);
    assert.equal(dialog.root.querySelector('#standalone-compute')?.textContent, expectedComputeServerHeading(app.computeServer), label);
    dialog.root.remove();
  }
  dom.window.close();
});

test('stageStandaloneAssets copies compute shell modules only when remoteCompute or appId needs them', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'standalone-stage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plain = join(dir, 'plain');
  const remote = join(dir, 'remote');
  const pacsApp = join(dir, 'pacs');
  const plainApp = join(dir, 'plain-app');
  await stageStandaloneAssets(plain, { remoteCompute: false });
  await stageStandaloneAssets(remote, { remoteCompute: true });
  await stageStandaloneAssets(pacsApp, { appId: 'brain-extraction' });
  await stageStandaloneAssets(plainApp, { appId: 'niimath' });
  for (const module of COMPUTE_SHELL_COMPONENTS) {
    assert.equal(existsSync(join(plain, 'shell-adapters/components', module)), false, `${module} must be omitted for non-compute apps`);
    assert.equal(existsSync(join(remote, 'shell-adapters/components', module)), true, `${module} must be staged for remote_compute apps`);
    assert.equal(existsSync(join(pacsApp, 'shell-adapters/components', module)), true, `${module} must be staged for PACS gateway apps`);
    assert.equal(existsSync(join(plainApp, 'shell-adapters/components', module)), false, `${module} must be omitted for browser-only apps without PACS`);
  }
});

test('validatePacsGateway checks metadata, outputFamilies and release downloads without requiring remote_compute', async () => {
  const registry = await loadAppsRegistry();
  const catalog = await loadStandalone(registry);
  for (const id of ['brain-extraction', 'easy-mp2rage']) {
    const regEntry = registry.apps.find(app => app.id === id);
    assert.equal(Boolean(regEntry.remote_compute), false, `${id} must remain browser-only in apps.yml`);
    assert.equal(catalog.apps[id].computeServer, undefined, `${id} must not set computeServer`);
    assert.ok(catalog.apps[id].pacsGateway, `${id} must declare pacsGateway`);
    assert.equal(catalog.apps[id].pacsGateway.download.url, catalog.apps.nesvor.computeServer.download.url, `${id} shares the published neurodesk-compute archive`);
  }
  const base = {
    name: 'neurodesk-compute',
    documentation: 'https://github.com/neurodesk/webapps/tree/main/exes/compute-server',
    outputFamilies: ['derivedMR'],
  };
  assert.doesNotThrow(() => validatePacsGateway(base, 'demo'));
  assert.throws(() => validatePacsGateway({ ...base, name: 'other' }, 'demo'), /invalid PACS gateway metadata/);
  assert.throws(() => validatePacsGateway({ ...base, documentation: 'https://example.org/docs' }, 'demo'), /invalid PACS gateway metadata/);
  assert.throws(() => validatePacsGateway({ ...base, bundled: true }, 'demo'), /cannot set bundled/);
  assert.throws(() => validatePacsGateway({ ...base, outputFamilies: [] }, 'demo'), /outputFamilies/);
  assert.throws(() => validatePacsGateway({ ...base, outputFamilies: ['seg', 'seg'] }, 'demo'), /outputFamilies/);
  assert.throws(() => validatePacsGateway({ ...base, outputFamilies: ['unknown'] }, 'demo'), /outputFamilies/);
  assert.throws(() => validatePacsGateway({ ...base, outputFamilies: ['derivedMR', 'seg'] }, 'demo'), /cannot mix derivedMR with seg\/sr/);
  assert.throws(() => validatePacsGateway({
    ...base,
    download: { filename: 'bad.zip', bytes: 10, sha256: 'a'.repeat(64), url: 'https://github.com/neurodesk/webapps/releases/download/x/bad.zip' },
  }, 'demo'), /requires a safe filename/);
  assert.throws(() => validatePacsGateway({
    ...base,
    download: { filename: 'ok.tar.gz', bytes: 10, sha256: 'a'.repeat(64), url: 'https://example.org/ok.tar.gz' },
  }, 'demo'), /verified release catalog/);
  const goodDownload = catalog.apps['easy-mp2rage'].pacsGateway.download;
  assert.throws(() => validatePacsGateway({
    ...base,
    download: { ...goodDownload, version: '0.9.20261230' },
  }, 'demo'), /version, filename, url and checksumUrl must match/);
  assert.throws(() => validatePacsGateway({
    ...base,
    download: { ...goodDownload, checksumUrl: 'https://github.com/neurodesk/webapps/releases/download/neurodesk-compute-v0.8.20261229/wrong.sha256' },
  }, 'demo'), /version, filename, url and checksumUrl must match/);
  const broken = structuredClone(catalog);
  broken.apps['easy-mp2rage'].pacsGateway.outputFamilies = ['invalid'];
  assert.throws(() => validateStandalone(broken, registry), /easy-mp2rage: PACS gateway outputFamilies/);
  const bothEntries = structuredClone(catalog);
  bothEntries.apps.nesvor.pacsGateway = structuredClone(catalog.apps['easy-mp2rage'].pacsGateway);
  assert.throws(() => validateStandalone(bothEntries, registry), /nesvor: cannot declare both computeServer and pacsGateway/);
});

test('PACS gateway setup dialogs explain read-only setup, grant lifecycle, app-specific store return and limits', async () => {
  const registry = await loadAppsRegistry();
  const catalog = await loadStandalone(registry);
  for (const [id, title, expectedStore] of [
    ['easy-mp2rage', 'Easy MP2RAGE T1 Map', { family: 'derivedMR', sop: '1.2.840.10008.5.1.4.1.1.4', button: 'Review & send to PACS', role: /UNI.*SA2RAGE.*B1 map.*INV2/ }],
    ['brain-extraction', 'Brain extraction', { family: 'seg,sr', sop: '1.2.840.10008.5.1.4.1.1.66.4', button: 'Review & send SEG to PACS', role: /one 3D MR image/ }],
  ]) {
    const app = catalog.apps[id];
    const dom = new JSDOM('<html><body></body></html>', { url: `https://preview.example/${id}/` });
    assert.throws(() => openStandalone({ title, app }, dom.window.document), /Compute server renderer is required/);
    const dialog = openStandalone({ title, app, scanners: catalog.scanners, renderComputeServer }, dom.window.document);
    assert.doesNotMatch(dialog.root.textContent, DIALOG_FORBIDDEN, id);
    const headings = [...dialog.root.querySelectorAll('section > h3')].map(node => node.textContent);
    assert.equal(headings.at(-1), 'PACS archive', `${id}: PACS archive comes last after command line / scanner options`);
    assert.notEqual(headings[0], 'PACS archive', `${id}: top-bar Standalone opens on command line / scanner options first`);
    const section = dialog.root.querySelector('#standalone-pacs').parentElement;
    const text = section.textContent;
    // Says once that the PACS gateway is part of the Neurodesk compute server, then uses one name; no repeated Linux x86-64 requirement in prose.
    assert.equal(text.match(/compute server/gi)?.length, 1, `${id}: should mention compute server only once`);
    const proseWithoutDownloadLink = text.replace(section.querySelector('a[download]').textContent, '');
    assert.equal(proseWithoutDownloadLink.match(/Linux x86-64/g)?.length, 1, `${id}: should mention Linux x86-64 only once in prose`);
    assert.match(text, /DICOMweb.*QIDO-RS.*WADO-RS.*STOW-RS/s, id);
    assert.match(text, /No GPU, Docker, or container image is needed/, id);
    assert.match(text, /PACS administrator.*test data, not patient data/s, id);
    assert.equal(section.querySelector('a[download]').href, app.pacsGateway.download.url, id);
    assert.ok(section.querySelector('#pacs-extract').textContent.startsWith(`curl -fLO '${app.pacsGateway.download.url}'\ntar -xzf `), id);
    // Private pacs.json file created 0600 with no-clobber (set -C), read-only archive access, editor credentials, and clinical storage note.
    assert.match(text, /paste this command unchanged to create a private pacs\.json file.*refusing to overwrite.*read-only archive access.*open pacs\.json in an editor.*shell history/s, id);
    assert.match(text, /keeps queries, patient metadata and retrieved images in \.\/pacs-data.*Protect \.\/pacs-data as clinical storage even when read-only/s, id);
    const configCmd = section.querySelector('#pacs-config').textContent;
    assert.match(configCmd, /^\(umask 077 && set -C && cat > pacs\.json <<'EOF'\n/, id);
    assert.doesNotMatch(configCmd, /chmod 600/, `${id}: create private from start instead of chmod afterwards`);
    const jsonMatch = /cat > pacs\.json <<'EOF'\n([\s\S]+?)\nEOF/.exec(configCmd);
    assert.ok(jsonMatch, `${id}: copyable pacs.json heredoc`);
    const parsedConfig = JSON.parse(jsonMatch[1]);
    assert.deepEqual(parsedConfig.nodes[0].operations, ['search', 'retrieve'], id);
    assert.equal(parsedConfig.cleanup.allowProtectedDeliveryRecords, false, id);
    assert.equal(parsedConfig.nodes[0].adapter.stowUrl, '', id);
    // Network exposure and accurate normal vs strict origin rules, certificate choice, origin allowlist, hidden pairing code, fingerprint.
    assert.match(text, /all network interfaces \(0\.0\.0\.0:8765\).*--listen 127\.0\.0\.1:8765/s, id);
    assert.match(text, /Normal mode accepts the built-in Neurodesk origins, pages from this computer, the PACS gateway’s own page, and any --allow-origin entries\./, id);
    assert.match(text, /Strict mode \(--strict-origins\) accepts only --allow-origin entries and the PACS gateway’s own page; use --strict-origins only when the webapp’s origin is known and listed with --allow-origin\./, id);
    assert.equal(section.querySelector('#pacs-start').textContent, "./start.sh --runner simulate --data-dir ./pacs-data --pacs-config ./pacs.json --allow-origin 'https://preview.example'", id);
    assert.match(section.querySelector('#pacs-tls').textContent, /--tls-cert \/path\/to\/cert\.pem --tls-key \/path\/to\/key\.pem$/, id);
    assert.match(text, /redirected output hides the pairing code.*\/pacs-data\/token/s, id);
    assert.equal(section.querySelector('#pacs-fingerprint').textContent, 'openssl x509 -noout -fingerprint -sha256 -in ./pacs-data/cert.pem', id);
    assert.match(text, /If you blocked local network access.*Local network.*Firefox/s, id);
    // Owner ID comes from the PACS panel (no owners.json / sessions.json inspection), read-only grant, grant replacement warning, roles, and accurate lifecycle.
    assert.doesNotMatch(text, /owners\.json|sessions\.json/, `${id}: guide gets owner ID from the panel, not server session files`);
    assert.match(text, /Copy the Owner ID shown in the panel.*approved channel.*gives no archive access by itself/s, id);
    assert.match(text, /even from another issuer.*--study-uid.*Each pacs grant replaces the owner’s entire grant for that node \(it does not add to it\), so always repeat every patient ID, study UID and modality that should stay allowed\..*sensitive identifiers, including in shell history/s, id);
    const grantCmd = section.querySelector('#pacs-grant').textContent;
    assert.match(grantCmd, /--operations search,retrieve/, id);
    assert.doesNotMatch(grantCmd, /\bstore\b/, `${id}: default grant must be read-only`);
    assert.match(text, /Refresh permissions/, id);
    assert.match(text, expectedStore.role, id);
    assert.match(text, /Closing the tab clears the browser’s credential.*PACS gateway keeps the credential and grant.*Only a successful Disconnect revokes/s, id);
    assert.match(section.querySelector('#pacs-revoke').textContent, /\.\/neurodesk-compute pacs revoke-owner/, id);
    // Collapsed optional sections: send back (keeps --study-uid, links README for authorize-revision), DIMSE + DICOM limits, troubleshooting.
    const disclosures = [...section.querySelectorAll('details')];
    assert.ok(disclosures.every(d => !d.open), `${id}: optional disclosures start collapsed`);
    const storeDisclosure = disclosures.find(d => /send .* back to PACS/i.test(d.querySelector('summary').textContent));
    assert.ok(storeDisclosure, `${id}: collapsed send-back section`);
    assert.match(storeDisclosure.textContent, /Qualify the destination archive and clinical viewer/, id);
    assert.ok(storeDisclosure.querySelector('a[href*="pacs-destination-qualification.md"]'), id);
    assert.match(storeDisclosure.textContent, /bump profileRevision.*destinationIdentity unchanged only if it is the same archive/s, id);
    assert.match(storeDisclosure.textContent, /Existing grants stay attached.*reloads pacs\.json on pacs grant or an authenticated permission refresh.*invalid edit leaves the last valid configuration active/s, id);
    assert.equal(storeDisclosure.querySelector('#pacs-authorize-revision'), null, `${id}: authorize-revision command lives in README, not in-app guide`);
    assert.ok(storeDisclosure.querySelector('a[href*="#optional-send-results-back-to-pacs"]'), `${id}: links to README delivery-recovery section`);
    assert.match(storeDisclosure.querySelector('#pacs-store-config').textContent, /"profileRevision": "r2"/, id);
    assert.match(storeDisclosure.querySelector('#pacs-store-config').textContent, new RegExp(expectedStore.sop.replaceAll('.', '\\.')), id);
    const storeGrant = storeDisclosure.querySelector('#pacs-store-grant').textContent;
    assert.match(storeGrant, /--study-uid STUDY_INSTANCE_UID/, `${id}: store grant example preserves --study-uid restriction`);
    assert.match(storeGrant, new RegExp(`--output-families ${expectedStore.family}`), id);
    assert.match(storeDisclosure.textContent, new RegExp(expectedStore.button), id);
    const dimseDisclosure = disclosures.find(d => /DIMSE/.test(d.querySelector('summary').textContent));
    assert.ok(dimseDisclosure, `${id}: collapsed DIMSE & limits section`);
    assert.match(dimseDisclosure.textContent, /dedicated, disposable Orthanc receiver.*Never point the orthanc adapter at an archive/s, id);
    assert.match(dimseDisclosure.textContent, /classic single-frame MR.*uncompressed little-endian.*Enhanced multiframe/s, id);
    const troubleDisclosure = disclosures.find(d => /If search finds nothing or access is refused/.test(d.querySelector('summary').textContent));
    assert.ok(troubleDisclosure, `${id}: troubleshooting disclosure`);
    assert.match(troubleDisclosure.textContent, /If refresh reports that the pairing is no longer valid, enter the pairing code, select Connect, and get a grant for the new Owner ID\./, id);
    assert.doesNotMatch(troubleDisclosure.textContent, /If refresh reports that the pairing is no longer valid, select Disconnect/, id);
    dom.window.close();

    // Installed desktop variant omits self-signed cert steps, warns against --strict-origins, and documents NEURODESK_COMPUTE_ORIGINS.
    const desktopDom = new JSDOM('<html><body></body></html>', { url: `http://127.0.0.1:41234/${id}/` });
    const desktopDialog = openStandalone({ title, app, installed: true, renderComputeServer }, desktopDom.window.document);
    const desktopSection = desktopDialog.root.querySelector('#standalone-pacs').parentElement;
    assert.equal(desktopSection.querySelector('#pacs-start'), null, id);
    assert.equal(desktopSection.querySelector('#pacs-fingerprint'), null, id);
    assert.match(desktopSection.textContent, /do not use --strict-origins with this installed application, because its local page uses a changing port/i, id);
    assert.match(desktopSection.querySelector('#pacs-origins').textContent, /^export NEURODESK_COMPUTE_ORIGINS=https:/, id);
    assert.match(desktopSection.querySelector('#pacs-origins-windows').textContent, /^\$env:NEURODESK_COMPUTE_ORIGINS = 'https:/, id);
    desktopDom.window.close();

    // Opening Standalone at a target section scrolls it into view, focuses its heading, and returns focus on close.
    const navDom = new JSDOM('<html><body><button id="opener" type="button">Set up PACS gateway</button></body></html>', { url: `https://preview.example/${id}/` });
    const navDoc = navDom.window.document;
    const opener = navDoc.getElementById('opener');
    let scrolledTarget = null;
    navDom.window.Element.prototype.scrollIntoView = function scrollIntoView(opts) {
      scrolledTarget = { node: this, opts };
    };
    opener.focus();
    const targeted = openStandalone({
      title,
      app,
      scanners: catalog.scanners,
      renderComputeServer,
      section: 'standalone-pacs',
      returnFocus: opener,
    }, navDoc);
    const pacsHeading = targeted.root.querySelector('#standalone-pacs');
    assert.equal(scrolledTarget?.node, pacsHeading.closest('.nd-dialog-section'), `${id}: scrolls target section into view`);
    assert.equal(scrolledTarget?.opts?.block, 'start', id);
    assert.equal(navDoc.activeElement, pacsHeading, `${id}: focuses target section heading`);
    assert.equal(pacsHeading.getAttribute('tabindex'), '-1', id);
    targeted.root.dispatchEvent(new navDom.window.Event('close'));
    assert.equal(navDoc.activeElement, opener, `${id}: returns focus to opener on close`);
    navDom.window.close();
  }
});

test('portable command-line rows show extraction and the release spec run command', async () => {
  const spec = JSON.parse(await readFile(new URL('../packages/topofit/release.json', import.meta.url), 'utf8'));
  const version = '0.13.20261006';
  const archive = platform => `topofit-${version}-${platform}.${spec.targets[platform].archive}`;
  assert.equal(portableCommand(spec, 'linux-x64', archive('linux-x64')), `tar -xzf topofit-${version}-linux-x64.tar.gz\n./topofit-${version}-linux-x64/topofit input.nii.gz results`);
  assert.equal(portableCommand(spec, 'windows-x64', archive('windows-x64')), `Expand-Archive -Path .\\topofit-${version}-windows-x64.zip -DestinationPath .\n.\\topofit-${version}-windows-x64\\topofit.exe input.nii.gz results`);
  assert.equal(portableCommand(spec, 'macos-arm64', archive('macos-arm64')), `sudo installer -pkg topofit-${version}-macos-arm64.pkg -target /\ntopofit self-check\ntopofit input.nii.gz results`);
  assert.throws(() => portableCommand(spec, 'linux-arm64', 'topofit.tar.gz'), /not a release target/);
  assert.equal(releasePlatform(spec, archive('macos-arm64')), 'macos-arm64');
  assert.equal(releasePlatform(spec, `topofit-${version}-macos-arm64-adhoc.pkg`), null);
  assert.equal(releasePlatform(spec, `topofit-${version}-macos-arm64.tar.gz`), null);
  assert.equal(releasePlatform(spec, `${archive('macos-arm64')}.validation.txt`), null);
  assert.equal(releasePlatform(null, 'synthsr-0.3.20260910-macos-arm64.pkg'), 'macos-arm64');
  const downloads = Object.keys(spec.targets).map(platform => ({
    kind: 'cli', platform, version, bytes: 91534072, modelsIncluded: true, sha256: 'a'.repeat(64),
    url: `https://github.com/neurodesk/webapps/releases/download/topofit-v${version}/${archive(platform)}`,
    command: portableCommand(spec, platform, archive(platform)),
  }));
  const dom = new JSDOM('<html><body></body></html>');
  const dialog = openStandalone({ title: 'TopoFit', app: { downloads, containers: [] } }, dom.window.document);
  const section = dialog.root.querySelector('section[aria-labelledby="standalone-downloads"]');
  assert.match(section.textContent, /Models are included\./);
  assert.doesNotMatch(section.textContent, /Models download when first used/);
  assert.deepEqual([...section.querySelectorAll('h4')].map(node => node.textContent), [
    'TopoFit command line · Linux · x64 · 92 MB',
    'TopoFit command line · Windows · x64 · 92 MB',
    'TopoFit command line · macOS · Apple silicon · 92 MB',
  ]);
  assert.deepEqual([...section.querySelectorAll('summary')].map(node => node.textContent), ['Extract and run', 'Extract and run', 'Install and run']);
  assert.ok([...section.querySelectorAll('details')].every(node => !node.open));
  assert.match(section.textContent, new RegExp(`\\./topofit-${version}-linux-x64/topofit input\\.nii\\.gz results`));
  assert.doesNotMatch(section.textContent, /sha256|shasum|xattr|quarantine/i);
  const lines = [...section.querySelectorAll('pre, code')].flatMap(node => node.textContent.split('\n'));
  assert.ok(lines.includes(`sudo installer -pkg topofit-${version}-macos-arm64.pkg -target /`));
  assert.ok(lines.every(line => line.length <= 90), 'visible commands stay within 90 characters');
  dom.window.close();
});

// Never guess URLs: a command-line download is either imported from a webapps release or is exactly the
// external release its release.json pins.
test('external command lines are the pinned release assets, linked with their prerequisite and source', async () => {
  const catalog = await loadStandalone(await loadAppsRegistry());
  const natives = nativeReleases(await portableSpecs());
  for (const [id, app] of Object.entries(catalog.apps)) {
    const external = natives.get(id)?.find(source => source.external);
    if (external) {
      assert.deepEqual({ downloads: app.downloads, commandLine: app.commandLine }, externalCatalog(external.spec), `${id}: regenerate its catalog entry from ${external.packageDir}/release.json`);
      continue;
    }
    assert.equal(app.commandLine, undefined, id);
    for (const download of app.downloads) assert.match(download.url, /^https:\/\/github\.com\/neurodesk\/webapps\/releases\/download\//, id);
  }
  const reproin = natives.get('reproin');
  assert.deepEqual(reproin.map(source => [source.external, source.workflow]), [[true, null]], 'reproin is built by reproin-rs, never by a webapps workflow');
  const dom = new JSDOM('<html><body></body></html>');
  const dialog = openStandalone({ title: 'ReproIn', app: catalog.apps.reproin }, dom.window.document);
  const section = dialog.root.querySelector('section[aria-labelledby="standalone-downloads"]');
  const links = [...section.querySelectorAll('a')].map(node => node.href);
  assert.deepEqual(links, [
    'https://github.com/rordenlab/reproin-rs/releases/tag/v0.1.20261030',
    'https://github.com/rordenlab/reproin-rs',
    ...catalog.apps.reproin.downloads.map(download => download.url),
  ]);
  assert.deepEqual([...section.querySelectorAll('h4')].map(node => node.textContent.replace(/ · \d+ MB$/, '')), [
    'ReproIn command line · Linux · x64',
    'ReproIn command line · macOS · Apple silicon',
    'ReproIn command line · macOS · Intel',
    'ReproIn command line · Windows · x64',
  ]);
  assert.match(section.textContent, /dcm2niix v1\.0\.20261011 or later/);
  assert.doesNotMatch(section.textContent, /Models/);
  assert.match(section.textContent, /xattr -dr com\.apple\.quarantine reproinx-0\.1\.20261030-macos-arm64\n\.\/reproinx-0\.1\.20261030-macos-arm64\/reproinx dicom_dir bids_dir/);
  assert.match(section.textContent, /\.\\reproinx-0\.1\.20261030-windows-x64\\reproinx\.exe dicom_dir bids_dir/);
  dom.window.close();
});

test('model-free portable command lines omit the model note while on-demand and bundled CLIs keep theirs', async () => {
  const registry = await loadAppsRegistry();
  const catalog = await loadStandalone(registry);
  const sources = JSON.parse(await readFile(new URL('../registry/offline-assets.sources.json', import.meta.url), 'utf8'));
  const specs = await portableSpecs();
  for (const [app, { spec }] of specs) {
    if (spec.tag) continue;
    assert.ok(spec.usesModels === undefined || typeof spec.usesModels === 'boolean', `${app}: usesModels must be boolean when present`);
    const hasModels = (sources.apps[app] ?? []).some(entry => entry.kind === 'model') || existsSync(join(repoRoot, 'models', `${app}.manifest.json`));
    if (spec.usesModels === false) {
      assert.equal(spec.bundleModels, false, `${app}: usesModels: false requires bundleModels: false`);
      assert.equal(hasModels, false, `${app}: usesModels: false cannot declare offline models or a model manifest`);
      for (const download of catalog.apps[app].downloads) {
        assert.equal(download.modelsIncluded, undefined, `${app}: model-free CLI downloads must omit modelsIncluded`);
      }
    } else if (spec.bundleModels === false) {
      assert.equal(hasModels, true, `${app}: bundleModels: false without usesModels: false is reserved for tools that download models on first use`);
      for (const download of catalog.apps[app].downloads) {
        assert.equal(download.modelsIncluded, false, `${app}: on-demand model CLI downloads must record modelsIncluded: false`);
      }
    }
  }
  const dom = new JSDOM('<html><body></body></html>');
  try {
    const noteOf = (title, app) => {
      const dialog = openStandalone({ title, app }, dom.window.document);
      const text = dialog.root.querySelector('section[aria-labelledby="standalone-downloads"] > p').textContent;
      dialog.root.remove();
      return text;
    };
    assert.equal(noteOf('TopoFit', catalog.apps.topofit), 'Download the archive for your platform. Models are included.');
    assert.equal(noteOf('QSMbly', catalog.apps.qsmbly), 'Download the archive for your platform. Models download when first used.');
    assert.equal(noteOf('Calcium imaging', catalog.apps['calcium-imaging']), 'Download the archive for your platform.');
    // Mixed downloads stay conservative and never promise bundled models unless every platform includes them.
    const base = { kind: 'cli', platform: 'linux-x64', version: '0.1.20261214', url: 'https://github.com/neurodesk/webapps/releases/download/demo-v0.1.20261214/demo.tar.gz' };
    assert.equal(
      noteOf('Mixed', { downloads: [{ ...base, modelsIncluded: true }, { ...base, platform: 'windows-x64' }], containers: [] }),
      'Download the archive for your platform. Models download when first used.',
    );
  } finally {
    dom.window.close();
  }
});

// REPROIN_RELEASE_DIR: a folder holding the downloaded release assets, to check the pins offline.
test('local copies of the external release match their pins and layout', { skip: !process.env.REPROIN_RELEASE_DIR && 'set REPROIN_RELEASE_DIR' }, async () => {
  const [{ spec }] = nativeReleases(await portableSpecs()).get('reproin');
  for (const target of Object.values(spec.targets)) {
    const path = join(process.env.REPROIN_RELEASE_DIR, target.asset);
    const bytes = await readFile(path);
    assert.equal(bytes.length, target.bytes, target.asset);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), target.sha256, target.asset);
    // GNU tar on Linux cannot list the Windows ZIP. Windows and macOS ship bsdtar.
    const zip = target.archive === 'zip' && process.platform === 'linux';
    const entries = execFileSync(zip ? 'unzip' : 'tar', [zip ? '-Z1' : '-tf', path], { encoding: 'utf8' }).split(/\r?\n/);
    assert.ok(entries.includes(`${target.asset.replace(/\.(?:zip|tar\.gz)$/, '')}/${target.executable}`), target.asset);
  }
});
