import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { DIALOG_FORBIDDEN } from '../scripts/lib/standalone.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { siteUnderTest } from '../test-utils/site-catalog.mjs';

// The shell module draws the bar, on the document the isolation service worker reloads, and
// imports the Standalone dialog on the first click: on a cold load of the deployed host either
// can outlast the 5 s default. Deployed hosts also see an occasional COI reload or CDN stall,
// so verifyApp retries once on live BASE_URL runs and logs a warning when a retry was needed.
const STARTUP_TIMEOUT = 60000;
const MAX_ATTEMPTS = process.env.BASE_URL ? 2 : 1;

export function expectedComputeServerHeading(computeServer) {
  if (computeServer.runner === 'slurm') return 'Compute server · Slurm cluster';
  if (computeServer.gpu === 'required') return 'Compute server · Linux with NVIDIA GPU';
  if (computeServer.gpu === 'optional') return 'Compute server · Linux with Docker (optional NVIDIA GPU)';
  return 'Compute server · Linux with Docker';
}

async function waitForStableIsolation(page) {
  if (!process.env.BASE_URL) return;
  // Wait for coi-serviceworker's reload to settle before clicking the Standalone button;
  // clicking mid-reload drops the click and hangs until the 60 s dialog timeout.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const settled = await page.evaluate(() => Boolean(
        window.crossOriginIsolated
        || !navigator.serviceWorker
        || (document.readyState !== 'loading' && !document.querySelector('script[src*="coi-serviceworker.js"]')),
      ));
      if (settled) return;
    } catch {
      // Expected while the COI service worker reloads the document.
    }
    await page.waitForTimeout(250);
  }
}

async function verifyApp(browser, app, { base, catalog, suiteReleases }) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.context().route(/googletagmanager\.com|google-analytics\.com/, route => route.fulfill({ body: '' }));
    if (app.id === 'browserqc') await page.context().route(/\/sub-000103_acq-standard_T1w\.nii\.gz$/, route => route.abort());
    const response = await page.goto(new URL(`${app.path}/`, base).href, { waitUntil: 'domcontentloaded' });
    assert.ok(response?.ok(), `${app.id} page must load`);
    await waitForStableIsolation(page);
    const bar = page.locator('.nd-app-bar:visible').first();
    await expect(bar, `${app.id}: the app bar (.nd-app-bar) must appear within ${STARTUP_TIMEOUT / 1000} s`).toBeVisible({ timeout: STARTUP_TIMEOUT });
    const enter = page.locator('#enterAppButton:visible, #landingLaunch:visible').first();
    if (await enter.count()) await enter.click();
    const workspace = page.getByRole('link', { name: 'Open Workspace', exact: true });
    if (await workspace.isVisible()) await workspace.click();
    const welcome = page.locator('#welcomeLater');
    if (await welcome.isVisible()) await welcome.click();
    await expect(bar.getByRole('link', { name: /lightNIIng/i })).toHaveCount(0);
    let releaseStyles;
    let stylesheetRequest;
    if (app.id === 'calmar') {
      const stylesReady = new Promise(resolve => { releaseStyles = resolve; });
      await page.context().route('**/shell-adapters/components/styles/imaging-workspace.css', async route => {
        await stylesReady;
        await route.continue();
      });
      stylesheetRequest = page.context().waitForEvent('request', request => request.url().endsWith('/shell-adapters/components/styles/imaging-workspace.css'));
    }
    await bar.getByRole('button', { name: 'Standalone', exact: true }).click();
    const dialog = page.locator('#neurodeskStandaloneDialog');
    if (stylesheetRequest) {
      try {
        await stylesheetRequest;
        await expect(dialog).toBeHidden();
      } finally {
        releaseStyles();
      }
    }
    await expect(dialog, `${app.id}: the Standalone dialog (#neurodeskStandaloneDialog) must open within ${STARTUP_TIMEOUT / 1000} s`).toBeVisible({ timeout: STARTUP_TIMEOUT });
    await expect(dialog).not.toContainText(DIALOG_FORBIDDEN);
    const sections = await dialog.locator('section > h3').allTextContents();
    const downloads = catalog.apps[app.id].downloads;
    assert.equal(sections.includes('Command line'), downloads.length > 0, `${app.id}: lists a command line exactly when it has released one`);
    const computeServer = catalog.apps[app.id].computeServer;
    const pacsGateway = catalog.apps[app.id].pacsGateway;
    if (computeServer) {
      assert.equal(sections[0], expectedComputeServerHeading(computeServer));
      await expect(dialog.locator('#standalone-compute')).toBeVisible();
    } else if (catalog.apps[app.id].containers.length) {
      assert.equal(sections[0], 'Neurodesk containers');
    }
    if (pacsGateway) {
      assert.equal(sections.at(-1), 'PACS archive');
      await expect(dialog.locator('#standalone-pacs')).toBeVisible();
    }
    const appScanners = catalog.apps[app.id].scanners;
    const scanner = dialog.locator('section[aria-labelledby="standalone-scanners"]');
    await expect(scanner).toHaveCount(appScanners ? 1 : 0);
    if (appScanners) {
      if (downloads.length) assert.ok(sections.indexOf('MRI scanner console') < sections.indexOf('Command line'));
      if (appScanners.openrecon) {
        await expect(scanner).toContainText(`Run the ${appScanners.openrecon.label} container on the MRI scanner console`);
        await expect(scanner.getByRole('link', { name: 'Siemens teamplay C2P exchange' })).toHaveAttribute('href', 'https://webclient.us.api.teamplay.siemens-healthineers.com/c2p');
        await expect(scanner.getByRole('link', { name: 'neurodesk/openrecon', exact: true })).toHaveAttribute('href', 'https://github.com/neurodesk/openrecon/');
        await expect(scanner.getByRole('link', { name: `${appScanners.openrecon.label} recipe` })).toHaveAttribute('href', `https://github.com/neurodesk/openrecon/tree/main/recipes/${appScanners.openrecon.recipe}`);
      }
      for (const platformId of ['pride', 'signaworks']) {
        const entry = appScanners[platformId];
        if (!entry) continue;
        const meta = catalog.scanners?.[platformId];
        if (entry.distribution === 'adapter-and-cli') {
          if (meta?.adapter?.url) {
            await expect(scanner.locator(`a[href="${meta.adapter.url}"]`)).toHaveCount(1);
          } else if (meta?.toolsBundle?.url) {
            await expect(scanner.locator(`a[href="${meta.toolsBundle.url}"]`)).toHaveCount(1);
          }
          if (meta?.catalogUrl) {
            await expect(scanner.locator(`a[href="${meta.catalogUrl}"]`).first()).toBeVisible();
          }
          if (meta?.releaseUrl) {
            await expect(scanner.locator(`a[href="${meta.releaseUrl}"]`)).toHaveCount(1);
          }
          const target = platformId === 'pride' ? 'windows-x64' : 'linux-x64';
          const cli = downloads.find((item) => item.kind === 'cli' && item.platform === target);
          const archiveName = cli?.url.split('/').at(-1);
          if (archiveName) {
            await expect(scanner).toContainText(archiveName);
          }
        } else if (entry.download?.url) {
          await expect(scanner.locator(`a[href="${entry.download.url}"]`)).toHaveCount(1);
        }
      }
    }
    const links = await dialog.locator('a').evaluateAll(elements => elements.map(element => element.href));
    if (computeServer?.download) {
      assert.ok(links.includes(computeServer.download.url), `${app.id}: missing compute-server download`);
    }
    if (pacsGateway?.download) {
      assert.ok(links.includes(pacsGateway.download.url), `${app.id}: missing PACS gateway download`);
    }
    for (const download of downloads) assert.ok(links.includes(download.url), `${app.id}: missing visible ${download.platform} download ${download.url}`);
    assert.ok(links.every(href => !suiteReleases.some(release => href.includes(`/releases/download/${release}-v`))), `${app.id}: links a desktop suite instead of its own release`);
  } finally {
    await context.close();
  }
}

async function main() {
  const { apps, siteDir } = await siteUnderTest();
  const catalog = JSON.parse(await readFile(join(repoRoot, 'registry/standalone.json')));
  const suiteReleases = (await loadAppsRegistry()).site.catalogs.map(entry => entry.desktop.release);
  const server = process.env.BASE_URL ? null : await serveSite(siteDir);
  const base = `${(process.env.BASE_URL || server.origin).replace(/\/$/, '')}/`;
  const browser = await chromium.launch({ headless: true });
  try {
    for (const app of apps) {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          await verifyApp(browser, app, { base, catalog, suiteReleases });
          if (attempt > 1) {
            console.log(`::warning title=Standalone download smoke retry::${app.id} passed on attempt ${attempt}`);
          }
          console.log(`PASS ${app.id}: its own released downloads are visible`);
          break;
        } catch (error) {
          if (attempt === MAX_ATTEMPTS) throw error;
          console.warn(`RETRY ${app.id} (attempt ${attempt}/${MAX_ATTEMPTS} failed): ${error.message}`);
        }
      }
    }
  } finally {
    await browser.close();
    await server?.close();
  }
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isEntrypoint(import.meta.url)) {
  await main();
}
