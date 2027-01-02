#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { isEntrypoint, launchChromium } from '../test-utils/browser-launch.mjs';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { requireChecked, smokeApps } from '../scripts/lib/smoke-apps.mjs';
import { exampleCachePath } from '../scripts/lib/example-asset-cache.mjs';
import { analysisApps } from '../test-utils/analysis-workflows.mjs';
import {
  buildCohortMiniOmopZip,
  buildMiniAresZip,
  buildMiniFhirNdjson,
  buildMiniOmopZip,
  buildMiniStrategusJson,
  buildMiniSyntheticPairZip,
} from '../test-utils/omop-workflow.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { openMobileZarro } from '../test-utils/mobile-imaging.mjs';
import { dicomSeries } from '../test-utils/dicom-fixture.mjs';
import { syntheticNifti } from '../test-utils/nifti-fixture.mjs';
import { bidsTree, dropFolder } from '../test-utils/bids-folder-drop.mjs';
import { imagejDescription, writeTiffStack } from '../packages/components/src/file-io/tiff.js';
import { syntheticImage } from '../apps/spot-detection/src/synthetic.js';
import { writeTiffStack as writeSpotTiff } from '../apps/spot-detection/test/tiff-fixture.mjs';
import { syntheticMosaic } from '../apps/stitching/test/synthetic.js';
import { encodeTiff } from '../packages/components/test/fixtures/tiff-writer.mjs';
import { selectExample } from '../test-utils/load-example.mjs';

function nifti(name, value = 20) {
  return {
    name,
    mimeType: 'application/octet-stream',
    buffer: syntheticNifti({ dims: [16, 16, 16], spacing: [1, 1, 1], datatype: 'uint8', value: () => value, gzip: false }),
  };
}
// A 16^3 float32 DWI of 13 volumes with its bval and bvec: one b0, then the same six unit
// directions at b = 1000 and 2000, the smallest table noddi fits both a tensor and NODDI to.
function dwiSeries(stem = 'interface-dwi') {
  const directions = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [Math.SQRT1_2, Math.SQRT1_2, 0], [Math.SQRT1_2, 0, Math.SQRT1_2], [0, Math.SQRT1_2, Math.SQRT1_2]];
  const bvals = [0, ...directions.map(() => 1000), ...directions.map(() => 2000)];
  const bvecs = [[0, 0, 0], ...directions, ...directions];
  const buffer = syntheticNifti({
    dims: [16, 16, 16, bvals.length],
    spacing: [1, 1, 1],
    value: (_i, _x, _y, _z, volume) => (bvals[volume] ? 400 : 1000),
    gzip: false,
  });
  return [
    { name: `${stem}.nii`, mimeType: 'application/octet-stream', buffer },
    { name: `${stem}.bval`, mimeType: 'text/plain', buffer: Buffer.from(`${bvals.join(' ')}\n`) },
    { name: `${stem}.bvec`, mimeType: 'text/plain', buffer: Buffer.from(`${[0, 1, 2].map(axis => bvecs.map(g => g[axis]).join(' ')).join('\n')}\n`) },
  ];
}
// A BIDS folder with two runs gives a run selector; the run chosen after loading must survive
// closing and opening the input section.
async function checkBidsRun(page) {
  await expect(page.locator('#runSelect')).toBeHidden();
  await dropFolder(page, bidsTree(dwiSeries('sub-01_dwi')));
  await expect(page.locator('#fileInfo')).toContainText('sub-01_run-1_dwi.nii');
  await page.locator('#runSelect').selectOption({ label: 'sub-01_run-2_dwi' });
  await expect(page.locator('#fileInfo')).toContainText('sub-01_run-2_dwi.nii');
  const input = page.locator('#inputSection > summary');
  await input.tap();
  await expect(page.locator('#runSelect')).toBeHidden();
  await input.tap();
  await expect(page.locator('#runSelect')).toHaveValue('1');
}
// A 32 × 24 uint16 movie of 30 frames at 10 Hz with one blinking blob, as an ImageJ TIFF.
function calciumMovie(name) {
  const width = 32;
  const height = 24;
  const frames = 30;
  const data = new Uint16Array(frames * width * height);
  for (let f = 0; f < frames; f++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const blob = Math.exp(-((y - 12) ** 2 + (x - 16) ** 2) / 8) * (f % 10 < 3 ? 400 : 100);
        data[(f * height + y) * width + x] = Math.round(200 + blob + ((f * 31 + y * 7 + x * 13) % 17));
      }
    }
  }
  const description = imagejDescription({ frames, frameInterval: 0.1 });
  return { name, mimeType: 'image/tiff', buffer: Buffer.from(writeTiffStack({ width, height, data, description })) };
}
// A 2 × 1 mosaic of 128 × 96 uint16 tiles with 25 % overlap, as two TIFF files.
function stitchingTiles() {
  const { tiles } = syntheticMosaic({ columns: 2, rows: 1, shape: [128, 96], overlap: 0.25, jitter: 3 });
  return tiles.map((tile, k) => ({
    name: `interface_tile_${k + 1}.tif`,
    mimeType: 'image/tiff',
    buffer: Buffer.from(writeTiffStack({ width: 128, height: 96, data: Uint16Array.from(tile.data, (v) => Math.round(v * 20)) })),
  }));
}
// A 48 × 36 uint16 field image with an off-centre illumination peak, as a baseline TIFF.
function fieldImage(name) {
  const width = 48;
  const height = 36;
  const data = new Uint16Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = Math.round(500 + 2000 * Math.exp(-((x - 28) ** 2 + (y - 15) ** 2) / 800));
  }
  return { name, mimeType: 'image/tiff', buffer: Buffer.from(writeTiffStack({ width, height, data })) };
}
async function openInformation(page, name) {
  const bar = page.locator('.nd-app-bar:visible');
  await bar.getByRole('button', { name: 'Menu', exact: true }).tap();
  await bar.getByRole('button', { name, exact: true }).tap();
}

export async function runInterfaceWorkflows({ origin, browser, smokeAppsEnv = process.env.SMOKE_APPS } = {}) {
  const apps = (await loadAppsRegistry()).apps;
  const selection = smokeApps(apps, smokeAppsEnv);
  const ownedSite = origin ? null : await serveSite(join(repoRoot, 'dist'));
  const siteOrigin = origin ?? ownedSite.origin;
  const ownedBrowser = browser ? null : await launchChromium({ webgl: true });
  const activeBrowser = browser ?? ownedBrowser;
  const failures = [];
  let checked = 0;

  async function check(id, workflow) {
    const app = apps.find(app => app.id === id);
    if (!app) throw new Error(`Unknown app ${id}`);
    if (!selection.apps.includes(app)) return;
    checked += 1;
    const page = await activeBrowser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      // SimCortex's cancellation test intercepts the example download.
      // Prevent service workers from bypassing Playwright request routing.
      ...(id === 'simcortex' ? { serviceWorkers: 'block' } : {}),
    });
    page.setDefaultTimeout(20000);
    try {
      await page.goto(`${siteOrigin}/${app.path}/`, { waitUntil: 'domcontentloaded' });
      const workspace = page.getByRole('link', { name: 'Open Workspace', exact: true });
      if (await workspace.isVisible()) await workspace.tap();
      await workflow(page);
      console.log(`PASS ${id}: workflow disclosures and retained state`);
    } catch (error) { failures.push(`${id}: ${error.message}`); }
    finally { await page.close(); }
  }
  const site = { origin: siteOrigin };
    try {
    for (const id of analysisApps) {
      await check(id, async page => {
        const contract = JSON.parse(await readFile(join(repoRoot, 'apps', id, 'automation.json'), 'utf8'));
        for (const key of Object.keys(contract.operations.analyze.inputs)) {
          await expect(page.locator('#' + key + 'Input')).toHaveCount(1);
        }
        const file = page.locator('input[type=file][data-neurodesk-input]').first();
        await file.setInputFiles({ name: 'sample.nii', mimeType: 'application/octet-stream', buffer: Buffer.from('input') });
        const title = page.locator('#inputSection > summary');
        await title.tap();
        await title.tap();
        await expect(page.locator('#fileInfo')).toHaveText('1 file selected');
        const advanced = page.locator('#advancedSettings > summary');
        if (await advanced.count()) {
          await advanced.tap();
          const control = page.locator('#advancedSettings input, #advancedSettings select').first();
          const before = await control.inputValue();
          await advanced.tap();
          await advanced.tap();
          await expect(control).toHaveValue(before);
        }
      });
    }
    const tableWorkflows = [
      'table-profile', 'table-cleaner', 'feature-scaling', 'group-summary', 'histogram',
      'outlier-check', 'correlation-matrix', 'linear-regression', 'pca-explorer', 'k-means',
      'table-join', 'table-stack', 'data-wrangler', 'pivot-tables', 'missing-data',
      'scatter-explorer', 'distribution-plots', 'chart-studio', 'synthetic-data',
    ];
    for (const { id } of apps.filter(app => app.catalog === 'datascience')) {
      await check(id, async page => {
        const file = {
          name: 'observations.csv',
          mimeType: 'text/csv',
          buffer: Buffer.from('group,x,y\nA,1,3\nA,2,5\nB,3,6\nB,4,10\nC,5,11\n'),
        };
        const files = [file];
        if (['table-join', 'table-stack'].includes(id)) files.push({ ...file, name: 'more.csv' });
        await page.locator('#datasetInput').setInputFiles(files);
        const run = page.locator('#runButton');
        await expect(page.locator('#fileInfo')).toHaveText(files.map(item => item.name).join(' · '));
        await expect(run).toBeEnabled();
        const input = page.locator('#inputSection > summary');
        await input.tap();
        await expect(page.locator('#fileInfo')).toBeHidden();
        await input.tap();
        await expect(page.locator('#fileInfo')).toHaveText(files.map(item => item.name).join(' · '));
        const task = page.locator('#taskSection > summary');
        await task.tap();
        await expect(run).toBeHidden();
        await task.tap();
        await expect(run).toBeEnabled();
        const settings = page.locator('#settingsSection > summary');
        await settings.tap();
        await expect(page.getByRole('button', { name: 'Save settings' })).toBeVisible();
        await settings.tap();
        // The app e2e suites run the larger scientific runtimes with their pinned datasets.
        if (!tableWorkflows.includes(id)) return;
        await run.tap();
        await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
        await expect(page.locator('#resultList .nd-download-btn')).toHaveCount(2);
        await expect(page.locator('#statusText')).toHaveText('Analysis complete');
      });
    }
    const miniOmopZip = buildMiniOmopZip();
    const cohortMiniOmopZip = buildCohortMiniOmopZip();
    const miniFhirNdjson = buildMiniFhirNdjson();
    const miniAresZip = buildMiniAresZip();
    const miniSyntheticPairZip = buildMiniSyntheticPairZip();
    const miniStrategusJson = buildMiniStrategusJson();
    const omopFixturesByApp = {
      'omop-fhir-bridge': miniFhirNdjson,
      'omop-plp': cohortMiniOmopZip,
      'omop-meta-calibration': cohortMiniOmopZip,
      'omop-survival': cohortMiniOmopZip,
      'omop-ares-explorer': miniAresZip,
      'omop-synthetic-eval': miniSyntheticPairZip,
      'omop-synthetic-gen': cohortMiniOmopZip,
      'omop-strategus-studio': miniStrategusJson,
    };
    for (const { id } of apps.filter(app => app.catalog === 'omop')) {
      await check(id, async page => {
        const fixtureZip = omopFixturesByApp[id] ?? miniOmopZip;
        await page.locator('#datasetInput').setInputFiles(fixtureZip);
        const run = page.locator('#runButton');
        await expect(page.locator('#fileInfo')).toHaveText(fixtureZip.name, { timeout: 30_000 });
        await expect(run).toBeEnabled();
        const input = page.locator('#inputSection > summary');
        await input.tap();
        await expect(page.locator('#fileInfo')).toBeHidden();
        await input.tap();
        await expect(page.locator('#fileInfo')).toHaveText(fixtureZip.name);
        const task = page.locator('#taskSection > summary');
        await task.tap();
        await expect(run).toBeHidden();
        await task.tap();
        await expect(run).toBeEnabled();
        if (id === 'omop-cohort-builder') {
          await page.locator('#entryConceptIds').fill('1118084');
        }
        if (id === 'omop-phenotype-eval') {
          await page.locator('#candidateDomain').selectOption('condition_occurrence');
          await page.locator('#candidateConceptIds').fill('80180');
          await page.locator('#referenceConceptIds').fill('192671');
        }
        if (id === 'omop-oncology') {
          await page.locator('#indexConditionIds').fill('');
          await page.locator('#regimenDrugIds').fill('');
        }
        await run.tap();
        await expect(page.locator('#outputSection')).toHaveAttribute('open', '', { timeout: 30_000 });
        await expect(page.locator('#resultList .nd-download-btn').first()).toBeVisible();
        await expect(page.locator('#statusText')).toHaveText('Analysis complete');
      });
    }
    await check('bison', async page => {
      await page.locator('#imageInput').setInputFiles(nifti('t1.nii'));
      await expect(page.locator('#fileInfo')).toContainText('t1.nii');
      await page.locator('#flairInput').setInputFiles(nifti('flair.nii', 40));
      await expect(page.locator('#flairInfo')).toContainText('flair.nii');
      await expect(page.locator('#modeHint')).toContainText('BISON-WMH: 9 classes');
      const input = page.locator('#inputSection > summary');
      await input.tap();
      await expect(page.locator('#flairInfo')).toBeHidden();
      await input.tap();
      await expect(page.locator('#fileInfo')).toContainText('t1.nii');
      await expect(page.locator('#flairInfo')).toContainText('flair.nii');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#runButton')).toBeHidden();
      await task.tap();
      await expect(page.locator('#runButton')).toBeEnabled();
      await page.locator('#imageInput').setInputFiles(nifti('replacement-t1.nii'));
      await expect(page.locator('#fileInfo')).toContainText('replacement-t1.nii');
      await expect(page.locator('#flairInfo')).toBeHidden();
      await expect(page.locator('#modeHint')).toContainText('BISON: 8 tissue classes');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(1);
    });
    await check('me-ica', async page => {
      await page.locator('#advancedSettings > summary').tap();
      await page.locator('#seed').fill('17');
      await page.locator('#tedpca').selectOption('kic');
      await page.locator('#advancedSettings > summary').tap();
      await expect(page.locator('#seed')).toBeHidden();
      const echoes = [1, 2, 3].flatMap(index => [
        nifti(`echo-${index}.nii`),
        { name: `echo-${index}.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ EchoTime: index * 0.015 })) },
      ]);
      await page.locator('#imageInput').setInputFiles(echoes);
      await expect(page.locator('#runButton')).toBeEnabled();
      await expect(page.locator('#imageLabel')).toContainText('echo-1.nii');
      await page.locator('#inputSection > summary').tap();
      await expect(page.locator('#echoTimes')).toBeHidden();
      await page.locator('#inputSection > summary').tap();
      await expect(page.locator('#echoTimes')).toHaveValue('15 30 45');
      await page.locator('#advancedSettings > summary').tap();
      await expect(page.locator('#seed')).toHaveValue('17');
      await expect(page.locator('#tedpca')).toHaveValue('kic');
    });
    await check('dcm2niix', async page => {
      await page.locator('#subject').fill('subject01');
      await page.locator('#session').fill('baseline');
      await page.locator('#taskSection > summary').tap();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#subject')).toHaveValue('subject01');
      await expect(page.locator('#session')).toHaveValue('baseline');
      await page.locator('#imageInput').setInputFiles(dicomSeries());
      await expect(page.locator('#seriesRows tr')).toHaveCount(1, { timeout: 120000 });
      await page.locator('#seriesRows select').selectOption('T1w');
      await page.locator('#seriesRows input[type=checkbox]').check();
      await page.locator('#privacy').selectOption('omit');
      const pending = page.waitForEvent('download');
      await page.locator('#runButton').tap();
      await pending;
      await expect(page.locator('#statusText')).toHaveText('BIDS dataset ready');
    });
    await check('study-deidentify', async page => {
      const advanced = page.locator('#advancedSettings > summary');
      await advanced.tap();
      await page.locator('#datasetName').fill('Research cohort');
      await page.locator('#descriptionNames').check();
      await advanced.tap();
      await expect(page.locator('#datasetName')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#datasetName')).toHaveValue('Research cohort');
      await expect(page.locator('#descriptionNames')).toBeChecked();
      await page.locator('#scrubSettings > summary').tap();
      await page.locator('#preset').selectOption('clinical_research');
      await expect(page.locator('#actionUids')).toHaveValue('replace_consistent');
    });
    await check('lcmodel', async page => {
      await page.locator('#waterSection > summary').tap();
      await expect(page.locator('#waterInput')).toBeDisabled();
      await page.locator('#fitSettings > summary').tap();
      await page.locator('#lineBroadening').selectOption('lcmodel');
      await page.locator('#fitSettings > summary').tap();
      await expect(page.locator('#lineBroadening')).toBeHidden();
      await page.locator('#fitSettings > summary').tap();
      await expect(page.locator('#lineBroadening')).toHaveValue('lcmodel');
      await page.locator('#dataInput').setInputFiles(nifti('interface-t1.nii'));
      await expect(page.locator('#t1Canvas')).toBeVisible();
      await page.locator('#fGm').fill('0.6');
      await page.locator('#fWm').fill('0.3');
      await page.locator('#fCsf').fill('0.1');
      await page.locator('#tissueSection > summary').tap();
      await expect(page.locator('#fGm')).toBeHidden();
      await page.locator('#tissueSection > summary').tap();
      await expect(page.locator('#fGm')).toHaveValue('0.6');
      await expect(page.locator('#fWm')).toHaveValue('0.3');
      await expect(page.locator('#fCsf')).toHaveValue('0.1');
      await expect(page.locator('#viewerNotice')).toBeHidden();
    });
    await check('seedseg', async page => {
      const settings = page.locator('#seedseg-section-2 [data-disclosure-toggle]');
      await settings.tap();
      await page.locator('#probThreshold').fill('0.25');
      await page.locator('#nMarkers').fill('2');
      await page.locator('#fold0').uncheck();
      await page.locator('#fold4').check();
      await page.locator('#mirrorTTA').check();
      await settings.tap();
      await expect(page.locator('#probThreshold')).toBeHidden();
      await settings.tap();
      await expect(page.locator('#probThreshold')).toHaveValue('0.25');
      await expect(page.locator('#nMarkers')).toHaveValue('2');
      await expect(page.locator('#fold0')).not.toBeChecked();
      await expect(page.locator('#fold4')).toBeChecked();
      await expect(page.locator('#mirrorTTA')).toBeChecked();
      await expect(page.locator('#seedseg-log')).toHaveClass(/collapsed/);
    });
    await check('vesselboost', async page => {
      await page.locator('#fileInput').setInputFiles(nifti('automation-input.nii'));
      await expect(page.locator('#runDownsampleBtn')).toBeEnabled();
      await expect(page.locator('#status')).toContainText('complete');
      for (const [section, action] of [
        ['stepDownsampleSection', 'skipDownsampleBtn'],
        ['stepN4Section', 'skipN4Btn'],
        ['stepDenoiseSection', 'skipDenoiseBtn'],
      ]) {
        await page.locator(`#${section} [data-disclosure-toggle]`).tap();
        await page.locator(`#${action}`).tap();
      }
      await expect(page.locator('#runSegmentation')).toBeEnabled();
      await page.locator('#modelSelect').selectOption('omelette1');
      await page.locator('#thresholdInput').fill('0.2');
      const toggle = page.locator('#stepInferenceSection [data-disclosure-toggle]');
      await toggle.tap();
      await toggle.tap();
      await expect(page.locator('#modelSelect')).toHaveValue('omelette1');
      await expect(page.locator('#thresholdInput')).toHaveValue('0.2');
      await expect(page.locator('#vesselboost-log')).toHaveClass(/collapsed/);
      await expect(page.locator('#runSegmentation')).toBeEnabled();
    });
    await check('qsmbly', async page => {
      await expect(page.locator('#unifiedFiles')).toBeEnabled({ timeout: 120000 });
      const toggle = page.locator('#paramsSection [data-disclosure-toggle]');
      await toggle.tap();
      await page.locator('#magField').fill('7');
      await openInformation(page, 'Cite');
      const dialog = page.locator('.nd-app-dialog[data-dialog="cite"]');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('HD-BET');
      await expect(dialog).toContainText('Single-step TGV');
      await dialog.locator('.nd-app-dialog__close').tap();
      await expect(dialog).toBeHidden();
      await expect(page.locator('#magField')).toHaveValue('7');
      await toggle.tap();
      await expect(page.locator('#magField')).toBeHidden();
      await toggle.tap();
      await expect(page.locator('#magField')).toHaveValue('7');
    });
    await check('browserqc', async page => {
      await page.locator('#modelPick').selectOption('mindmap')
      await page.locator('#processingSection > summary').tap()
      await page.locator('#processingSection > summary').tap()
      await expect(page.locator('#modelPick')).toHaveValue('mindmap')
      await page.locator('#ratingSection > summary').tap()
      await page.locator('#rateComments').fill('Review later')
      await page.locator('#ratingSection > summary').tap()
      await page.locator('#ratingSection > summary').tap()
      await expect(page.locator('#rateComments')).toHaveValue('Review later')
      await expect(page.locator('#rateSave')).toBeDisabled()
      await page.locator('#viewPick').selectOption('background')
      await expect(page.locator('#viewPick')).toHaveValue('background')
    })
    await check('cryo-em', async page => {
      await openInformation(page, 'Standalone');
      const dialog = page.locator('#neurodeskStandaloneDialog');
      await expect(dialog).toBeVisible();
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText(text) { window.copiedCommand = text; } },
        });
      });
      for (const id of ['compute-tmux', 'compute-extract', 'compute-bunya', 'compute-start']) {
        const command = dialog.locator(`#${id}`);
        const details = dialog.locator('details').filter({ has: page.locator(`#${id}`) });
        if (await details.count()) await details.locator('summary').tap();
        await dialog.locator(`[data-copy-target="${id}"]`).tap();
        expect(await page.evaluate(() => window.copiedCommand)).toBe(await command.textContent());
        if (await details.count()) await details.locator('summary').tap();
      }
      await dialog.getByRole('button', { name: 'Close' }).tap();
      await expect(dialog).toBeHidden();
    });
    await check('nesvor', async page => {
      await page.locator('#imageInput').setInputFiles(nifti('stack.nii'));
      await expect(page.locator('#fileInfo')).toContainText('1 stack loaded');
      await page.locator('#thickness-0').fill('3.2');
      await page.locator('#inputSection > summary').tap();
      await page.locator('#inputSection > summary').tap();
      await expect(page.locator('#thickness-0')).toHaveValue('3.2');
      await page.locator('#executionMode').selectOption('browser-reference');
      await page.locator('#computeSection > summary').tap();
      await page.locator('#computeSection > summary').tap();
      await expect(page.locator('#executionMode')).toHaveValue('browser-reference');
      await expect(page.locator('#runButton')).toBeDisabled();
      await expect(page.locator('#technicalLog')).not.toHaveAttribute('open', '');
    });
    await check('brain-extraction', async page => {
      await page.locator('#imageInput').setInputFiles(nifti('automation-input.nii'));
      await expect(page.locator('#statusText')).toHaveAttribute('data-neurodesk-state', 'ready');
      await page.locator('#method').selectOption('bet');
      await page.locator('#advancedSettings > summary').tap();
      await page.locator('#threshold').fill('0.4');
      await page.locator('#advancedSettings > summary').tap();
      await page.locator('#advancedSettings > summary').tap();
      await expect(page.locator('#threshold')).toHaveValue('0.4');
      await expect(page.locator('#reportBtn')).toBeDisabled();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('synthseg', async page => {
      await page.locator('#imageInput').setInputFiles(nifti('automation-input.nii'));
      await expect(page.locator('#fileInfo')).toContainText('automation-input.nii');
      await expect(page.locator('#mode')).toBeEnabled();
      await page.locator('#mode').selectOption('fast');
      const section = page.locator('#mode').locator('xpath=ancestor::details[1]');
      await section.locator(':scope > summary').tap();
      await section.locator(':scope > summary').tap();
      await expect(page.locator('#mode')).toHaveValue('fast');
      await expect(page.locator('#reportBtn')).toBeDisabled();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('carotid-flow', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      const advanced = page.locator('#advancedSettings > summary');
      await advanced.tap();
      await page.locator('#candidatePercentile').fill('99.5');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#candidatePercentile')).toBeHidden();
      await task.tap();
      await expect(page.locator('#candidatePercentile')).toHaveValue('99.5');
      await page.locator('#imageInput').setInputFiles(nifti('interface-volume.nii'));
      await expect(page.locator('#statusText')).toContainText('has 16 slices');
      await expect(page.locator('#runButton')).toBeDisabled();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('disconnectome', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await page.locator('#imageInput').setInputFiles(nifti('interface-lesion.nii'));
      await expect(page.locator('#runButton')).toBeEnabled();
      const inputs = page.locator('#inputSection > summary');
      await inputs.tap();
      await expect(page.locator('#imageInput')).toBeHidden();
      await inputs.tap();
      await expect(page.locator('#lesionInfo')).toContainText('interface-lesion.nii');
      await expect(page.locator('#runButton')).toBeEnabled();
      const outputs = page.locator('#outputSection > summary');
      await outputs.tap();
      await page.locator('#threshold').fill('60');
      await outputs.tap();
      await outputs.tap();
      await expect(page.locator('#threshold')).toHaveValue('60');
      await expect(page.locator('#saveButton')).toBeDisabled();
    });
    await check('white-matter-lesions', async page => {
      const status = page.locator('footer#status #statusText');
      await expect(status).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles(nifti('interface-flair.nii'));
      await expect(status).toHaveText(/^FLAIR loaded\W+ready to segment lesions$/);
      await expect(page.locator('#fileInfo')).toContainText('interface-flair.nii');
      await expect(page.locator('#fileInfo')).toContainText('16 × 16 × 16');
      await expect(page.getByRole('button',{name:'Segment lesions',exact:true})).toBeEnabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#folds')).toBeHidden();
      await advanced.tap();
      await page.locator('#folds').selectOption('5');
      await page.locator('#skullStripped').check();
      await advanced.tap();
      await expect(page.locator('#folds')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#folds')).toHaveValue('5');
      await expect(page.locator('#skullStripped')).toBeChecked();
      await expect(page.locator('#cancelButton')).toBeHidden();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('elastix', async page => {
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#method').selectOption('rigid');
      await page.locator('#advancedSettings > summary').tap();
      await page.locator('#resolutions').fill('2');
      await page.locator('#advancedSettings > summary').tap();
      await page.locator('#advancedSettings > summary').tap();
      await expect(page.locator('#resolutions')).toHaveValue('2');
      await expect(page.locator('#method')).toHaveValue('rigid');
      await page.locator('#movingInput').setInputFiles(nifti('moving.nii'));
      await expect(page.locator('#movingInfo')).toContainText('moving.nii');
      await page.locator('#fixedInput').setInputFiles(nifti('fixed.nii'));
      await expect(page.locator('#runButton')).toBeEnabled();
      await page.locator('#movingInput').setInputFiles({
        name: 'detached.mhd', mimeType: 'text/plain', buffer: Buffer.from('ElementDataFile = image.raw'),
      });
      await expect(page.locator('#statusText')).toContainText('self-contained');
      await expect(page.locator('#movingInfo')).toContainText('moving.nii');
      await expect(page.locator('#runButton')).toBeEnabled();
    });
    await check('syncro', async page => {
      await expect(page.locator('#runButton')).toBeDisabled();
      await expect(page.locator('#results')).not.toHaveAttribute('open','');
      const processing = page.getByText('Processing settings', {exact:true});
      await processing.tap();
      const software = await page.evaluate(async () => {
        const adapter = await navigator.gpu?.requestAdapter();
        return !adapter || (adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter) === true;
      });
      const defaultBackend = software ? 'wasm' : 'webgpu';
      const alternateBackend = software ? 'webgpu' : 'wasm';
      await expect(page.locator('#synthsrBackend')).toHaveValue(defaultBackend);
      await page.locator('#synthsrBackend').selectOption(alternateBackend);
      await processing.tap();
      await processing.tap();
      await expect(page.locator('#synthsrBackend')).toHaveValue(alternateBackend);
      await processing.tap();
      await page.locator('#movingInput').setInputFiles(nifti('anatomical.nii'));
      await expect(page.locator('#runButton')).toBeEnabled();
      await page.locator('#lesion').setInputFiles(nifti('lesion.nii',0));
      await page.locator('#pathological').setInputFiles(nifti('pathological.nii',30));
      await expect(page.locator('#clearLesion')).toBeVisible();
      await expect(page.locator('#clearPathological')).toBeVisible();
      await page.locator('#inputSection > summary').tap();
      await page.locator('#inputSection > summary').tap();
      await expect(page.locator('#lesionDropZone')).toContainText('lesion.nii');
      await expect(page.locator('#pathologicalDropZone')).toContainText('pathological.nii');
      await openInformation(page, 'About');
      await expect(page.locator('#info')).toContainText('MindGrab brain extraction');
      await page.locator('#info').getByRole('button',{name:'Close',exact:true}).tap();
      await expect(page.locator('#info')).toBeHidden();
    });
    await check('easy-mp2rage', async page => {
      await expect(page.locator('#parameterPanel')).not.toHaveAttribute('open','');
      await page.locator('#taskSel').selectOption('b1only');
      await page.locator('#parameterPanel > summary').tap();
      await expect(page.locator('#mpBlock')).toBeVisible();
      await page.locator('#mp_tr').fill('');
      await expect(page.locator('#saBlock')).toBeVisible();
      await page.locator('#taskSel').selectOption('denoise');
      await expect(page.locator('#parameterPanel')).toBeHidden();
      await page.locator('#file').setInputFiles([nifti('scan_uni.nii'),nifti('scan_inv1.nii',30),nifti('scan_inv2.nii',40)]);
      await expect(page.locator('#run')).toBeEnabled();
      await page.locator('#run').tap();
      await expect(page.locator('#downloads a:visible').first()).toBeVisible({timeout:60000});
      await openInformation(page, 'About');
      await expect(page.locator('dialog[data-dialog="about"]')).toContainText('MP2RAGE');
      await page.locator('dialog[data-dialog="about"] .nd-app-dialog__close').tap();
      await expect(page.locator('dialog[data-dialog="about"]')).toBeHidden();
      page.once('dialog', dialog => dialog.accept());
      await page.locator('#resetAll').tap();
      await expect(page.locator('#downloads a')).toHaveCount(0);
      await expect(page.locator('#run')).toBeDisabled();
    });
    await check('mri2vid', async page => {
      await page.locator('#pickFiles').setInputFiles(nifti('interface-volume.nii'));
      await expect(page.locator('#optionsPanel')).toBeVisible();
      for (const kind of ['About','Privacy']) {
        await openInformation(page, kind);
        const dialog = page.locator(`#${kind.toLowerCase()}Dialog`);
        await expect(dialog).toBeVisible();
        await dialog.locator('.nd-app-dialog__close').tap();
        await expect(dialog).toBeHidden();
      }
    });
    await check('surfannotate', async page => {
      for (const id of ['overlayPanel','annotationPanel','roiPanel','exportPanel']) await expect(page.locator(`#${id}`)).not.toHaveAttribute('open','');
      const obj='v 0 0 0\nv 10 0 0\nv 0 10 0\nv 0 0 10\nf 1 3 2\nf 1 2 4\nf 2 3 4\nf 3 1 4\n';
      await page.locator('#surfaceInput').setInputFiles({name:'interface.obj',mimeType:'text/plain',buffer:Buffer.from(obj)});
      await expect(page.locator('#overlayInput')).toBeEnabled();
      await expect(page.locator('#overlayPanel')).toHaveAttribute('open','');
      await expect(page.locator('#annotationPanel')).toHaveAttribute('open','');
      await expect(page.locator('#exportPanel')).not.toHaveAttribute('open','');
      await page.locator('#overlayPanel > summary').tap();
      await expect(page.locator('#overlayInput')).toBeHidden();
      await page.locator('#overlayPanel > summary').tap();
      await expect(page.locator('#surfaceList')).toContainText('interface.obj');
    });
    await check('samsrf', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open','');
      await expect(page.locator('#surfacesDrop')).toHaveCount(0);
      const file = name => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
      await page.locator('#runsInput').setInputFiles(['lh_uBars1.gii','aps_Bars.mat','lh.V123.label'].map(file));
      await expect(page.locator('#runsInfo')).toHaveText('lh_uBars1.gii');
      await expect(page.locator('#aperturesDrop')).toContainText('aps_Bars.mat');
      await expect(page.locator('#runButton')).toBeEnabled();
      await page.locator('#analysis').selectOption('cf');
      await expect(page.locator('#areaDrop')).toBeVisible();
      await expect(page.locator('#whiteField')).toBeHidden();
      await expect(page.locator('#runButton')).toBeDisabled();
      await expect(page.locator('#runHint')).toHaveText('Needs a template map, a seed label, a surface area file');
      await page.locator('#analysis').selectOption('prf');
      await page.locator('#advancedSettings > summary').tap();
      await page.locator('#fineFitThreshold').fill('0.2');
      await page.locator('#fineFitThreshold').dispatchEvent('change');
      await expect(page.locator('#modelJson')).toHaveValue(/"Fine_Fit_Threshold": 0.2/);
      const task = page.locator('#analysisSection > summary');
      await task.tap();
      await expect(page.locator('#fineFitThreshold')).toBeHidden();
      await task.tap();
      await expect(page.locator('#fineFitThreshold')).toHaveValue('0.2');
      const editor = page.locator('#modelJson');
      await editor.fill('{invalid');
      await editor.dispatchEvent('change');
      await expect(editor).toHaveAttribute('aria-invalid', 'true');
      await page.locator('#preset').selectOption('tuning-circular');
      await expect(editor).not.toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('.nd-field-error')).toHaveCount(0);
      await expect(page.locator('#runsInfo')).toHaveText('lh_uBars1.gii');
    });
    await check('dicompare', async page => {
      const toggle = page.locator('button[aria-controls="workflow-compare"]');
      await toggle.focus(); await page.keyboard.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded','true');
      await expect(page.locator('#workflow-compare')).toBeVisible();
      await page.keyboard.press('Space');
      await expect(toggle).toHaveAttribute('aria-expanded','false');
      await expect(page.locator('#workflow-compare')).toHaveCount(0);
      const status = page.locator('[data-runtime-status]');
      if (await status.count()) expect(await status.evaluate(node => getComputedStyle(node).position)).toBe('static');
    });
    await check('dicomview', async page => {
      await page.locator('#dicomInput').setInputFiles(dicomSeries({ series: 4, slices: 4 }).map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer })));
      await expect(page.locator('#statusText')).toHaveText('Series 4: test_scan_4 · 1 image', { timeout: 60000 });
      await page.locator('[data-view="header"]').tap();
      await page.locator('#headerFilter').fill('Modality');
      await expect(page.locator('#headerRows tr')).toHaveCount(1);
      await page.locator('#protocolSection > summary').tap();
      await page.locator('#schemaSelect').selectOption({ label: 'UK Biobank' });
      await expect(page.locator('#protocolButton')).toHaveText('Check compliance');
      await page.locator('#protocolSection > summary').tap();
      await expect(page.locator('#schemaSelect')).toBeHidden();
      await page.locator('#protocolSection > summary').tap();
      await expect(page.locator('#schemaSelect')).toHaveValue('UK_Biobank_v1.0');
      await expect(page.locator('#headerFilter')).toHaveValue('Modality');
    });
    await check('spinalcordtoolbox', async page => {
      await page.locator('#fileInput').setInputFiles(nifti('interface-cord.nii'));
      const advanced = page.getByText('Advanced segmentation settings',{exact:true});
      await expect(page.locator('#stepInferenceSection')).not.toHaveClass(/step-disabled/);
      await advanced.tap();
      await page.locator('#thresholdInput').fill('0.2');
      const toggle = page.locator('#stepInferenceSection [data-disclosure-toggle]');
      await toggle.tap(); await expect(page.locator('#thresholdInput')).toBeHidden();
      await toggle.tap(); await expect(page.locator('#thresholdInput')).toHaveValue('0.2');
    });
    await check('degibbs', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await checkBidsRun(page);
      await page.locator('#imageInput').setInputFiles(dwiSeries());
      await expect(page.locator('#fileInfo')).toContainText('interface-dwi.nii');
      await expect(page.locator('#runButton')).toBeEnabled();
      // Without a sidecar the load sets the default plane; the choice made after it must survive.
      await expect(page.locator('#sliceAxes')).toHaveValue('0,1');
      await page.locator('#sliceAxes').selectOption('0,2');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#sliceAxes')).toBeHidden();
      await task.tap();
      await expect(page.locator('#sliceAxes')).toHaveValue('0,2');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('hmc', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(dwiSeries());
      const info = 'interface-dwi.nii · 16×16×16×13';
      await expect(page.locator('#fileInfo')).toHaveText(info);
      await expect(page.locator('#runButton')).toBeEnabled();
      await expect(page.locator('#method')).toHaveValue('gp');
      await page.locator('#method').selectOption('trivial');
      const advanced = page.locator('#advancedSettings > summary');
      await advanced.tap();
      await page.locator('#seed').fill('17');
      await expect(page.locator('#workers')).toHaveValue('2');
      await page.locator('#workers').fill('4');
      await page.locator('#maskInput').setInputFiles(nifti('interface-mask.nii', 1));
      await expect(page.locator('#statusText')).toHaveText('Brain mask loaded');
      await expect(page.locator('#maskField .nd-file-text')).toContainText('interface-mask.nii');
      await advanced.tap();
      await expect(page.locator('#seed')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#method')).toBeHidden();
      await task.tap();
      await expect(page.locator('#method')).toHaveValue('trivial');
      await advanced.tap();
      await expect(page.locator('#seed')).toHaveValue('17');
      await expect(page.locator('#workers')).toHaveValue('4');
      await expect(page.locator('#maskField .nd-file-text')).toContainText('interface-mask.nii');
      await page.locator('#clearMask').tap();
      await expect(page.locator('#maskField .nd-file-text')).toHaveText('Drop a brain mask');
      await expect(page.locator('#clearMask')).toBeHidden();
      const input = page.locator('#inputSection > summary');
      await input.tap();
      await expect(page.locator('#fileInfo')).toBeHidden();
      await input.tap();
      await expect(page.locator('#fileInfo')).toHaveText(info);
      await expect(page.locator('#runButton')).toBeEnabled();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('noddi', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await checkBidsRun(page);
      await page.locator('#imageInput').setInputFiles(dwiSeries());
      await expect(page.locator('#fileInfo')).toContainText('1×b0, 6×b1000, 6×b2000');
      await expect(page.locator('#noddiNote')).toHaveText('');
      await expect(page.locator('#runButton')).toBeEnabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#tensorFit')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#tensorFit')).toHaveValue('wls');
      await page.locator('#tensorFit').selectOption('ols');
      await advanced.tap();
      await expect(page.locator('#tensorFit')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#tensorFit')).toHaveValue('ols');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    // dwidenoise has no option to set: Patch2Self takes only the DWI and its bval.
    await check('dwidenoise', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(dwiSeries());
      const info = 'interface-dwi.nii · 16×16×16×13 · 1 b0, 12 weighted · bval, bvec';
      await expect(page.locator('#fileInfo')).toHaveText(info);
      await expect(page.locator('#runButton')).toBeEnabled();
      const input = page.locator('#inputSection > summary');
      await input.tap();
      await expect(page.locator('#fileInfo')).toBeHidden();
      await input.tap();
      await expect(page.locator('#fileInfo')).toHaveText(info);
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#runButton')).toBeHidden();
      await task.tap();
      await expect(page.locator('#runButton')).toBeEnabled();
      await checkBidsRun(page);
      await expect(page.locator('#runButton')).toBeEnabled();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('n4', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(dwiSeries());
      await expect(page.locator('#fileInfo')).toHaveText('interface-dwi.nii · 16×16×16×13 · bval, bvec');
      await expect(page.locator('#modeNote')).toHaveText('DWI: the field is fitted to the b0 volume.');
      await expect(page.locator('#runButton')).toBeEnabled();
      // The optional mask chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#maskInput')).toBeHidden();
      await advanced.tap();
      await page.locator('#maskInput').setInputFiles(nifti('interface-mask.nii', 1));
      await expect(page.locator('#maskInfo')).toHaveText('interface-mask.nii · 4096 voxels');
      await advanced.tap();
      await expect(page.locator('#maskInfo')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#maskInfo')).toHaveText('interface-mask.nii · 4096 voxels');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#maskInfo')).toBeHidden();
      await task.tap();
      await expect(page.locator('#maskInfo')).toHaveText('interface-mask.nii · 4096 voxels');
      await checkBidsRun(page);
      await expect(page.locator('#runButton')).toBeEnabled();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('spot-detection', async page => {
      const tiff = (name, image) => ({ name, mimeType: 'image/tiff', buffer: writeSpotTiff(image) });
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(tiff('cells.tif', syntheticImage([6, 40, 48], 15, 5)));
      await expect(page.locator('#fileInfo')).toHaveText('cells.tif · 6 × 40 × 48 · uint16');
      await page.locator('#voxelYx').fill('110');
      await page.locator('#detectIn').selectOption('projection');
      // The threshold in Advanced settings and the labels must survive closing their sections.
      const advanced = page.locator('#advancedSettings > summary');
      await advanced.tap();
      await page.locator('#threshold').fill('150');
      await advanced.tap();
      await expect(page.locator('#threshold')).toBeHidden();
      const labels = page.locator('#labelSection > summary');
      await labels.tap();
      await page.locator('#labelInput').setInputFiles(tiff('labels.tif', { data: new Uint16Array(40 * 48).fill(3), shape: [40, 48] }));
      await expect(page.locator('#labelField')).toContainText('labels.tif · 1 cell');
      await labels.tap();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#voxelYx')).toBeHidden();
      await task.tap();
      await expect(page.locator('#voxelYx')).toHaveValue('110');
      await expect(page.locator('#detectIn')).toHaveValue('projection');
      await advanced.tap();
      await expect(page.locator('#threshold')).toHaveValue('150');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText(/^\d+ spots detected$/, { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('at threshold 150');
      await expect(page.locator('#resultList')).toContainText('Cell counts · 1 cell');
      // A new image withdraws the results and the labels of the old one.
      await page.locator('#imageInput').setInputFiles(tiff('other.tif', syntheticImage([40, 48], 10, 3)));
      await expect(page.locator('#fileInfo')).toContainText('other.tif · 40 × 48');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
      await expect(page.locator('#labelField')).toContainText('Drop a label TIFF on the image grid');
      await expect(page.locator('#detectIn')).toBeDisabled();
    });
    await check('ants-denoise', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(nifti('interface-t1.nii'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-t1.nii · 16 × 16 × 16 · 1.00 × 1.00 × 1.00 mm');
      await page.locator('#noiseModel').selectOption('Rician');
      // The mask and radii chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#patchRadius')).toBeHidden();
      await advanced.tap();
      await page.locator('#patchRadius').fill('2');
      await page.locator('#searchRadius').fill('3');
      await page.locator('#maskInput').setInputFiles(nifti('interface-mask.nii', 1));
      await expect(page.locator('#maskField')).toContainText('interface-mask.nii · 4096 voxels');
      await advanced.tap();
      await expect(page.locator('#searchRadius')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#patchRadius')).toHaveValue('2');
      await expect(page.locator('#searchRadius')).toHaveValue('3');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#noiseModel')).toBeHidden();
      await task.tap();
      await expect(page.locator('#noiseModel')).toHaveValue('Rician');
      await expect(page.locator('#maskField')).toContainText('interface-mask.nii · 4096 voxels');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('Image denoised', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Denoised image · Rician, patch 2, search 3');
      // A new image withdraws the result and the mask of the old one.
      await page.locator('#imageInput').setInputFiles(nifti('interface-t2.nii', 40));
      await expect(page.locator('#fileInfo')).toContainText('interface-t2.nii');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
      await expect(page.locator('#maskField')).toContainText('Drop a mask on the image grid');
    });
    await check('stitching', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#tileInput').setInputFiles(stitchingTiles());
      await expect(page.locator('#fileInfo')).toHaveText('2 tiles · 128 × 96 · uint16', { timeout: 60000 });
      await expect(page.locator('#columns')).toHaveValue('2');
      await page.locator('#overlap').fill('25');
      // Values chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#threshold')).toBeHidden();
      await advanced.tap();
      await page.locator('#threshold').fill('0.4');
      await advanced.tap();
      await expect(page.locator('#threshold')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#overlap')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#threshold')).toHaveValue('0.4');
      await expect(page.locator('#overlap')).toHaveValue('25');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toContainText('Stitched 2 tiles', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('TileConfiguration.registered.txt');
      // New tiles withdraw the results of the old ones.
      await page.locator('#tileInput').setInputFiles(stitchingTiles().map((file) => ({ ...file, name: `again_${file.name}` })));
      await expect(page.locator('#fileInfo')).toHaveText('2 tiles · 128 × 96 · uint16');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('calcium-imaging', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#movieInput').setInputFiles(calciumMovie('interface-movie.tif'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-movie.tif · 32 × 24 · 30 frames · uint16 · 10.00 Hz');
      await expect(page.locator('#frameRate')).toHaveValue('10');
      await page.locator('#motion').selectOption('none');
      // Values chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#seedZ')).toBeHidden();
      await advanced.tap();
      await page.locator('#seedZ').fill('3');
      await page.locator('#baselineWindow').fill('2');
      await advanced.tap();
      await expect(page.locator('#seedZ')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#motion')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#seedZ')).toHaveValue('3');
      await expect(page.locator('#baselineWindow')).toHaveValue('2');
      await expect(page.locator('#motion')).toHaveValue('none');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toContainText('Preprocessing complete', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Registered movie · None');
      // A new movie withdraws the results of the old one.
      await page.locator('#movieInput').setInputFiles(calciumMovie('interface-movie-2.tif'));
      await expect(page.locator('#fileInfo')).toContainText('interface-movie-2.tif');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('structure-tensor', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles(nifti('interface-t1.nii'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-t1.nii · 3D 16 × 16 × 16 · 1 × 1 × 1 mm');
      await page.locator('#sigma').fill('1.5');
      await page.locator('#rho').fill('4');
      // The distribution thresholds must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#minCoherency')).toBeHidden();
      await advanced.tap();
      await page.locator('#minCoherency').fill('0.4');
      await page.locator('#minEnergy').fill('5');
      await advanced.tap();
      await expect(page.locator('#minCoherency')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#sigma')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#sigma')).toHaveValue('1.5');
      await expect(page.locator('#rho')).toHaveValue('4');
      await expect(page.locator('#minCoherency')).toHaveValue('0.4');
      await expect(page.locator('#minEnergy')).toHaveValue('5');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('Orientation maps ready', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Direction colour map');
      // A new image withdraws the results of the old one.
      await page.locator('#imageInput').setInputFiles(nifti('interface-t2.nii', 40));
      await expect(page.locator('#fileInfo')).toContainText('interface-t2.nii');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('histo2mri', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const slide = Buffer.from(writeTiffStack({ width: 24, height: 20, data: Uint8Array.from({ length: 480 }, (_, i) => i % 200) }));
      await page.locator('#mriInput').setInputFiles(nifti('interface-t1.nii'));
      await expect(page.locator('#mriInfo')).toContainText('interface-t1.nii');
      await page.locator('#histologyInput').setInputFiles({ name: 'interface-section.tif', mimeType: 'image/tiff', buffer: slide });
      await expect(page.locator('#histologyInfo')).toContainText('interface-section.tif');
      await page.locator('#brainMaskInput').setInputFiles(nifti('interface-brain-mask.nii', 1));
      await expect(page.locator('#brainMaskInfo')).toContainText('interface-brain-mask.nii');
      await page.locator('#tissueMaskInput').setInputFiles({ name: 'interface-tissue-mask.tif', mimeType: 'image/tiff', buffer: slide });
      await expect(page.locator('#tissueMaskInfo')).toContainText('interface-tissue-mask.tif');
      // Mounting and pixel size are never defaulted: the export waits for all of them.
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#orientation').selectOption('coronal');
      await page.locator('#rotation').fill('90');
      await page.locator('#flip').selectOption('x');
      await expect(page.locator('#mirroredValue')).toHaveText('Yes');
      await page.locator('#pixelSize').fill('8');
      await expect(page.locator('#runButton')).toBeEnabled();
      // Values chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#profile')).toBeHidden();
      await advanced.tap();
      await page.locator('#profile').selectOption('he-cblock');
      await advanced.tap();
      await expect(page.locator('#profile')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#cleanslide')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#profile')).toHaveValue('he-cblock');
      await expect(page.locator('#rotation')).toHaveValue('90');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('Command ready · mirrored: yes');
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('histo2mri register command');
      // A changed mounting withdraws the exported command.
      await page.locator('#flip').selectOption('xy');
      await expect(page.locator('#mirroredValue')).toHaveText('No');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('microscope-qc', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles(fieldImage('interface-field.tif'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-field.tif · 48 × 36 · 1 plane · uint16', { timeout: 60000 });
      await expect(page.locator('#analysis')).toHaveValue('field');
      // Values chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#step')).toBeHidden();
      await advanced.tap();
      await page.locator('#step').fill('20');
      await page.locator('#referenceZone').uncheck();
      await advanced.tap();
      await expect(page.locator('#step')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#analysis')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#step')).toHaveValue('20');
      await expect(page.locator('#referenceZone')).not.toBeChecked();
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toContainText('Quality control complete', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Iso-intensity zones · 20 % steps');
      // A new image withdraws the results of the old one.
      await page.locator('#imageInput').setInputFiles(fieldImage('interface-field-2.tif'));
      await expect(page.locator('#fileInfo')).toContainText('interface-field-2.tif');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('deconvolution', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles(nifti('interface-t1.nii'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-t1.nii · 16 × 16 × 16 · 1000 × 1000 × 1000 µm');
      await expect(page.locator('#spacingZ')).toHaveValue('1000');
      // Millimetre voxels are refused for a computed PSF; give the stack a microscope's.
      await page.locator('#spacingXY').fill('0.1');
      await page.locator('#spacingZ').fill('0.25');
      await page.locator('#method').selectOption('rltv');
      await expect(page.locator('#tvWeight')).toBeEnabled();
      await page.locator('#iterations').fill('2');
      // The settings chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#depth')).toBeHidden();
      await advanced.tap();
      await page.locator('#depth').fill('3');
      await page.locator('#psfXY').fill('3');
      await advanced.tap();
      await expect(page.locator('#depth')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#depth')).toHaveValue('3');
      await expect(page.locator('#psfXY')).toHaveValue('3');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#method')).toBeHidden();
      await task.tap();
      await expect(page.locator('#method')).toHaveValue('rltv');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('Stack deconvolved', { timeout: 120000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(4);
      // A new stack withdraws the results of the old one.
      await page.locator('#imageInput').setInputFiles(nifti('interface-t2.nii', 40));
      await expect(page.locator('#fileInfo')).toContainText('interface-t2.nii');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('denoise', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles(fieldImage('interface-cells.tif'));
      await expect(page.locator('#fileInfo')).toContainText('interface-cells.tif · 48 × 36 (2D)');
      await expect(page.locator('#runButton')).toBeEnabled();
      await page.locator('#method').selectOption('fgr-ridge');
      // The settings chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#maxScale')).toBeHidden();
      await advanced.tap();
      await page.locator('#maxScale').selectOption('4');
      await page.locator('#seed').fill('7');
      await advanced.tap();
      await expect(page.locator('#maxScale')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#maxScale')).toHaveValue('4');
      await expect(page.locator('#seed')).toHaveValue('7');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#method')).toBeHidden();
      await task.tap();
      await expect(page.locator('#method')).toHaveValue('fgr-ridge');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('Image denoised', { timeout: 120000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(4);
      // A new image withdraws the results of the old one.
      await page.locator('#imageInput').setInputFiles(fieldImage('interface-cells-2.tif'));
      await expect(page.locator('#fileInfo')).toContainText('interface-cells-2.tif');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('brainqcnet', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles(nifti('interface-t1.nii'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-t1.nii · 16 × 16 × 16 · 1.00 × 1.00 × 1.00 mm');
      await expect(page.getByRole('button', { name: 'Check quality', exact: true })).toBeEnabled();
      await page.locator('#method').selectOption('median');
      // The settings chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#areas')).toBeHidden();
      await advanced.tap();
      await page.locator('#areas').fill('5');
      await page.locator('#backend').selectOption('wasm');
      await advanced.tap();
      await expect(page.locator('#areas')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#method')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#method')).toHaveValue('median');
      await expect(page.locator('#areas')).toHaveValue('5');
      await expect(page.locator('#backend')).toHaveValue('wasm');
      await expect(page.locator('#cancelButton')).toBeHidden();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('stardist', async page => {
      const { syntheticNuclei } = await import('../apps/stardist/test/offline.mjs');
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(syntheticNuclei());
      await expect(page.locator('#fileInfo')).toHaveText('synthetic-nuclei.tif · 160 × 160 · TIFF');
      await expect(page.locator('#channelField')).toBeHidden();
      // Thresholds and tiles chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#probThresh')).toBeHidden();
      await advanced.tap();
      await page.locator('#probThresh').fill('0.6');
      await page.locator('#tiles').selectOption('2');
      await advanced.tap();
      await expect(page.locator('#tiles')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#runButton')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#probThresh')).toHaveValue('0.6');
      await expect(page.locator('#tiles')).toHaveValue('2');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('9 nuclei segmented', { timeout: 120000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Nucleus labels · 9 nuclei');
      // A new image withdraws the result of the old one.
      await page.locator('#imageInput').setInputFiles({ ...syntheticNuclei(), name: 'second.tif' });
      await expect(page.locator('#fileInfo')).toContainText('second.tif');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('cellpose', async page => {
      const { syntheticCells } = await import('../apps/cellpose/test/offline.mjs');
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(syntheticCells());
      await expect(page.locator('#fileInfo')).toHaveText('synthetic-cells.tif · 180 × 180 · TIFF');
      await expect(page.locator('#channelField')).toBeHidden();
      // Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#flowThresh')).toBeHidden();
      await advanced.tap();
      await page.locator('#flowThresh').fill('0.5');
      await page.locator('#minSize').fill('20');
      await advanced.tap();
      await expect(page.locator('#minSize')).toBeHidden();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#runButton')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#flowThresh')).toHaveValue('0.5');
      await expect(page.locator('#minSize')).toHaveValue('20');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('9 cells segmented', { timeout: 120000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Instance labels · 9 cells');
      // A new image withdraws the result of the old one.
      await page.locator('#imageInput').setInputFiles({ ...syntheticCells(), name: 'second.tif' });
      await expect(page.locator('#fileInfo')).toContainText('second.tif');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('neuromorph', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      const swc = (name, rows) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(rows.join('\n')) });
      const fork = ['1 1 0 0 0 5 -1', '2 3 5 0 0 1 1', '3 3 10 0 0 1 2', '4 3 10 10 0 0.5 3', '5 3 20 0 0 0.5 3'];
      await page.locator('#swcInput').setInputFiles([swc('fork.swc', fork), swc('orphan.swc', [...fork, '6 3 30 0 0 0 9'])]);
      await expect(page.locator('#fileInfo')).toHaveText('2 reconstructions');
      await page.locator('#neuronSelect').selectOption({ label: 'orphan.swc' });
      await expect(page.locator('#checks')).toContainText('named a missing parent');
      // The step and repair option must survive closing the task section, and the chosen neuron the input section.
      await page.locator('#shollStep').fill('5');
      await page.locator('#repair').uncheck();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#shollStep')).toBeHidden();
      await task.tap();
      await expect(page.locator('#shollStep')).toHaveValue('5');
      await expect(page.locator('#repair')).not.toBeChecked();
      const input = page.locator('#inputSection > summary');
      await input.tap();
      await input.tap();
      await expect(page.locator('#neuronSelect')).toHaveValue('1');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('2 reconstructions measured');
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Sholl intersections · 5 µm step');
      await expect(page.locator('#resultList')).toContainText('Repaired SWC · orphan.swc');
      // New files withdraw the old tables.
      await page.locator('#swcInput').setInputFiles([swc('fork.swc', fork)]);
      await expect(page.locator('#fileInfo')).toHaveText('fork.swc');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
      await expect(page.locator('#neuronField')).toBeHidden();
    });
    await check('zarro', async page => {
      // These three panes and all slices share one native chunk.
      let reads = 0;
      page.on('request', request => {
        if (request.url().endsWith('/mobile-fixture/0/0.0.0')) reads++;
      });
      await openMobileZarro(page, site.origin);
      const axial = page.locator('[data-plane="axial"]');
      const slice = page.locator('#axialSlice');
      const navigate = page.locator('#navigationPanel > summary');
      await expect(page.locator('.nvslide-pane[data-level="0"][data-pending="0"]')).toHaveCount(3);
      await slice.fill('3');
      await expect(axial).toHaveAttribute('data-slice', '3');
      await navigate.tap();
      await expect(slice).toBeHidden();
      await navigate.tap();
      await expect(slice).toHaveValue('3');
      await expect(axial).toHaveAttribute('data-pending', '0');
      await expect(axial).toHaveAttribute('data-cache-bytes', /^[1-9]\d*$/);
      expect(reads).toBe(1);
    });
    await check('omezarr-convert', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(nifti('interface-t1.nii'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-t1.nii · 1 ch × 16 × 16 × 16 · uint8');
      // The NIfTI states no unit, so the voxel size fields open; what is typed survives closing them.
      const metadata = page.locator('#metadataSettings > summary');
      await expect(page.locator('#metadataSettings')).toHaveAttribute('open', '');
      await page.locator('#sizeX').fill('0.5');
      await page.locator('#sizeY').fill('0.5');
      await page.locator('#sizeZ').fill('2');
      await page.locator('#channelName0').fill('Nuclei');
      await metadata.tap();
      await expect(page.locator('#sizeZ')).toBeHidden();
      await metadata.tap();
      await expect(page.locator('#sizeZ')).toHaveValue('2');
      await expect(page.locator('#channelName0')).toHaveValue('Nuclei');
      await page.locator('#method').selectOption('nearest');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#method')).toBeHidden();
      await task.tap();
      await expect(page.locator('#method')).toHaveValue('nearest');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('OME-Zarr ready', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('OME-Zarr 0.5 · 1 level');
      // A new image withdraws the result of the old one.
      await page.locator('#imageInput').setInputFiles(nifti('interface-t2.nii', 40));
      await expect(page.locator('#fileInfo')).toContainText('interface-t2.nii');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('lightsheet-atlas', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      // A 4-plane ImageJ TIFF at 5 × 2 × 2 µm: too few planes for the ball filter, so no candidates.
      const planes = Array.from({ length: 4 }, (_, z) => ({ width: 32, height: 24, data: Uint16Array.from({ length: 32 * 24 }, (_, i) => 100 + ((i + z) % 7)), description: z ? undefined : 'ImageJ=1.52n\nimages=4\nslices=4\nunit=micron\nspacing=5\n', xResolution: [1, 2], yResolution: [1, 2] }));
      const stack = file => ({ name: file, mimeType: 'image/tiff', buffer: Buffer.from(encodeTiff(planes)) });
      await page.locator('#imageInput').setInputFiles(stack('interface-stack.tif'));
      await expect(page.locator('#fileInfo')).toHaveText('interface-stack.tif · 4 × 24 × 32 (z × y × x) · uint16');
      await expect(page.locator('#voxelZ')).toHaveValue('5');
      await expect(page.locator('#voxelX')).toHaveValue('2');
      await page.locator('#orientation').fill('asr');
      await page.locator('#register').uncheck();
      // Detection settings and the orientation must survive closing their sections.
      const advanced = page.locator('#advancedSettings > summary');
      await advanced.tap();
      await page.locator('#somaDiameterUm').fill('12');
      await advanced.tap();
      await expect(page.locator('#somaDiameterUm')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#somaDiameterUm')).toHaveValue('12');
      const sample = page.locator('#sampleSection > summary');
      await sample.tap();
      await expect(page.locator('#orientation')).toBeHidden();
      await sample.tap();
      await expect(page.locator('#orientation')).toHaveValue('asr');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('0 cell candidates', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Cell candidates · 0');
      // A new stack withdraws the old results.
      await page.locator('#imageInput').setInputFiles(stack('interface-stack-2.tif'));
      await expect(page.locator('#fileInfo')).toContainText('interface-stack-2.tif');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('microsam', async page => {
      const { syntheticDiscs } = await import('../apps/microsam/test/offline.mjs');
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles(syntheticDiscs());
      await expect(page.locator('#fileInfo')).toHaveText('synthetic-discs.tif · 128 × 128 · TIFF');
      await expect(page.locator('#channelField')).toBeHidden();
      // The backend chosen in Advanced settings must survive closing that section and its parent.
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#backend')).toBeHidden();
      await advanced.tap();
      await page.locator('#backend').selectOption('wasm');
      await advanced.tap();
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#embedButton')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#backend')).toHaveValue('wasm');
      await page.locator('#embedButton').tap();
      await expect(page.locator('#statusText')).toHaveText(/^Embeddings ready/, { timeout: 180000 });
      const box = await page.locator('#canvas').boundingBox();
      const scale = Math.min(box.width, box.height) / 128;
      await page.locator('#canvas').tap({ position: { x: box.width / 2 - 32 * scale, y: box.height / 2 - 32 * scale } });
      await expect(page.locator('#acceptButton')).toBeEnabled({ timeout: 60000 });
      await page.locator('#acceptButton').tap();
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Object labels · 1 object');
      // A new image withdraws the objects of the old one.
      await page.locator('#imageInput').setInputFiles({ ...syntheticDiscs(), name: 'second.tif' });
      await expect(page.locator('#fileInfo')).toContainText('second.tif');
      await expect(page.locator('#resultList .nd-volume-toggle')).toHaveCount(0);
    });
    await check('sdc', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      const sidecar = (name, direction) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ PhaseEncodingDirection: direction, TotalReadoutTime: 0.04 })) });
      await page.locator('#imageInput').setInputFiles([
        ...dwiSeries('sub-01_dir-AP_dwi'),
        sidecar('sub-01_dir-AP_dwi.json', 'j-'),
        nifti('sub-01_dir-PA_epi.nii'),
        sidecar('sub-01_dir-PA_epi.json', 'j'),
      ]);
      await expect(page.locator('#fileInfo')).toHaveText('Image 1: sub-01_dir-AP_dwi.nii · j- · b = 0 mean of 1/13');
      await expect(page.locator('#runButton')).toBeEnabled();
      // The field reference chosen after loading must survive closing the section.
      await page.locator('#reference').selectOption({ label: 'sub-01_dir-PA_epi.nii' });
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#reference')).toBeHidden();
      await task.tap();
      await expect(page.locator('#reference')).toHaveValue('0');
      await expect(page.locator('#fileInfo')).toHaveText('Image 1: sub-01_dir-PA_epi.nii · j');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
      // SyN-SDC: a DWI series whose sidecar lacks the acquisition fields, and a T1w.
      await page.locator('#method').selectOption('syn');
      await expect(page.locator('#fileInfo')).toBeHidden();
      await expect(page.locator('#runButton')).toHaveText('Correct distortion');
      await page.locator('#imageInput').setInputFiles([
        ...dwiSeries('sub-01_dir-AP_dwi'),
        { name: 'sub-01_dir-AP_dwi.json', mimeType: 'application/json', buffer: Buffer.from('{}') },
        nifti('sub-01_T1w.nii'),
      ]);
      await expect(page.locator('#pairInfo')).toHaveText('T1w: sub-01_T1w.nii');
      await expect(page.locator('#runButton')).toBeEnabled();
      // The acquisition fields and Advanced settings chosen must survive closing their sections.
      await page.locator('#direction').selectOption('j-');
      await page.locator('#readout').fill('0.038');
      const advanced = page.locator('#advancedSettings > summary');
      await advanced.tap();
      await page.locator('#prior').selectOption('none');
      await advanced.tap();
      await expect(page.locator('#prior')).toBeHidden();
      await task.tap();
      await expect(page.locator('#direction')).toBeHidden();
      await task.tap();
      await advanced.tap();
      await expect(page.locator('#direction')).toHaveValue('j-');
      await expect(page.locator('#readout')).toHaveValue('0.038');
      await expect(page.locator('#prior')).toHaveValue('none');
      await expect(page.locator('#cancelButton')).toBeHidden();
    });
    await check('dwicorrect', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      const sidecar = { name: 'sub-01_dir-AP_dwi.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ PhaseEncodingDirection: 'j-', TotalReadoutTime: 0.05 })) };
      await page.locator('#imageInput').setInputFiles([...dwiSeries('sub-01_dir-AP_dwi'), sidecar]);
      await expect(page.locator('#fileInfo')).toHaveText('sub-01_dir-AP_dwi.nii');
      await expect(page.locator('#runButton')).toBeEnabled();
      // 13 volumes are too few for 3dSHORE, and without a reverse b0 there is no field.
      await expect(page.locator('#model')).toHaveValue('gp');
      await expect(page.locator('#fieldSource')).toHaveValue('none');
      // The sidecar has no multiband factor, so the input section asks; the answer must survive closing it.
      await page.locator('#multiband').fill('2');
      const input = page.locator('#inputSection > summary');
      await input.tap();
      await expect(page.locator('#multiband')).toBeHidden();
      await input.tap();
      await expect(page.locator('#multiband')).toHaveValue('2');
      const advanced = page.locator('#advancedSettings > summary');
      await advanced.tap();
      await page.locator('#iterations').fill('3');
      await advanced.tap();
      await expect(page.locator('#iterations')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#iterations')).toHaveValue('3');
      await expect(page.locator('#outlierType')).toHaveValue('both');
      const task = page.locator('#taskSection > summary');
      await task.tap();
      await expect(page.locator('#iterations')).toBeHidden();
      await task.tap();
      await expect(page.locator('#iterations')).toHaveValue('3');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('simcortex', async page => {
      const [example] = JSON.parse(await readFile(join(repoRoot, 'apps/simcortex/examples.json'), 'utf8'));
      const [asset] = example.files;
      const cache = process.env.EXAMPLE_ASSET_CACHE;
      const cachedAsset = cache && exampleCachePath(cache, asset.url);
      if (cachedAsset && existsSync(cachedAsset)) {
        await page.route(asset.url, route => route.fulfill({
          path: cachedAsset,
          headers: { 'access-control-allow-origin': '*' },
        }));
      }

      const input = page.locator('#imageInput');
      const file = page.locator('#fileInfo');
      const empty = page.locator('#emptyState');
      const run = page.locator('#runButton');
      const status = page.locator('#statusText');
      const progress = page.locator('#status progress');
      const cancel = page.locator('#cancelButton');
      const picker = page.locator('select[data-neurodesk-example]');
      const selector = page.locator('[data-neurodesk-examples]');

      await expect(status).toHaveText('Drag and drop files');
      await expect(empty).toBeVisible();
      await expect(file).toBeHidden();
      await expect(run).toBeDisabled();
      await expect(cancel).toBeHidden();
      await expect(picker).toBeEnabled();

      await input.setInputFiles({
        name: 'interface-t1.nii.gz',
        mimeType: 'application/gzip',
        buffer: syntheticNifti({ dims: [16, 16, 16], spacing: [1, 1, 1] }),
      });
      await expect(file).toHaveText('interface-t1.nii.gz');
      await expect(status).toHaveText('MRI loaded');
      await expect(run).toBeEnabled();
      const disclosure = page.locator('#inputSection > summary');
      await disclosure.tap();
      await expect(file).toBeHidden();
      await disclosure.tap();
      await expect(file).toBeVisible();
      await expect(file).toHaveText('interface-t1.nii.gz');

      // Hold only the first request so the busy state is observable before cancellation.
      let pendingExample;
      await page.route(asset.url, route => { pendingExample = route; }, { times: 1 });
      try {
        await picker.selectOption(example.id);
        await expect.poll(() => pendingExample?.request().url()).toBe(asset.url);
        await expect(selector).toHaveAttribute('data-example-state', 'loading');
        await expect(status).toHaveText('Loading example…');
        await expect(progress).toBeVisible();
        await expect(progress).toHaveJSProperty('position', -1);
        await expect(input).toBeDisabled();
        await expect(picker).toBeDisabled();
        await expect(run).toBeDisabled();
        await expect(file).toBeVisible();
        await expect(file).toHaveText('interface-t1.nii.gz');
        await cancel.tap();
        await expect(selector).toHaveAttribute('data-example-state', 'cancelled');
        await expect(status).toHaveText('Cancelled');
        await expect(cancel).toBeHidden();
        await expect(file).toBeVisible();
        await expect(file).toHaveText('interface-t1.nii.gz');
        await expect(empty).toBeHidden();
        await expect(run).toBeEnabled();
        await expect(input).toBeEnabled();
        await expect(picker).toBeEnabled();
        await expect(picker).toHaveValue('');
      } finally {
        await pendingExample?.abort().catch(() => {});
      }

      await selectExample(page, example.id);
      await expect(file).toBeVisible();
      await expect(file).toHaveText(asset.name);
      await expect(status).toHaveText('MRI loaded');
      await expect(run).toBeEnabled();
      await expect(cancel).toBeHidden();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');

      // Dropping a new file after loading an example offers Undo back to the example.
      const dropBytes = Array.from(syntheticNifti({ dims: [12, 12, 12], spacing: [1, 1, 1] }));
      await page.evaluate(bytes => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], 'dropped-t1.nii.gz', { type: 'application/gzip' }));
        document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      }, dropBytes);
      // SimCortex commits the filename only after staging the new preview.
      await expect(file).toHaveText('dropped-t1.nii.gz', { timeout: 60000 });
      const undo = page.locator('#status button', { hasText: 'Undo' });
      await expect(undo).toBeVisible();
      await undo.tap();
      await expect(file).toHaveText(asset.name, { timeout: 60000 });
      await expect(run).toBeEnabled();
    });
    await check('pipeline-builder', async page => {
      await expect(page.locator('#statusText')).toContainText('operations from the Neurodesk catalog', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await selectExample(page, 't1-segmentation');
      await expect(page.locator('#validationSummary')).toHaveText('Valid · 3 steps.');
      await page.getByRole('button', { name: 'brain', exact: true }).tap();
      const parameters = page.locator('#stepEditor details');
      await parameters.locator('summary').tap();
      await page.locator('#param-param_threshold').fill('0.3');
      await page.locator('#param-param_threshold').press('Enter');
      await expect(parameters).toHaveAttribute('open', '');
      const step = page.locator('#stepSection > summary');
      await step.tap();
      await expect(page.locator('#param-param_threshold')).toBeHidden();
      await step.tap();
      await expect(page.locator('#param-param_threshold')).toHaveValue('0.3');
      const pending = page.waitForEvent('download');
      await page.locator('#runButton').tap();
      const download = await pending;
      expect(download.suggestedFilename()).toBe('t1-segmentation.workflow.json');
      const template = JSON.parse(await readFile(join(repoRoot, 'apps/pipeline-builder/src/workflows/t1-segmentation.workflow.json'), 'utf8'));
      template.steps.brain.inputs.param_threshold = { constant: 0.3 };
      expect(JSON.parse(await readFile(await download.path(), 'utf8'))).toEqual(template);
    });
    await check('reproin', async page => {
      await page.locator('#dicomInput').setInputFiles({ name:'slice.dcm', mimeType:'application/dicom', buffer:Buffer.from('dicom') });
      await expect(page.locator('#runButton')).toBeEnabled();
      await page.locator('#optionsSection > summary').tap();
      await page.locator('#subject').fill('01');
      await page.locator('#shiftDates').check();
      await page.locator('#optionsSection > summary').tap();
      await expect(page.locator('#subject')).toBeHidden();
      await page.locator('#optionsSection > summary').tap();
      await expect(page.locator('#subject')).toHaveValue('01');
      await expect(page.locator('#shiftDates')).toBeChecked();
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('laynii', async page => {
      const rimBuf = syntheticNifti({
        dims: [16, 16, 16],
        spacing: [0.5, 0.5, 0.5],
        datatype: 'int16',
        qformCode: 0,
        sformCode: 0,
        value: (_i, x, y, z) => (
          z >= 2 && z < 14 && y >= 2 && y < 14 && x >= 3 && x <= 12
            ? (x === 3 ? 2 : x === 12 ? 1 : 3)
            : 0
        ),
        gzip: false,
      });
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await page.locator('#imageInput').setInputFiles({ name: 'interface_rim.nii', mimeType: 'application/octet-stream', buffer: rimBuf });
      await expect(page.locator('#fileInfo')).toContainText('interface_rim.nii · 16 × 16 × 16');
      await page.locator('#nrLayers').fill('4');
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#iterSmooth')).toBeHidden();
      await advanced.tap();
      await page.locator('#iterSmooth').fill('25');
      await page.locator('#thickness').check();
      await advanced.tap();
      await expect(page.locator('#iterSmooth')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#iterSmooth')).toHaveValue('25');
      await expect(page.locator('#thickness')).toBeChecked();
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('Cortical layers ready', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Equidistant layers (4)');
      await expect(page.locator('#resultList')).toContainText('Cortical thickness (mm)');
    });
    await check('aurora', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#threshold')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#threshold')).toHaveValue('0.5');
      await page.locator('#threshold').fill('0.6');
      await page.locator('#backend').selectOption('wasm');
      await advanced.tap();
      await expect(page.locator('#threshold')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#threshold')).toHaveValue('0.6');
      await expect(page.locator('#backend')).toHaveValue('wasm');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('instanseg', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#seedThreshold')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#seedThreshold')).toHaveValue('0.7');
      await page.locator('#pixelSize').fill('0.5');
      await page.locator('#seedThreshold').fill('0.6');
      await page.locator('#tileSize').selectOption('384');
      await page.locator('#backend').selectOption('wasm');
      await advanced.tap();
      await expect(page.locator('#seedThreshold')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#pixelSize')).toHaveValue('0.5');
      await expect(page.locator('#seedThreshold')).toHaveValue('0.6');
      await expect(page.locator('#tileSize')).toHaveValue('384');
      await expect(page.locator('#backend')).toHaveValue('wasm');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('blastct', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#backend')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#backend')).toHaveValue('auto');
      await page.locator('#backend').selectOption('wasm');
      await advanced.tap();
      await expect(page.locator('#backend')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#backend')).toHaveValue('wasm');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('brkraw', async page => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#space')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#space')).toHaveValue('subject_ras');
      await page.locator('#space').selectOption('scanner');
      await expect(page.locator('#subjectType')).toBeDisabled();
      await page.locator('#space').selectOption('subject_ras');
      await page.locator('#subjectType').selectOption('Quadruped');
      await page.locator('#subjectPose').selectOption('Head_Prone');
      await advanced.tap();
      await expect(page.locator('#space')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#space')).toHaveValue('subject_ras');
      await expect(page.locator('#subjectType')).toHaveValue('Quadruped');
      await expect(page.locator('#subjectPose')).toHaveValue('Head_Prone');
      await expect(page.locator('#outputSection')).not.toHaveAttribute('open', '');
    });
    await check('petpvc', async page => {
      const makeVol = (isMask) => syntheticNifti({
        dims: [12, 12, 12],
        spacing: [2, 2, 2],
        datatype: isMask ? 'int16' : 'float32',
        xyztUnits: 2,
        qformCode: 0,
        value: (_i, x, y, z) => {
          const inside = x >= 4 && x < 8 && y >= 4 && y < 8 && z >= 4 && z < 8;
          return isMask ? (inside ? 1 : 0) : (inside ? 15 : 2);
        },
        gzip: false,
      });
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles({ name: 'interface_pet.nii', mimeType: 'application/octet-stream', buffer: makeVol(false) });
      await expect(page.locator('#fileInfo')).toContainText('interface_pet.nii · 12 × 12 × 12');
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#maskInput').setInputFiles({ name: 'interface_parc.nii', mimeType: 'application/octet-stream', buffer: makeVol(true) });
      await expect(page.locator('#runButton')).toBeEnabled();
      await page.locator('#fwhmX').fill('4');
      await page.locator('#fwhmY').fill('4');
      await page.locator('#fwhmZ').fill('4');
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#iterations')).toBeHidden();
      await advanced.tap();
      await page.locator('#iterations').fill('6');
      await advanced.tap();
      await expect(page.locator('#iterations')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#iterations')).toHaveValue('6');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toHaveText('IY partial volume correction ready', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Corrected PET (IY)');
      await expect(page.locator('#resultList')).toContainText('Regional uptake (CSV)');
    });
    await check('aria-report', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#cmbThreshold')).toBeHidden();
      await advanced.tap();
      await page.locator('#cmbThreshold').fill('0.45');
      await advanced.tap();
      await expect(page.locator('#cmbThreshold')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#cmbThreshold')).toHaveValue('0.45');
      await selectExample(page, 'ds007522-longitudinal-flair-t2star');
      await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
      await expect(page.locator('#modeHint')).toContainText('Longitudinal ARIA-E');
    });
    await check('eeg-explorer', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#welchWindowSec')).toBeHidden();
      await advanced.tap();
      await page.locator('#welchWindowSec').fill('3');
      await advanced.tap();
      await expect(page.locator('#welchWindowSec')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#welchWindowSec')).toHaveValue('3');
      await page.locator('#highpassHz').fill('0.5');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#highpassHz')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#highpassHz')).toHaveValue('0.5');
    });
    await check('mt-mri', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#b1Factor')).toBeHidden();
      await advanced.tap();
      await page.locator('#b1Factor').fill('0.5');
      await advanced.tap();
      await expect(page.locator('#b1Factor')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#b1Factor')).toHaveValue('0.5');
      await page.locator('#mtTrMs').fill('25');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#mtTrMs')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#mtTrMs')).toHaveValue('25');
    });
    await check('myelin-water', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#chi2Factor')).toBeHidden();
      await advanced.tap();
      await page.locator('#chi2Factor').fill('1.05');
      await advanced.tap();
      await expect(page.locator('#chi2Factor')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#chi2Factor')).toHaveValue('1.05');
      await page.locator('#echoSpacingMs').fill('8');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#echoSpacingMs')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#echoSpacingMs')).toHaveValue('8');
    });
    await check('dsc-mri', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#oiThreshold')).toBeHidden();
      await advanced.tap();
      await page.locator('#oiThreshold').fill('0.08');
      await advanced.tap();
      await expect(page.locator('#oiThreshold')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#oiThreshold')).toHaveValue('0.08');
      await page.locator('#teMs').fill('35');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#teMs')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#teMs')).toHaveValue('35');
    });
    await check('cest-mri', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#smoothingParam')).toBeHidden();
      await advanced.tap();
      await page.locator('#smoothingParam').fill('0.99');
      await advanced.tap();
      await expect(page.locator('#smoothingParam')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#smoothingParam')).toHaveValue('0.99');
      await page.locator('#targetOffsetPpm').fill('2.0');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#targetOffsetPpm')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#targetOffsetPpm')).toHaveValue('2.0');
    });
    await check('lung-ct-densitometry', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#autoUpperHu')).toBeHidden();
      await advanced.tap();
      await page.locator('#autoUpperHu').fill('-250');
      await advanced.tap();
      await expect(page.locator('#autoUpperHu')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#autoUpperHu')).toHaveValue('-250');
      await page.locator('#aerationPreset').selectOption('custom');
      await page.locator('#hyperHu').fill('-850');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#hyperHu')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#hyperHu')).toHaveValue('-850');
    });
    await check('cartilage-t1rho', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#r2Threshold')).toBeHidden();
      await advanced.tap();
      await page.locator('#r2Threshold').fill('0.85');
      await advanced.tap();
      await expect(page.locator('#r2Threshold')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#r2Threshold')).toHaveValue('0.85');
      await page.locator('#timesMs').fill('0, 10, 20, 40, 80');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#timesMs')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#timesMs')).toHaveValue('0, 10, 20, 40, 80');
    });
    await check('fnirs-explorer', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#ppf')).toBeHidden();
      await advanced.tap();
      await page.locator('#ppf').fill('5.5');
      await advanced.tap();
      await expect(page.locator('#ppf')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#ppf')).toHaveValue('5.5');
      await page.locator('#highpassHz').fill('0.02');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#highpassHz')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#highpassHz')).toHaveValue('0.02');
    });
    await check('b1-b0-mapping', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#smoothingFwhmMm')).toBeHidden();
      await advanced.tap();
      await page.locator('#smoothingFwhmMm').fill('4');
      await advanced.tap();
      await expect(page.locator('#smoothingFwhmMm')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#smoothingFwhmMm')).toHaveValue('4');
      await page.locator('#tr2Ms').fill('120');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#tr2Ms')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#tr2Ms')).toHaveValue('120');
    });
    await check('r2star-iron', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#r2MaxS1')).toBeHidden();
      await advanced.tap();
      await page.locator('#r2MaxS1').fill('1800');
      await advanced.tap();
      await expect(page.locator('#r2MaxS1')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#r2MaxS1')).toHaveValue('1800');
      await page.locator('#echoTimesMs').fill('4, 8, 12, 16');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#echoTimesMs')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#echoTimesMs')).toHaveValue('4, 8, 12, 16');
    });
    await check('pc-flow', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#rrIntervalMs')).toBeHidden();
      await advanced.tap();
      await page.locator('#rrIntervalMs').fill('850');
      await advanced.tap();
      await expect(page.locator('#rrIntervalMs')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#rrIntervalMs')).toHaveValue('850');
      await page.locator('#vencCmS').fill('150');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#vencCmS')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#vencCmS')).toHaveValue('150');
    });
    await check('cardiac-cine', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#myocardialDensity')).toBeHidden();
      await advanced.tap();
      await page.locator('#myocardialDensity').fill('1.06');
      await advanced.tap();
      await expect(page.locator('#myocardialDensity')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#myocardialDensity')).toHaveValue('1.06');
      await page.locator('#heartRateBpm').fill('72');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#heartRateBpm')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#heartRateBpm')).toHaveValue('72');
    });
    await check('tumor-kinetics', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#minMeasurableMm')).toBeHidden();
      await advanced.tap();
      await page.locator('#minMeasurableMm').fill('5');
      await advanced.tap();
      await expect(page.locator('#minMeasurableMm')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#minMeasurableMm')).toHaveValue('5');
      await page.locator('#timepoints').fill('0, 30, 60');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#timepoints')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#timepoints')).toHaveValue('0, 30, 60');
    });
    await check('frap-kinetics', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advanced = page.locator('#advancedSettings > summary');
      await expect(page.locator('#driftCorrection')).toBeHidden();
      await advanced.tap();
      await page.locator('#driftCorrection').selectOption('rigid');
      await advanced.tap();
      await expect(page.locator('#driftCorrection')).toBeHidden();
      await advanced.tap();
      await expect(page.locator('#driftCorrection')).toHaveValue('rigid');
      await page.locator('#bleachDelaySec').fill('0.25');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#bleachDelaySec')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#bleachDelaySec')).toHaveValue('0.25');
    });
    await check('flim-phasor', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const fretSummary = page.locator('#fretSettings > summary');
      await expect(page.locator('#enableFret')).toBeHidden();
      await fretSummary.tap();
      await page.locator('#enableFret').selectOption('true');
      await fretSummary.tap();
      await expect(page.locator('#enableFret')).toBeHidden();
      await fretSummary.tap();
      await expect(page.locator('#enableFret')).toHaveValue('true');
      await page.locator('#intensityMin').fill('250');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#intensityMin')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#intensityMin')).toHaveValue('250');
    });
    await check('emg-explorer', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advSummary = page.locator('#advancedSettings > summary');
      await expect(page.locator('#tkeoK')).toBeHidden();
      await advSummary.tap();
      await page.locator('#tkeoK').fill('12');
      await advSummary.tap();
      await expect(page.locator('#tkeoK')).toBeHidden();
      await advSummary.tap();
      await expect(page.locator('#tkeoK')).toHaveValue('12');
      await page.locator('#lowCutHz').fill('30');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#lowCutHz')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#lowCutHz')).toHaveValue('30');
    });
    await check('radtract', async (page) => {
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      const advSummary = page.locator('#advancedSettings > summary');
      await expect(page.locator('#binWidth')).toBeHidden();
      await advSummary.tap();
      await page.locator('#binWidth').fill('0.05');
      await advSummary.tap();
      await expect(page.locator('#binWidth')).toBeHidden();
      await advSummary.tap();
      await expect(page.locator('#binWidth')).toHaveValue('0.05');
      await page.locator('#numParcels').fill('12');
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#numParcels')).toBeHidden();
      await page.locator('#taskSection > summary').tap();
      await expect(page.locator('#numParcels')).toHaveValue('12');
      await page.locator('#imageInput').setInputFiles(nifti('fa.nii'));
      await expect(page.locator('#fileInfo')).toContainText('fa.nii');
      await page.locator('#tractInput').setInputFiles(nifti('tract_mask.nii', 1));
      await expect(page.locator('#tractInfo')).toContainText('tract_mask.nii');
      await expect(page.locator('#parcellationType')).toHaveValue('geodesic');
      await expect(page.locator('#runButton')).toBeEnabled();
    });
    await check('rapidtide', async (page) => {
      const { makeSyntheticBoldNifti } = await import('../apps/rapidtide/test/offline.mjs');
      const boldBuf = makeSyntheticBoldNifti({ nx: 12, ny: 12, nz: 10, nt: 36, trSec: 2.0 });
      await expect(page.locator('#statusText')).toHaveText('Drag and drop files', { timeout: 60000 });
      await expect(page.locator('#technicalLog')).toHaveClass(/collapsed/);
      await expect(page.locator('#runButton')).toBeDisabled();
      await page.locator('#imageInput').setInputFiles({
        name: 'interface_bold.nii',
        mimeType: 'application/octet-stream',
        buffer: boldBuf,
      });
      await expect(page.locator('#fileInfo')).toContainText('interface_bold.nii', { timeout: 30000 });
      await expect(page.locator('#runButton')).toBeEnabled();
      const advSummary = page.locator('#advancedSettings > summary');
      await expect(page.locator('#corrWeighting')).toBeHidden();
      await advSummary.tap();
      await page.locator('#corrWeighting').selectOption('None');
      await page.locator('#despecklePasses').fill('0');
      await advSummary.tap();
      await expect(page.locator('#corrWeighting')).toBeHidden();
      await advSummary.tap();
      await expect(page.locator('#corrWeighting')).toHaveValue('None');
      await expect(page.locator('#despecklePasses')).toHaveValue('0');
      await page.locator('#passes').fill('2');
      await page.locator('#runButton').tap();
      await expect(page.locator('#statusText')).toContainText('Rapidtide complete', { timeout: 60000 });
      await expect(page.locator('#outputSection')).toHaveAttribute('open', '');
      await expect(page.locator('#resultList')).toContainText('Lag time (maxtime, s)');
      await expect(page.locator('#resultList')).toContainText('Max correlation (maxcorr, r)');
    });
  } finally {
    await ownedBrowser?.close();
    await ownedSite?.close();
  }
  if (failures.length) throw new Error(failures.join('\n'));
  requireChecked(checked, selection, 'Interface workflows');
}

if (isEntrypoint(import.meta.url)) {
  await runInterfaceWorkflows();
}
