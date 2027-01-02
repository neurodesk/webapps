#!/usr/bin/env node
// Runs the three `site-mobile` checks (interface workflows, image uploads, and
// mobile layouts) against one shared static site server and one Chromium instance.
import { join } from 'node:path';
import { repoRoot } from './lib/apps-registry.mjs';
import { isEntrypoint, launchChromium } from '../test-utils/browser-launch.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { runInterfaceWorkflows } from '../test/interface-workflows.smoke.mjs';
import { runImageUploads } from '../test/image-upload.smoke.mjs';
import { runMobileLayout } from '../test/mobile-layout.smoke.mjs';

export const SITE_MOBILE_CHECKS = Object.freeze([
  {
    id: 'interface-workflows',
    title: 'Check interface workflows with image data',
    isolationHeaders: true,
    run: ({ origin, browser, smokeAppsEnv }) => runInterfaceWorkflows({ origin, browser, smokeAppsEnv }),
  },
  {
    id: 'image-uploads',
    title: 'Check unified scan pickers with DICOM series',
    // Exercise COI service-worker isolation on local runs, matching standalone image-upload checks.
    isolationHeaders: false,
    run: ({ origin, browser }) => runImageUploads({ origin, browser, smokeAppsEnv: '' }),
  },
  {
    id: 'mobile-layout',
    title: 'Check phone and tablet layouts and touch navigation',
    isolationHeaders: true,
    run: ({ origin, browser, smokeAppsEnv }) => runMobileLayout({ origin, browser, smokeAppsEnv }),
  },
]);

async function runSiteMobile() {
  const site = await serveSite(join(repoRoot, 'dist'));
  const browser = await launchChromium({ webgl: true });
  try {
    for (const check of SITE_MOBILE_CHECKS) {
      console.log(`::group::${check.title}`);
      site.setIsolationHeaders(check.isolationHeaders);
      await check.run({
        origin: site.origin,
        browser,
        smokeAppsEnv: process.env.SMOKE_APPS,
      });
      console.log('::endgroup::');
    }
  } finally {
    await browser.close();
    await site.close();
  }
}

if (isEntrypoint(import.meta.url)) {
  await runSiteMobile();
}
