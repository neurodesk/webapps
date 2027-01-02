#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { loadAppsRegistry, repoRoot } from './lib/apps-registry.mjs';
import {
  CONSOLE_SELECTOR,
  HINT_MAX_CHARS,
  PRIMARY_SELECTOR,
  RENDERED_HINT_SELECTOR,
  RENDERED_SIDEBAR_SELECTOR,
  START_PAGE_SELECTOR,
  UPLOAD_INPUT_KINDS,
} from './lib/interface-contract.mjs';
import { verifyUploadPicker } from '../test-utils/upload-only.mjs';
import { exampleMenuOrder } from '../packages/components/src/elements/example-order.js';
import { loadAppExamples } from './lib/app-examples.mjs';
import { absentZarrKey, auditedExampleFiles, auditedOfflineFiles, loadVerifiedExampleCache, pythonIndexAnswers, pythonIndexProject } from './lib/example-asset-cache.mjs';
import { refuseOtherHostWebSockets, trackExternalRequests } from './lib/external-requests.mjs';
import { smokeApps } from './lib/smoke-apps.mjs';
import { captureInterface } from './lib/audit-capture.mjs';
import { startDeadline, trackPendingRequests } from './lib/pending-requests.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';

const { apps: selected } = smokeApps((await loadAppsRegistry()).apps);
const cacheDirectory = process.env.EXAMPLE_ASSET_CACHE;
const assetLock = cacheDirectory ? JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json'), 'utf8')) : null;
if (cacheDirectory) console.log(`Example source: checksum-verified-cache (${cacheDirectory}); every example file the audit imports must match the offline lock, with no missing-file network fallback`);
// One app at one width gets this long: 120 s for its example control, 180 s for the import and the rest for the checks.
const deadlineMs = Number(process.env.AUDIT_DEADLINE_MS ?? 420_000);
const cacheFiles = new Map();
const site = await serveSite(join(repoRoot, 'dist'), { files: cacheFiles });
const browser = await chromium.launch({ args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'] });
const output = process.env.INTERFACE_ARTIFACTS;
if (output) await mkdir(output, { recursive: true });
const results = [];
try {
  for (const app of selected) {
    const manifest = await loadAppExamples(app);
    // With the cache, what a page loads comes from it too and nothing may leave for another host.
    const offline = Boolean(cacheDirectory);
    const examples = exampleMenuOrder(manifest, offline);
    const offlineFiles = offline ? auditedOfflineFiles(app, assetLock) : [];
    const indexAnswers = pythonIndexAnswers(offlineFiles, assetLock?.assets);
    const cachedExamples = cacheDirectory
      ? await loadVerifiedExampleCache([...auditedExampleFiles(examples), ...offlineFiles], { directory: cacheDirectory, assets: assetLock.assets })
      : null;
    const cacheRedirects = new Map();
    for (const [url, asset] of cachedExamples ?? []) {
      const pathname = `/__verified-examples/${cacheFiles.size}`;
      cacheFiles.set(pathname, { path: asset.path, contentType: asset.contentType });
      cacheRedirects.set(url, `${site.origin}${pathname}`);
    }
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, isMobile: viewport.width < 600, hasTouch: viewport.width < 600 });
      // Exercise the same picker as a disconnected desktop installation.
      if (offline && manifest.some(example => example.files.some(file => file.publisher))) await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      // A failure names what the app was still waiting for: a stalled download leaves no other trace.
      // The context also sees the requests of workers and the service worker.
      const unfinished = trackPendingRequests(context);
      const refused = [];
      const pageErrors = [];
      // What still depends on the network: every request this run did not answer itself.
      const network = trackExternalRequests(context, site.origin);
      const exampleUrls = new Set(auditedExampleFiles(examples).map(file => file.url));
      page.on('pageerror', error => pageErrors.push(error.message));
      const result = { app: app.id, width: viewport.width, exampleSource: cachedExamples ? 'checksum-verified-cache' : 'hosted-network', failures: [] };
      let capturing = false;
      let restoreAtlasView;
      const deadline = startDeadline(deadlineMs, { pending: unfinished, close: () => context.close() });
      try {
        if (offline) {
          // Registered first, so the routes below take what the cache and the run itself answer.
          await context.route(url => /^https?:$/.test(url.protocol) && url.origin !== site.origin, route => {
            const url = route.request().url();
            network.answered(route.request());
            const index = indexAnswers.get(pythonIndexProject(url));
            if (index) {
              return route.fulfill({ body: index, contentType: 'application/vnd.pypi.simple.v1+json', headers: { 'access-control-allow-origin': '*' } });
            }
            if (absentZarrKey(examples, url)) {
              return route.fulfill({ status: 404, body: '', headers: { 'access-control-allow-origin': '*' } });
            }
            refused.push(url);
            return route.abort('blockedbyclient');
          });
          await refuseOtherHostWebSockets(context, site.origin, refused);
        }
        if (cachedExamples) {
          await context.route(url => cachedExamples.has(url.href), route => {
            network.answered(route.request());
            // A full DWI exceeds Chromium's DevTools message limit when fulfilled as base64.
            // Redirect only verified cache entries; the server streams their original bytes.
            return route.fulfill({
              status: 307,
              body: '',
              headers: {
                location: cacheRedirects.get(route.request().url()),
                'access-control-allow-origin': '*',
                'cross-origin-resource-policy': 'cross-origin',
              },
            });
          });
        }
        await context.route(/googletagmanager\.com|google-analytics\.com|cloudflareinsights\.com/, route => {
          network.answered(route.request());
          return route.fulfill({ body: '' });
        });
        const response = await page.goto(`${site.origin}/${app.path}/`, { waitUntil: 'domcontentloaded' });
        expect(response.status()).toBe(200);
        await expect(page.locator('.nd-app-bar:visible').first()).toBeVisible();
        // The workspace is the first screen: no start page, landing overlay or welcome modal.
        const startScreens = await page.locator(START_PAGE_SELECTOR).count();
        if (startScreens) result.failures.push('A start page or welcome modal covers the workspace; open straight into the workflow and move its copy to About');
        const enter = page.locator('#enterAppButton:visible, #landingLaunch:visible').first();
        if (await enter.count()) await enter.click();
        const workspace = page.getByRole('link', { name: 'Open Workspace', exact: true });
        if (await workspace.isVisible()) await workspace.click();
        const welcome = page.locator('#welcomeLater');
        if (await welcome.isVisible()) await welcome.click();
        // Allow the shell observer and disclosure transitions to settle after entry.
        await page.waitForTimeout(300);
        const bar = page.locator('.nd-app-bar:visible');
        const disclosure = bar.getByRole('button', { name: 'Menu', exact: true });
        if (viewport.width <= 1240) {
          await disclosure.click();
          await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
        }
        for (const name of ['About', 'Cite', 'Privacy']) await expect(bar.getByRole('button', { name, exact: true })).toHaveCount(1);
        await expect(bar.getByRole('button', { name: 'Standalone', exact: true })).toHaveCount(1);
        for (const name of ['More Apps', 'GitHub']) await expect(bar.getByRole('link', { name, exact: true })).toHaveCount(1);
        await expect(bar.locator('[data-neurodesk-theme-toggle]')).toHaveCount(1);
        if (viewport.width <= 1240) {
          await page.keyboard.press('Escape');
          await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
          await expect(bar.getByRole('button', { name: 'About', exact: true })).toHaveCount(0);
        }
        Object.assign(result, await page.evaluate(() => {
          const visible = node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
          const describe = node => node.id || node.textContent.trim().replace(/\s+/g, ' ').slice(0, 90);
          const actions = ['about', 'cite', 'privacy', 'more apps', 'more neurodesk webapps', 'github'];
          const sourceLink = [...document.querySelectorAll('.nd-app-bar a')].find(node => node.textContent.trim() === 'GitHub');
          const duplicates = [...document.querySelectorAll('button, a, [role="button"]')].filter(visible)
            .filter(node => !node.closest('.nd-app-bar') && actions.includes(
              (node.getAttribute('aria-label') || node.textContent || node.title).trim().toLowerCase()))
            .filter(node => node.textContent.trim().toLowerCase() !== 'github' || node.href === sourceLink?.href)
            .map(describe);
          const headings = [...document.querySelectorAll('.section-title[onclick], .subsection-title[onclick]')];
          const mouseOnly = headings.filter(node => !node.matches('button, summary') &&
            !(node.getAttribute('role') === 'button' && node.tabIndex >= 0 && node.hasAttribute('aria-expanded')));
          const disclosures = [...document.querySelectorAll('details')].filter(visible);
          const panels = [...document.querySelectorAll('.sidebar, .app-sidebar, .nd-imaging-controls, .control-panel')].filter(visible);
          return {
            bars: [...document.querySelectorAll('.nd-app-bar')].filter(visible).length,
            clippedNavigation: [...document.querySelectorAll('.nd-app-bar__action')].filter(visible).filter(node => {
              const rect = node.getBoundingClientRect();
              return rect.left < 0 || rect.right > document.documentElement.clientWidth + 1;
            }).map(describe),
            duplicates,
            legacyDisclosureCount: mouseOnly.length,
            mouseOnlyDisclosures: mouseOnly.filter(visible).map(describe),
            nativeDisclosures: disclosures.map(node => ({ title: describe(node.querySelector('summary') || node), open: node.open })),
            panels: panels.map(node => ({ id: describe(node).slice(0, 50), height: Math.round(node.getBoundingClientRect().height), scrollHeight: node.scrollHeight })),
            headings: [...document.querySelectorAll('h1, h2, h3, summary')].filter(visible).map(describe),
          };
        }));
        Object.assign(result, { workspace: await page.evaluate(({
          hintMax,
          desktop,
          consoleSelector,
          sidebarSelector,
          hintSelector,
          primarySelector,
        }) => {
          const visible = node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
          // Count a hint's own words; an inline info icon's tooltip is help on demand.
          const text = node => {
            const copy = node.cloneNode(true);
            for (const tip of copy.querySelectorAll('.nd-info-tooltip, .info-tooltip')) tip.remove();
            return copy.textContent.replace(/\s+/g, ' ').trim();
          };
          const failures = [];
          const footer = document.querySelector('footer#status');
          if (!footer || !visible(footer)) {
            failures.push('Status belongs in a visible <footer id="status"> at the bottom of the window');
          } else {
            if (!footer.querySelector('.nd-status-text')) failures.push('Status footer lacks .nd-status-text');
            if (!footer.querySelector('progress')) failures.push('Status footer lacks a native <progress>');
            const rect = footer.getBoundingClientRect();
            const bottom = Math.max(document.documentElement.clientHeight, window.innerHeight);
            if (desktop && Math.abs(bottom - rect.bottom) > 2) failures.push(`Status footer ends ${Math.round(bottom - rect.bottom)}px above the window bottom`);
            const sidebar = footer.closest('.nd-imaging-controls, .app-sidebar, #controls, aside');
            if (sidebar) failures.push('Status footer sits inside the sidebar; it spans the window');
          }
          if (document.querySelector('.sidebar-status')) failures.push('.sidebar-status is retired; status lives in the footer');
          const logs = [...document.querySelectorAll(consoleSelector)];
          if (!logs.length) failures.push('No technical log; append createConsole() below the viewer');
          for (const log of logs) {
            if (!log.classList.contains('collapsed')) failures.push(`Log "${text(log).slice(0, 40)}" starts open; technical logs start collapsed`);
          }
          const candidates = [...document.querySelectorAll(sidebarSelector)].filter(visible);
          // Count each sidebar once, even when an app nests one container inside another.
          const sidebars = candidates.filter(node => !candidates.some(other => other !== node && other.contains(node)));
          const hints = new Set();
          let primaries = 0;
          for (const sidebar of sidebars) {
            for (const node of sidebar.querySelectorAll(hintSelector)) {
              if (!visible(node) || node.closest('.nd-info-tooltip, .info-tooltip, [role="tooltip"], label, dialog')) continue;
              const words = text(node);
              if (words.length > hintMax) hints.add(`${words.length}: ${words.slice(0, 60)}…`);
            }
            primaries += [...sidebar.querySelectorAll(primarySelector)].filter(visible).length;
          }
          for (const hint of hints) failures.push(`Sidebar help over ${hintMax} characters (${hint}); use an nd-info-icon tooltip or About`);
          if (primaries > 1) failures.push(`${primaries} visible primary buttons in the sidebar; keep one and make the rest secondary`);
          return { failures, logs: logs.length, primaries, longHints: hints.size };
        }, {
          hintMax: HINT_MAX_CHARS,
          desktop: viewport.width >= 1024,
          consoleSelector: CONSOLE_SELECTOR,
          sidebarSelector: RENDERED_SIDEBAR_SELECTOR,
          hintSelector: RENDERED_HINT_SELECTOR,
          primarySelector: PRIMARY_SELECTOR,
        }) });
        result.failures.push(...result.workspace.failures);
        if (result.bars !== 1) result.failures.push(`Expected one shared app bar, found ${result.bars}`);
        if (result.legacyDisclosureCount > 0) {
          result.failures.push(`Mouse-only disclosure headings: ${result.legacyDisclosureCount}; use native disclosures or the shared button binding`);
        }
        if (result.clippedNavigation.length) result.failures.push(`Clipped navigation: ${result.clippedNavigation.join(', ')}`);
        if (viewport.width >= 600) {
          // The bar must keep the app title and version readable at every desktop width, not just the audit width.
          for (const width of [1280, 1024, 900]) {
            await page.setViewportSize({ width, height: viewport.height });
            await page.waitForTimeout(150);
            // The shell fits the bar in an animation frame after resize; a busy app delays that frame past any fixed wait.
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            const clipped = await page.evaluate(() => [...document.querySelectorAll('.nd-app-bar__identity')]
              .filter(node => node.checkVisibility())
              .flatMap(identity => [...identity.querySelectorAll('.nd-app-bar__title, .nd-app-bar__version')]
                .filter(node => node.getBoundingClientRect().right > identity.getBoundingClientRect().right + 1 || node.scrollWidth > node.clientWidth + 1)
                .map(node => node.textContent.trim())));
            if (clipped.length) result.failures.push(`App bar clips ${clipped.join(', ')} at ${width}px`);
            // The description shows whole or not at all, and never costs the action labels at 1280 px.
            const bar = await page.evaluate(() => {
              const visible = [...document.querySelectorAll('.nd-app-bar')].filter(node => node.checkVisibility());
              return {
                cutDescription: visible.some(node => [...node.querySelectorAll('.nd-app-bar__description')]
                  .some(description => description.checkVisibility() && description.scrollWidth > description.clientWidth + 1)),
                compact: visible.some(node => node.classList.contains('nd-app-bar--compact')),
              };
            });
            if (bar.cutDescription) result.failures.push(`App bar cuts the description at ${width}px`);
            if (bar.compact && width >= 1280) result.failures.push(`App bar drops action labels at ${width}px`);
          }
          await page.setViewportSize(viewport);
        }
        if (result.duplicates.length) result.failures.push(`Duplicate navigation: ${result.duplicates.join(', ')}`);
        const selector = page.locator('select[data-neurodesk-example]');
        if (examples.length === 0) {
          await verifyUploadPicker(page);
        } else {
          await expect(selector).toHaveCount(1);
          await expect(selector).toBeVisible();
          await expect(selector).toHaveAccessibleName('Input');
          // DICOMpare mounts its picker on From data; Zarro uses remote URLs.
          if (app.id === 'dicompare') await page.getByRole('button', { name: 'From data', exact: true }).click();
          const replacementInput = app.id === 'zarro' ? '#zarrUrl' : 'input[type="file"]';
          await expect.poll(() => selector.evaluate((select, input) =>
            Boolean(select.closest('nd-example-selector')?.uploadScope?.querySelector(input)), replacementInput),
          { message: `${app.id}: example upload scope must contain its replacement input` }).toBe(true);
          // Users should see the example before they are asked for their own image.
          await expect.poll(() => selector.evaluate((select, input) => {
            const replacement = select.closest('nd-example-selector')?.uploadScope?.querySelector(input);
            return Boolean(replacement && select.compareDocumentPosition(replacement) & Node.DOCUMENT_POSITION_FOLLOWING);
          }, replacementInput), { message: `${app.id}: example selector must precede its replacement input` }).toBe(true);
          const ids = await selector.locator('option').evaluateAll(options => options.map(option => option.value).filter(Boolean));
          expect(ids).toEqual(examples.map(example => example.id));
          const state = page.locator('[data-neurodesk-examples]');
          await expect(state).toHaveAttribute('data-example-state', 'idle');
          const gpuCapability = await page.evaluate(async () => {
            if (!navigator.gpu) return 'api-unavailable';
            return await navigator.gpu.requestAdapter() === null ? 'adapter-unavailable' : 'available';
          });
          const unsupportedMessage = async () => {
            const messages = await page.locator('#statusMsg:visible, #statusText:visible').allTextContents();
            return messages.find(message => /can[’']t initialize WebGPU/i.test(message)) ?? '';
          };
          await expect.poll(async () => {
            if (await selector.isEnabled()) return 'enabled';
            if (gpuCapability !== 'available' && await unsupportedMessage()) return 'unsupported';
            return 'waiting';
          }, { timeout: 120000 }).not.toBe('waiting');
          if (await selector.isDisabled()) {
            const message = await unsupportedMessage();
            expect(gpuCapability).not.toBe('available');
            expect(message).toMatch(/can[’']t initialize WebGPU/i);
            result.exampleImport = {
              status: 'skipped',
              example: examples[0].id,
              reason: message,
              capability: gpuCapability,
            };
            console.log(`SKIP ${app.id}/${viewport.width} example import: ${gpuCapability}; ${message}`);
          } else {
            // Each mobile panel resize can queue another full atlas draw on
            // SwiftShader. Use the slice view for the checks, then draw the
            // normal 3D view once for the full-page screenshot.
            if (output && app.id === 'tractstudio') {
              const view = name => page.locator('.nd-viewer-toolbar').getByRole('button', { name, exact: true });
              await view('Axial').click();
              await expect(view('Axial')).toHaveClass(/active/);
              restoreAtlasView = view('3D + Slices');
            }
            await selector.selectOption(examples[0].id);
            await expect.poll(() => state.getAttribute('data-example-state', { timeout: 180000 }), { timeout: 180000 }).not.toBe('loading');
            await expect(state).toHaveAttribute('data-example-state', 'ready');
            await expect(state).toHaveAttribute('data-example-id', examples[0].id);
            // The loaded example's tooltip must not change the control's name.
            await expect(selector).toHaveAccessibleName('Input');
            result.example = examples[0].id;
            result.exampleImport = { status: 'passed', example: examples[0].id };
          }
        }
        result.uploads = await page.locator('input[type="file"]').evaluateAll(inputs => inputs.map(input => ({
          id: input.id || input.name || 'unnamed file input',
          kind: input.dataset.neurodeskInput,
          accept: input.accept,
          multiple: input.multiple,
        })));
        for (const input of result.uploads) {
          if (!UPLOAD_INPUT_KINDS.includes(input.kind)) {
            result.failures.push(`${input.id}: declare data-neurodesk-input; scan fields must use image`);
          } else if (input.kind === 'image' && (input.accept || !input.multiple)) {
            result.failures.push(`${input.id}: use one multi-file NIfTI/DICOM picker without an accept filter, including extensionless DICOM`);
          }
        }
        const initialSections = await page.locator('[data-disclosure]').evaluateAll(nodes => nodes.map(node => ({ id: node.id, collapsed: node.classList.contains('collapsed') })));
        for (const toggle of await page.locator('[data-disclosure-toggle]').all()) {
          if (!await toggle.isVisible()) continue;
          const expanded = await toggle.getAttribute('aria-expanded');
          const panel = page.locator(`#${await toggle.getAttribute('aria-controls')}`);
          const values = () => panel.locator('input, select, textarea').evaluateAll(nodes => nodes.map(node => [node.id, node.value, node.checked]));
          const before = await values();
          await toggle.focus();
          await page.keyboard.press('Space');
          await expect(toggle).toHaveAttribute('aria-expanded', String(expanded !== 'true'));
          if (expanded === 'true') await expect(panel).toBeHidden();
          await page.keyboard.press('Enter');
          await expect(toggle).toHaveAttribute('aria-expanded', expanded);
          expect(await values()).toEqual(before);
        }
        await page.evaluate(states => states.forEach(({ id, collapsed }) => document.getElementById(id).classList.toggle('collapsed', collapsed)), initialSections);
        const summaries = page.locator('details > summary:visible');
        for (const summary of await summaries.all()) {
          if (!await summary.isVisible() || await summary.evaluate(node => Boolean(node.closest('[inert]')))) continue;
          const details = summary.locator('..');
          const wasOpen = await details.evaluate(node => node.open);
          await summary.focus();
          await page.keyboard.press('Enter');
          await expect.poll(() => details.evaluate(node => node.open)).toBe(!wasOpen);
          await page.keyboard.press('Space');
          await expect.poll(() => details.evaluate(node => node.open)).toBe(wasOpen);
        }
        if (restoreAtlasView) {
          await restoreAtlasView.click();
          await expect(restoreAtlasView).toHaveClass(/active/);
        }
        await page.evaluate(() => {
          document.activeElement?.blur();
          window.scrollTo(0, 0);
          document.querySelectorAll('body *').forEach(node => { node.scrollTop = 0; });
        });
        if (output) {
          capturing = true;
          await captureInterface(page, join(output, `${app.id}-${viewport.width}.png`), result, deadline);
        }
      } catch (error) {
        result.failures.push(deadline.failure ?? error.message);
        const example = page.locator('[data-neurodesk-examples]');
        try {
          if (await example.count()) result.failures.push(await example.locator('[role="status"]').textContent());
        } catch (diagnosticError) {
          result.failures.push(`Example diagnostics unavailable: ${diagnosticError.message}`);
        }
        if (!deadline.failure && unfinished.describe()) result.failures.push(unfinished.describe());
        if (pageErrors.length) result.failures.push(`Page errors: ${pageErrors.slice(0, 3).join(' | ')}`);
        if (output && !capturing && !deadline.failure) await page.screenshot({ path: join(output, `${app.id}-${viewport.width}-failure.png`), fullPage: true, timeout: 30000 }).catch(() => {});
      } finally {
        deadline.clear();
        result.externalRequestLog = await network.log();
        await context.close().catch(error => result.failures.push(`Context cleanup failed: ${error.message}`));
      }
      const sent = network.sent();
      result.externalRequests = {};
      for (const url of sent) result.externalRequests[url.host] = (result.externalRequests[url.host] ?? 0) + 1;
      result.hostedExampleRequests = sent.filter(url => exampleUrls.has(url.href) || exampleUrls.has(`${url.origin}${url.pathname}`)).length;
      if (cachedExamples && result.hostedExampleRequests) {
        result.failures.push(`${result.hostedExampleRequests} example requests went to the network although the verified cache holds their files`);
      }
      if (refused.length) {
        result.failures.push(`${app.id} runs offline in the audit, but requested what the verified cache does not hold: ${[...new Set(refused)].join(', ')}`);
      }
      if (offline && sent.length) {
        result.failures.push(`${app.id} runs offline in the audit, but ${sent.length} requests left for other hosts: ${[...new Set(sent.map(url => url.href))].join(', ')}`);
      }
      results.push(result);
      console.log(`${result.failures.length ? 'FAIL' : 'PASS'} ${app.id}/${viewport.width}: ${result.failures.join('; ') || 'single shared navigation'}; ${result.mouseOnlyDisclosures?.length ?? '?'} legacy disclosure headings`);
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await site.close();
  }
}
if (output) await writeFile(join(output, 'audit.json'), JSON.stringify(results, null, 2) + '\n');
if (results.some(result => result.failures.length)) process.exitCode = 1;
