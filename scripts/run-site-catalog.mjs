#!/usr/bin/env node
// Runs the eight `site-catalog` checks against one shared static site server
// and shared Chromium instances while keeping standalone scripts intact.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { repoRoot } from './lib/apps-registry.mjs';
import { isEntrypoint, launchChromium } from '../test-utils/browser-launch.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { runElementsBrowser } from '../packages/components/scripts/test-elements-browser.mjs';
import { runShowcaseBrowser } from '../packages/components/scripts/test-showcase-browser.mjs';
import { runAutomationCatalog } from '../test/automation-catalog.smoke.mjs';
import { runWebmcpSmoke } from '../test/webmcp.smoke.mjs';
import { runWebmcpExamination } from '../test/webmcp-examination.smoke.mjs';
import { runAppHandoff } from '../test/app-handoff.smoke.mjs';
import { runLocalMounts } from '../test/local-mounts.smoke.mjs';

export const SITE_CATALOG_CHECKS = Object.freeze([
  {
    id: 'elements',
    title: 'Check custom element browser behavior',
    needsFlaggedBrowser: false,
    run: ({ plainBrowser }) => runElementsBrowser({ browser: plainBrowser }),
  },
  {
    id: 'showcase',
    title: 'Check the component showcase boots in a browser',
    needsFlaggedBrowser: false,
    run: ({ plainBrowser }) => runShowcaseBrowser({ browser: plainBrowser }),
  },
  {
    id: 'handoff-browser',
    title: 'Check passing files between apps in Chromium, Firefox and WebKit',
    needsFlaggedBrowser: false,
    run: () => {
      execFileSync(process.execPath, [join(repoRoot, 'packages/components/scripts/test-handoff-browser.mjs')], {
        stdio: 'inherit',
      });
    },
  },
  {
    id: 'automation-catalog',
    title: 'Check published automation contracts and operation registration',
    needsFlaggedBrowser: false,
    run: ({ site, plainBrowser }) => runAutomationCatalog({ origin: site.origin, browser: plainBrowser }),
  },
  {
    id: 'webmcp',
    title: 'Check the WebMCP tools, agent prompts and Privacy statement at desktop and phone width',
    needsFlaggedBrowser: true,
    run: ({ site, flaggedBrowser, plainBrowser, smokeAppsEnv }) => runWebmcpSmoke({
      origin: site.origin,
      flaggedBrowser,
      plainBrowser,
      smokeAppsEnv,
    }),
  },
  {
    id: 'webmcp-examination',
    title: "Check that the person's own actions end the agent's examination and that its fetches stay inside what they allowed",
    needsFlaggedBrowser: true,
    run: ({ site, flaggedBrowser, plainBrowser }) => runWebmcpExamination({
      origin: site.origin,
      browser: flaggedBrowser,
      plainBrowser,
    }),
  },
  {
    id: 'app-handoff',
    title: 'Hand an image from DICOM View to White matter lesions in Chromium, Firefox and WebKit',
    needsFlaggedBrowser: false,
    run: ({ site }) => runAppHandoff({ site }),
  },
  {
    id: 'local-mounts',
    title: 'Check local folder mounting, persistence, save-back, and Phase 3 integrations',
    needsFlaggedBrowser: false,
    run: ({ site, plainBrowser }) => {
      site.setIsolationHeaders(true);
      return runLocalMounts({ origin: site.origin, browser: plainBrowser });
    },
  },
]);

async function runSiteCatalog() {
  const site = await serveSite(join(repoRoot, 'dist'));
  const plainBrowser = await launchChromium({ webgl: true, webgpu: true });
  let flaggedBrowser = null;
  try {
    for (const check of SITE_CATALOG_CHECKS) {
      if (check.needsFlaggedBrowser && !flaggedBrowser) {
        flaggedBrowser = await launchChromium({ webgpu: true, features: ['WebMCPTesting'] });
      } else if (!check.needsFlaggedBrowser && flaggedBrowser) {
        await flaggedBrowser.close();
        flaggedBrowser = null;
      }
      console.log(`::group::${check.title}`);
      await check.run({
        site,
        plainBrowser,
        flaggedBrowser,
        smokeAppsEnv: process.env.SMOKE_APPS,
      });
      console.log('::endgroup::');
    }
  } finally {
    await flaggedBrowser?.close();
    await plainBrowser.close();
    await site.close();
  }
}

if (isEntrypoint(import.meta.url)) {
  await runSiteCatalog();
}
