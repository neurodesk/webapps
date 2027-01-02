#!/usr/bin/env node
// Runs the eight `site-catalog` checks against one shared static site server
// and shared Chromium instances while keeping standalone scripts intact.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { repoRoot } from './lib/apps-registry.mjs';
import { launchChromium } from '../test-utils/browser-launch.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { runElementsBrowser } from '../packages/components/scripts/test-elements-browser.mjs';
import { runShowcaseBrowser } from '../packages/components/scripts/test-showcase-browser.mjs';
import { runAutomationCatalog } from '../test/automation-catalog.smoke.mjs';
import { runWebmcpSmoke } from '../test/webmcp.smoke.mjs';
import { runWebmcpExamination } from '../test/webmcp-examination.smoke.mjs';
import { runAppHandoff } from '../test/app-handoff.smoke.mjs';
import { runLocalMounts } from '../test/local-mounts.smoke.mjs';

const site = await serveSite(join(repoRoot, 'dist'));
const plainBrowser = await launchChromium({ webgl: true, webgpu: true });
let flaggedBrowser;
try {
  console.log('::group::Check custom element browser behavior');
  await runElementsBrowser({ browser: plainBrowser });
  console.log('::endgroup::');

  console.log('::group::Check the component showcase boots in a browser');
  await runShowcaseBrowser({ browser: plainBrowser });
  console.log('::endgroup::');

  console.log('::group::Check passing files between apps in Chromium, Firefox and WebKit');
  execFileSync(process.execPath, [join(repoRoot, 'packages/components/scripts/test-handoff-browser.mjs')], {
    stdio: 'inherit',
  });
  console.log('::endgroup::');

  console.log('::group::Check published automation contracts and operation registration');
  await runAutomationCatalog({ origin: site.origin, browser: plainBrowser });
  console.log('::endgroup::');

  flaggedBrowser = await launchChromium({ webgpu: true, features: ['WebMCPTesting'] });
  try {
    console.log('::group::Check the WebMCP tools, agent prompts and Privacy statement at desktop and phone width');
    await runWebmcpSmoke({
      origin: site.origin,
      flaggedBrowser,
      plainBrowser,
      smokeAppsEnv: process.env.SMOKE_APPS,
    });
    console.log('::endgroup::');

    console.log("::group::Check that the person's own actions end the agent's examination and that its fetches stay inside what they allowed");
    await runWebmcpExamination({
      origin: site.origin,
      browser: flaggedBrowser,
      plainBrowser,
    });
    console.log('::endgroup::');
  } finally {
    await flaggedBrowser.close();
    flaggedBrowser = null;
  }

  console.log('::group::Hand an image from DICOM View to White matter lesions in Chromium, Firefox and WebKit');
  await runAppHandoff({ site });
  console.log('::endgroup::');

  console.log('::group::Check local folder mounting, persistence, save-back, and Phase 3 integrations');
  site.setIsolationHeaders(true);
  await runLocalMounts({ origin: site.origin, browser: plainBrowser });
  console.log('::endgroup::');
} finally {
  await flaggedBrowser?.close();
  await plainBrowser.close();
  await site.close();
}
