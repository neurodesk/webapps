#!/usr/bin/env node
// Runs the three `site-mobile` checks (interface workflows, image uploads, and
// mobile layouts) against one shared static site server and one Chromium instance.
import { join } from 'node:path';
import { repoRoot } from './lib/apps-registry.mjs';
import { launchChromium } from '../test-utils/browser-launch.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { runInterfaceWorkflows } from '../test/interface-workflows.smoke.mjs';
import { runImageUploads } from '../test/image-upload.smoke.mjs';
import { runMobileLayout } from '../test/mobile-layout.smoke.mjs';

const site = await serveSite(join(repoRoot, 'dist'));
const browser = await launchChromium({ webgl: true });
try {
  console.log('::group::Check interface workflows with image data');
  site.setIsolationHeaders(true);
  await runInterfaceWorkflows({
    origin: site.origin,
    browser,
    smokeAppsEnv: process.env.SMOKE_APPS,
  });
  console.log('::endgroup::');

  console.log('::group::Check unified scan pickers with DICOM series');
  // Exercise COI service-worker isolation on local runs, matching standalone image-upload checks.
  site.setIsolationHeaders(false);
  await runImageUploads({
    origin: site.origin,
    browser,
    smokeAppsEnv: '',
  });
  console.log('::endgroup::');

  console.log('::group::Check phone and tablet layouts and touch navigation');
  site.setIsolationHeaders(true);
  await runMobileLayout({
    origin: site.origin,
    browser,
    smokeAppsEnv: process.env.SMOKE_APPS,
  });
  console.log('::endgroup::');
} finally {
  await browser.close();
  await site.close();
}
