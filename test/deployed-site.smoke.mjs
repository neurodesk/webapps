import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { launchChromium } from '../test-utils/browser-launch.mjs';
import { navigateDeployed } from '../test-utils/deployed-navigation.mjs';
import { waitForAppIsolation } from '../test-utils/deployed-isolation.mjs';
import { siteUnderTest } from '../test-utils/site-catalog.mjs';
import { verifyMuscleMapFullPipeline } from './musclemap-full-pipeline-smoke.mjs';
import { verifyMuscleMapThreads } from './multithreaded-ort-smoke.mjs';

const baseURL = process.env.BASE_URL;
if (!baseURL) throw new Error('BASE_URL is required (for example https://example.github.io/webapps/)');

const { apps } = await siteUnderTest();
const isolatedApps = [];
for (const app of apps) {
  const packageJson = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json'), 'utf8'));
  if (packageJson.neurodeskWebapp?.coiServiceWorker || packageJson.neurodeskWebapp?.static?.coiServiceWorker) isolatedApps.push(app);
}

const browser = await launchChromium();
try {
  for (const app of isolatedApps) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    const url = new URL(`${app.path}/`, baseURL.endsWith('/') ? baseURL : `${baseURL}/`).href;
    await navigateDeployed(page, url);
    await waitForAppIsolation(page, app.id, url);
    if (app.id === 'musclemap') {
      await verifyMuscleMapThreads(page, url);
      const pipeline = await verifyMuscleMapFullPipeline(page, url);
      console.log(`PASS ${app.id}: full pipeline used ${pipeline.requestedThreads} threads`);
    }
    if (errors.length) throw new Error(`${app.id}: browser errors: ${errors.join('; ')}`);
    console.log(`PASS ${app.id}: crossOriginIsolated at ${url}`);
    await context.close();
  }
} finally {
  await browser.close();
}
