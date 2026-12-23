#!/usr/bin/env node
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { serveSite } from '../test-utils/serve-site.mjs';
import { chromium, expect } from '@playwright/test';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { smokeApps } from '../scripts/lib/smoke-apps.mjs';
import { verifyMobileImageImport, verifyMobileMeasurement, verifyMobileMemoryCrash } from '../test-utils/mobile-imaging.mjs';

const dist = join(repoRoot, 'dist');
const { apps: appsUnderTest } = smokeApps((await loadAppsRegistry()).apps);
const { origin, close } = await serveSite(dist);
const browser = await chromium.launch({ headless: true, args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'] });
const failures = [];
const screenshotDir = process.env.MOBILE_SCREENSHOTS;
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
const viewports = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 844, height: 390 },
];

async function checkInformationAccessibility(page, app) {
  const originalViewport = page.viewportSize();
  // Class-toggled overlays can look closed while remaining in the accessibility
  // tree. A selector containing `.active` alone cannot catch that regression.
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    for (const action of ['About', 'Privacy', 'Cite']) {
      const control = page.locator('.nd-app-bar').getByRole('button', { name: action, exact: true });
      const container = page.locator(action === 'Cite'
        ? '.nd-app-dialog[data-dialog="cite"]'
        : `#${action.toLowerCase()}Modal`);
      await expect(container.getByRole('button')).toHaveCount(0);
      for (const dismiss of ['click', 'Escape']) {
        const menu = page.locator('.nd-app-bar:visible .nd-app-bar__disclosure');
        if (viewport.width <= 1240) await menu.click();
        await control.click();
        const close = container.getByRole('button', { name: /^(Close|×)$/ });
        await expect(close).toHaveCount(1);
        await expect(close).toBeFocused();
        if (dismiss === 'click') await close.click();
        else await page.keyboard.press('Escape');
        await expect(container.getByRole('button')).toHaveCount(0);
        await expect(viewport.width <= 1240 ? menu : control).toBeFocused();
        await page.keyboard.press('Tab');
        expect(await page.evaluate(() => Boolean(document.activeElement.closest('[inert]')))).toBe(false);
      }
    }
    console.log(`PASS ${app.id}/information-accessibility/${viewport.width}`);
  }
  await page.setViewportSize(originalViewport);
}

async function checkLayout(page, label) {
  const result = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const visible = element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const describe = element => element.id || `${element.tagName.toLowerCase()}.${String(element.className).trim().replaceAll(' ', '.')}`;
    const scrollableAncestor = element => {
      for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
        const rect = parent.getBoundingClientRect();
        if (['auto', 'scroll'].includes(getComputedStyle(parent).overflowX)
            && rect.left >= 0 && rect.right <= width + 1 && parent.scrollWidth > parent.clientWidth) return true;
      }
      return false;
    };
    return {
      pageOverflow: document.documentElement.scrollWidth > width + 1,
      dialogOverflow: [...document.querySelectorAll('.nd-dialog-body')].filter(visible)
        .filter(element => element.scrollWidth > element.clientWidth + 1).map(describe),
      overflow: [...document.querySelectorAll('body *')].filter(visible).filter(element => {
        const rect = element.getBoundingClientRect();
        return (rect.right > width + 1 || rect.left < -1) && !scrollableAncestor(element);
      }).slice(0, 8).map(describe),
      smallNavigation: [...document.querySelectorAll('.nd-app-bar__action')].filter(visible)
        .filter(element => element.getBoundingClientRect().width < 44 || element.getBoundingClientRect().height < 44).map(describe),
      distortedInfoIcons: [...document.querySelectorAll('.nd-info-icon')].filter(visible)
        .filter(element => Math.abs(element.getBoundingClientRect().width - element.getBoundingClientRect().height) > 1).map(describe),
      smallInputs: [...document.querySelectorAll('input:not([type]), input[type="text"], input[type="number"], input[type="url"], select, textarea')]
        .filter(visible).filter(element => Number.parseFloat(getComputedStyle(element).fontSize) < 16).map(describe),
      // The viewer's in-flow rows (toolbar, canvas, info line, console) must fit inside it and end above an
      // in-flow status bar; the viewer clips what does not, and the info line once ran under the status bar.
      viewerOverflow: [...document.querySelectorAll('.nd-imaging-workspace > .nd-imaging-viewer')].filter(visible).flatMap(viewer => {
        const status = viewer.parentElement.querySelector(':scope > .nd-imaging-status');
        const inFlow = element => ['static', 'relative'].includes(getComputedStyle(element).position);
        const statusTop = status && visible(status) && inFlow(status) ? status.getBoundingClientRect().top : Infinity;
        const limit = Math.min(viewer.getBoundingClientRect().bottom, statusTop);
        return [...viewer.children].filter(visible).filter(inFlow).map(child => [describe(child), Math.round(child.getBoundingClientRect().bottom - limit)])
          .filter(([, below]) => below > 1).map(([name, below]) => `${name} +${below}px`);
      }),
    };
  });
  const failed = result.pageOverflow || result.dialogOverflow.length || result.overflow.length || result.smallNavigation.length || result.distortedInfoIcons.length || result.smallInputs.length || result.viewerOverflow.length;
  if (failed) failures.push(`${label}: ${JSON.stringify(result)}`);
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${label.replaceAll('/', '-')}.png`), timeout: 30000 });
  console.log(`${failed ? 'FAIL' : 'PASS'} ${label}${failed ? ' ' + JSON.stringify(result) : ''}`);
}

try {
  for (const app of [{ id: 'catalog', path: '' }, ...appsUnderTest]) {
    const context = await browser.newContext({ viewport: viewports[1], isMobile: true, hasTouch: true });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    // Loading a viewer bundle or the Zarr fixture can take longer than a tap.
    page.setDefaultNavigationTimeout(30000);
    // This suite measures layout, not inference. Avoid blocking Chromium's
    // renderer on BrowserQC's automatic full sample segmentation.
    if (app.id === 'browserqc') {
      await context.route(/\/browserqc\/t1_crop\.nii\.gz$/, route => route.abort());
    }
    await context.route(/googletagmanager\.com|google-analytics\.com|analytics\.google\.com/,
      route => route.fulfill({ status: 200, body: '' }));
    try {
      const response = await page.goto(`${origin}/${app.path}${app.path ? '/' : ''}`, { waitUntil: 'domcontentloaded' });
      expect(response.status()).toBe(200);
      if (app.id === 'catalog') {
        await expect(page.locator('[data-app-card]').filter({ hasText: /\bexperimental\b/i })).toHaveCount(0);
      }
      if (app.id !== 'catalog') await expect(page.locator('.nd-app-bar:visible').first()).toBeVisible();
      for (const phase of ['entry', 'workspace']) {
        if (phase === 'workspace') {
          const enter = page.locator('#enterAppButton, #landingLaunch').filter({ visible: true }).first();
          if (await enter.count()) await enter.tap();
          if (app.id === 'dicompare') {
            const openWorkspace = page.getByRole('link', { name: 'Open Workspace', exact: true });
            if (await openWorkspace.isVisible()) await openWorkspace.tap();
            await expect(page.getByRole('button', { name: 'From data', exact: true })).toBeVisible();
          }
          const welcome = page.locator('#welcomeLater');
          if (await welcome.isVisible()) await welcome.tap();
          if (app.id !== 'catalog') await expect(page.locator('.nd-app-bar:visible')).toHaveCount(1);
        }
        for (const viewport of viewports) {
          await page.setViewportSize(viewport);
          await checkLayout(page, `${app.id}/${phase}/${viewport.width}`);
          if (app.id === 'catalog' && phase === 'entry' && viewport.width === 320) {
            await expect(page.locator('#app-search')).toBeInViewport({ ratio: 1 });
          }
          if (phase === 'entry') {
            const enter = page.locator('#enterAppButton, #landingLaunch').filter({ visible: true }).first();
            if (await enter.count()) await enter.tap({ trial: true });
          }
        }
      }
      if (app.id !== 'catalog') {
        await page.setViewportSize(viewports[0]);
        const theme = page.locator('.nd-app-bar:visible [data-neurodesk-theme-toggle]').first();
        const previous = await page.locator('html').getAttribute('data-neurodesk-theme');
        await theme.tap();
        await expect(page.locator('html')).not.toHaveAttribute('data-neurodesk-theme', previous);
        await checkLayout(page, `${app.id}/light/320`);
        for (const viewport of [viewports[0], viewports[3]]) {
          await page.setViewportSize(viewport);
          await page.locator('.nd-app-bar:visible .nd-app-bar__disclosure').tap();
          await page.locator('.nd-app-bar:visible button[title="Privacy"]').first().tap();
          const dialog = page.locator('dialog[open], .modal-overlay.active .modal, .nd-modal-overlay.active .nd-modal, [role="dialog"][aria-label="Privacy"]').last();
          await expect(dialog).toBeVisible();
          const bounds = await dialog.boundingBox();
          expect(bounds.y).toBeGreaterThanOrEqual(0);
          expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height + 1);
          await checkLayout(page, `${app.id}/privacy/${viewport.width}`);
          await dialog.locator('.modal-close, .nd-modal-close, .nd-dialog-close, .nd-app-dialog__close, [aria-label="Close privacy"]').first().tap();
          await expect(dialog).toBeHidden();
          await page.locator('.nd-app-bar:visible .nd-app-bar__disclosure').tap();
          await page.locator('.nd-app-bar:visible [data-neurodesk-shell-control="standalone"]').first().tap();
          const standalone = page.locator('#neurodeskStandaloneDialog');
          await expect(standalone).toBeVisible();
          await checkLayout(page, `${app.id}/standalone/${viewport.width}`);
          await standalone.getByRole('button', { name: 'Close', exact: true }).tap();
          await expect(standalone).toBeHidden();
        }
      }
      if (['calmar', 'musclemap', 'qsmbly', 'seedseg', 'spinalcordtoolbox', 'vesselboost'].includes(app.id)) {
        await checkInformationAccessibility(page, app);
      }
      if (app.id === 'qsmbly') {
        for (const viewport of [viewports[0], viewports[3]]) {
          await page.setViewportSize(viewport);
          for (const tab of ['viewer', 'console', 'controls']) {
            await page.locator(`.mobile-tab[data-tab="${tab}"]`).tap();
            await expect(page.locator('.app-container')).toHaveAttribute('data-mobile-tab', tab);
            await checkLayout(page, `${app.id}/${tab}/${viewport.width}`);
            if (tab === 'viewer') {
              const canvas = await page.locator('.viewer-canvas-wrapper').boundingBox();
              expect(canvas.height).toBeGreaterThanOrEqual(120);
              expect(canvas.y + canvas.height).toBeLessThanOrEqual(viewport.height);
            }
          }
        }
      }
      if (app.id === 'musclemap') {
        await verifyMobileImageImport(page);
        await checkLayout(page, `${app.id}/image-import/320`);
        await verifyMobileMemoryCrash(page, origin);
        console.log(`PASS ${app.id}/memory-crash/320`);
      }
      if (await page.locator('.nd-viewer-panel-grid:visible').count()) {
        // All three viewer panels must be square (height capped at 360px), inside the page width, and reachable by scrolling.
        for (const viewport of [{ width: 375, height: 667 }, { width: 667, height: 375 }]) {
          await page.setViewportSize(viewport);
          const panels = await page.locator('.nd-viewer-panel-grid:visible .nd-viewer-panel:visible').evaluateAll((nodes) => nodes.map((node) => {
            const rect = node.getBoundingClientRect();
            return { width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom + window.scrollY, page: document.documentElement.scrollHeight };
          }));
          expect(panels).toHaveLength(3);
          for (const panel of panels) {
            expect(panel.width).toBeGreaterThanOrEqual(200);
            expect(panel.height).toBeGreaterThanOrEqual(Math.min(panel.width, 360) - 3);
            expect(panel.height).toBeLessThanOrEqual(panel.width + 1);
            expect(panel.right).toBeLessThanOrEqual(viewport.width + 1);
            expect(panel.bottom).toBeLessThanOrEqual(panel.page + 1);
          }
          console.log(`PASS ${app.id}/panels/${viewport.width}x${viewport.height}`);
        }
      }
      if (app.id === 'zarro') {
        await verifyMobileMeasurement(page, origin);
        await checkLayout(page, `${app.id}/touch-measurement/390`);
      }
    } catch (error) {
      failures.push(`${app.id}: ${error.message}`);
      console.error(`FAIL ${app.id}: ${error.message}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  await close();
}
if (failures.length) throw new Error(`Mobile failures:\n${failures.join('\n')}`);
console.log(`Mobile layouts and touch navigation passed for ${appsUnderTest.length} apps and the catalog.`);
