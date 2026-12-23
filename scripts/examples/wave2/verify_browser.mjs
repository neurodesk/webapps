#!/usr/bin/env node
/**
 * Local Playwright verifier for staged Wave 2 example bundles.
 *
 * Serves pre-built apps from D:\Temp\audit-site-dist (or --dist) alongside staged
 * files from D:\Temp\hf-wave2-staging (or --staging) on loopback with COOP/COEP
 * headers, intercepts `<app>/examples.json` with each bundle's `suggestedExample`,
 * loads the example through the real UI (or direct file inputs for upload-only apps),
 * and optionally triggers the primary Run action to verify functional/scientific fit.
 *
 * Usage:
 *   node scripts/examples/wave2/verify_browser.mjs --bundle D:\Temp\hf-wave2-staging\examples-wave2\plasmid-verify\puc19-nanopore
 *   node scripts/examples/wave2/verify_browser.mjs --apps plasmid-verify,vcf-inspect,histo2mri --run
 *   node scripts/examples/wave2/verify_browser.mjs --all --run --out D:\Temp\hf-wave2-cache\browser-report.json
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { serveSite } from '../../../test-utils/serve-site.mjs';

if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync('D:/caches/ms-playwright')) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = 'D:/caches/ms-playwright';
}

const defaultStaging = process.platform === 'win32'
  ? 'D:/Temp/hf-wave2-staging'
  : existsSync('/mnt/d/Temp/hf-wave2-staging')
    ? '/mnt/d/Temp/hf-wave2-staging'
    : join(process.env.TMPDIR || '/var/tmp', 'hf-wave2-staging');
const defaultDist = process.platform === 'win32'
  ? 'D:/Temp/audit-site-dist'
  : existsSync('/mnt/d/Temp/audit-site-dist')
    ? '/mnt/d/Temp/audit-site-dist'
    : join(process.cwd(), 'dist');

const { values } = parseArgs({
  options: {
    dist: { type: 'string', default: defaultDist },
    staging: { type: 'string', default: defaultStaging },
    bundle: { type: 'string' },
    apps: { type: 'string' },
    all: { type: 'boolean', default: false },
    run: { type: 'boolean', default: true },
    'no-run': { type: 'boolean', default: false },
    timeout: { type: 'string', default: '90000' },
    out: { type: 'string' },
    concurrency: { type: 'string', default: '3' },
  },
});

const shouldRun = values['no-run'] ? false : values.run;
const timeoutMs = Number(values.timeout) || 90000;
const distRoot = resolve(values.dist);
const stagingRoot = resolve(values.staging);
const wave2Root = join(stagingRoot, 'examples-wave2');

function discoverBundles() {
  if (values.bundle) {
    return [resolve(values.bundle)];
  }
  if (!existsSync(wave2Root)) return [];
  const filterApps = values.apps ? new Set(values.apps.split(',').map(s => s.trim()).filter(Boolean)) : null;
  const results = [];
  for (const appEntry of readdirSync(wave2Root, { withFileTypes: true })) {
    if (!appEntry.isDirectory()) continue;
    if (filterApps && !filterApps.has(appEntry.name)) continue;
    const appDir = join(wave2Root, appEntry.name);
    for (const exEntry of readdirSync(appDir, { withFileTypes: true })) {
      if (!exEntry.isDirectory()) continue;
      const exDir = join(appDir, exEntry.name);
      if (existsSync(join(exDir, 'provenance.json'))) {
        results.push(exDir);
      }
    }
  }
  return results.sort();
}

function collectStagedFilesMap(bundles) {
  const map = new Map();
  for (const dir of bundles) {
    const prov = JSON.parse(readFileSync(join(dir, 'provenance.json'), 'utf8'));
    for (const file of prov.files || []) {
      const rel = file.path || file.name;
      const abs = join(dir, rel);
      const urlPath = '/__wave2__/' + relative(stagingRoot, abs).replace(/\\/g, '/');
      map.set(urlPath, abs);
    }
  }
  return map;
}

function buildInjectedExample(prov, bundleDir, origin) {
  const base = structuredClone(prov.suggestedExample || {});
  base.id = base.id || prov.exampleId;
  base.label = base.label || prov.title;
  base.description = base.description || prov.processing || prov.title;
  base.expectedResult = base.expectedResult || 'Verified staged Wave 2 example output.';
  base.license = base.license || prov.license;
  const provByKey = new Map();
  for (const f of prov.files || []) {
    provByKey.set(f.path || f.name, f);
    provByKey.set(f.name, f);
  }
  const files = (base.files && base.files.length ? base.files : prov.files || []).map(f => {
    const match = provByKey.get(f.path || f.name) || provByKey.get(f.name) || f;
    const rel = match.path || match.name;
    const abs = join(bundleDir, rel);
    const urlPath = '/__wave2__/' + relative(stagingRoot, abs).replace(/\\/g, '/');
    const clean = { ...f };
    delete clean.publisher;
    delete clean.stagedRelativePath;
    clean.url = `${origin}${urlPath}`;
    clean.bytes = match.bytes;
    clean.sha256 = match.sha256;
    return clean;
  });
  base.files = files;
  return base;
}

async function verifyBundle(browser, origin, bundleDir) {
  const prov = JSON.parse(readFileSync(join(bundleDir, 'provenance.json'), 'utf8'));
  const appId = prov.app;
  const appDist = join(distRoot, appId);
  const result = {
    app: appId,
    exampleId: prov.exampleId,
    bundleDir,
    totalBytes: prov.totalBytes,
    distPresent: existsSync(appDist),
    loaded: false,
    ran: false,
    loadMs: null,
    runMs: null,
    statusText: '',
    pageErrors: [],
    consoleErrors: [],
    notes: [],
    verdict: 'SKIP',
  };

  if (!result.distPresent) {
    result.notes.push(`App dist missing at ${appDist} (non-Windows or unbuilt app)`);
    return result;
  }

  const injected = buildInjectedExample(prov, bundleDir, origin);
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', err => result.pageErrors.push(String(err)));
  page.on('console', msg => {
    if (msg.type() === 'error') result.consoleErrors.push(msg.text());
  });

  await page.route(`**/${appId}/examples.json`, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify([injected]),
    });
  });

  try {
    await page.goto(`${origin}/${appId}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const enter = page.locator('#enterAppButton:visible, #landingLaunch:visible').first();
    if (await enter.count()) await enter.click().catch(() => {});
    const workspace = page.getByRole('link', { name: 'Open Workspace', exact: true });
    if (await workspace.isVisible().catch(() => false)) await workspace.click().catch(() => {});
    const welcome = page.locator('#welcomeLater');
    if (await welcome.isVisible().catch(() => false)) await welcome.click().catch(() => {});

    const selector = page.getByRole('combobox', { name: 'Input', exact: true });
    const hasSelector = await selector.isVisible({ timeout: 10000 }).catch(() => false);

    if (hasSelector) {
      await selector.waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('select[aria-label="Input"], nd-example-selector select');
          return el && !el.disabled && el.options.length > 1;
        },
        null,
        { timeout: 30000 }
      ).catch(() => {});

      const optionExists = await selector.evaluate((el, id) => [...el.options].some(o => o.value === id), injected.id);
      if (optionExists) {
        const loadStart = Date.now();
        await selector.selectOption(injected.id);
        const stateHost = page.locator('[data-neurodesk-examples]');
        await page.waitForFunction(
          () => {
            const el = document.querySelector('[data-neurodesk-examples]');
            if (!el) return false;
            const st = el.getAttribute('data-example-state');
            return st === 'ready' || st === 'error';
          },
          null,
          { timeout: timeoutMs }
        );
        const finalState = await stateHost.getAttribute('data-example-state');
        result.loadMs = Date.now() - loadStart;
        if (finalState === 'ready') {
          result.loaded = true;
          result.loadMethod = 'selector';
        } else {
          const errText = await page.locator('footer#status').innerText().catch(() => '');
          result.selectorError = errText || 'example-state=error';
          result.notes.push(`example-state=error: ${errText}`);
        }
      } else {
        result.notes.push(`Injected option ${injected.id} not present in selector (app may bundle examples.json)`);
      }
    }

    // Fallback: direct file upload via <input type="file"> ONLY when the selector did not error
    if (!result.loaded && !result.selectorError) {
      const inputs = page.locator('input[type="file"]:not([webkitdirectory])');
      const count = await inputs.count();
      if (count > 0) {
        const fileEntries = (prov.files || []).map(f => ({
          role: (f.role || '').toLowerCase(),
          path: join(bundleDir, f.path || f.name),
          name: f.name,
        }));
        const loadStart = Date.now();
        if (count === 1) {
          const isMultiple = await inputs.first().evaluate(el => el.multiple);
          await inputs.first().setInputFiles(isMultiple ? fileEntries.map(f => f.path) : fileEntries[0].path);
        } else {
          const assigned = new Set();
          for (let i = 0; i < count; i++) {
            const inp = inputs.nth(i);
            const meta = await inp.evaluate(el => ({
              id: (el.id || '').toLowerCase(),
              name: (el.name || '').toLowerCase(),
              role: (el.getAttribute('data-role') || el.getAttribute('data-input-role') || '').toLowerCase(),
              accept: (el.accept || '').toLowerCase(),
              multiple: el.multiple,
            }));
            const matches = fileEntries.filter(f => {
              if (assigned.has(f.path)) return false;
              if (meta.role && f.role && meta.role === f.role) return true;
              if (f.role && (meta.id.includes(f.role) || meta.name.includes(f.role))) return true;
              const ext = '.' + f.name.split('.').pop().toLowerCase();
              if (meta.accept && meta.accept.includes(ext)) return true;
              return false;
            });
            if (matches.length) {
              const chosen = meta.multiple ? matches : [matches[0]];
              await inp.setInputFiles(chosen.map(c => c.path));
              chosen.forEach(c => assigned.add(c.path));
            }
          }
          // Assign any remaining unassigned files to remaining inputs in order
          const remaining = fileEntries.filter(f => !assigned.has(f.path));
          for (let i = 0; i < count && remaining.length; i++) {
            const inp = inputs.nth(i);
            const hasFiles = await inp.evaluate(el => el.files && el.files.length > 0);
            if (!hasFiles) {
              const next = remaining.shift();
              await inp.setInputFiles(next.path);
            }
          }
        }
        await page.waitForTimeout(1500);
        result.loadMs = Date.now() - loadStart;
        result.loaded = true;
        result.loadMethod = 'fallback-upload';
        result.notes.push('Loaded via direct file input fallback');
      }
    }

    // Small settle wait for viewers/previews
    await page.waitForTimeout(800);
    result.statusText = (await page.locator('footer#status').innerText().catch(() => '')).trim();

    if (shouldRun && result.loaded) {
      const primary = page.locator('button.nd-btn-primary:visible').first();
      const hasPrimary = (await primary.count()) > 0;
      const canClick = hasPrimary && await primary.isVisible().catch(() => false) && await primary.isEnabled().catch(() => false);
      if (canClick) {
        const runStart = Date.now();
        await primary.click();
        // Wait for footer status to settle or output section / results / canvas to populate
        let timedOut = false;
        await page.waitForFunction(
          () => {
            const footer = document.querySelector('footer#status');
            const cancelBtn = footer?.querySelector('button[aria-label*="Cancel"], button.nd-status-cancel');
            const progress = footer?.querySelector('progress');
            const running = (cancelBtn && !cancelBtn.hidden && getComputedStyle(cancelBtn).display !== 'none')
              || (progress && !progress.hidden && getComputedStyle(progress).display !== 'none' && progress.value < progress.max);
            return !running;
          },
          null,
          { timeout: timeoutMs }
        ).catch(() => {
          timedOut = true;
          result.notes.push(`Run timed out after ${timeoutMs}ms`);
        });
        await page.waitForTimeout(1000);
        result.runMs = Date.now() - runStart;
        result.ran = !timedOut;
        result.runTimedOut = timedOut;
        result.statusText = (await page.locator('footer#status').innerText().catch(() => '')).trim();
      } else if (hasPrimary) {
        result.primaryDisabled = true;
        result.notes.push('Visible .nd-btn-primary remained disabled after loading');
      } else {
        result.pureViewer = true;
        result.notes.push('No visible .nd-btn-primary button (pure viewer)');
      }
    }

    // Check basic DOM health
    const summary = await page.evaluate(() => {
      const canvases = [...document.querySelectorAll('canvas')].filter(c => c.width > 0 && c.height > 0).length;
      const tables = document.querySelectorAll('table tbody tr').length;
      const downloads = document.querySelectorAll('#resultList .nd-volume-toggle, #resultList a[download], #resultList button').length;
      const textLen = (document.querySelector('#viewer, main')?.innerText || '').trim().length;
      return { canvases, tables, downloads, textLen };
    });
    result.domSummary = summary;
    const fatalErrors = Boolean(result.selectorError)
      || result.pageErrors.length > 0
      || Boolean(result.runTimedOut)
      || Boolean(result.primaryDisabled)
      || /error|failed|exception|invalid/i.test(result.statusText);
    if (!result.loaded || fatalErrors) {
      result.verdict = 'FAIL';
    } else if (result.loadMethod === 'fallback-upload') {
      result.verdict = 'FALLBACK';
    } else if (!shouldRun || result.pureViewer) {
      result.verdict = 'LOAD_ONLY';
    } else if (result.ran && (summary.downloads > 0 || summary.tables > 0 || /ready|complete|done|saved|finished/i.test(result.statusText))) {
      result.verdict = 'PASS';
    } else {
      result.verdict = 'FAIL';
      result.notes.push('Primary run completed without detectable outputs, tables, or completion status');
    }
  } catch (err) {
    result.pageErrors.push(String(err));
    result.verdict = 'FAIL';
  } finally {
    await context.close();
  }
  return result;
}

const bundles = discoverBundles();
if (!bundles.length) {
  console.error('No staged Wave 2 bundles found.');
  process.exit(1);
}

const filesMap = collectStagedFilesMap(bundles);
const server = await serveSite(distRoot, { files: filesMap });
const browser = await chromium.launch({
  args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'],
});

try {
  const results = [];
  const queue = [...bundles];
  const workers = Math.max(1, Number(values.concurrency) || 3);
  await Promise.all(
    Array.from({ length: Math.min(workers, queue.length) }, async () => {
      while (queue.length) {
        const dir = queue.shift();
        const res = await verifyBundle(browser, server.origin, dir);
        results.push(res);
        console.log(
          `[${res.verdict}] ${res.app}/${res.exampleId} (${(res.totalBytes / 1024).toFixed(1)} KB) ` +
          `load=${res.loadMs ?? '-'}ms run=${res.runMs ?? '-'}ms status="${res.statusText.slice(0, 70)}"` +
          (res.pageErrors.length ? ` errors=${res.pageErrors.length}` : '')
        );
      }
    })
  );
  results.sort((a, b) => `${a.app}/${a.exampleId}`.localeCompare(`${b.app}/${b.exampleId}`));
  if (values.out) {
    writeFileSync(resolve(values.out), JSON.stringify(results, null, 2) + '\n', 'utf8');
  }
  const failed = results.filter(r => r.verdict === 'FAIL');
  console.log(`\nSummary: ${results.filter(r => r.verdict === 'PASS').length} PASS, ${failed.length} FAIL, ${results.filter(r => r.verdict === 'SKIP').length} SKIP`);
  if (failed.length) process.exitCode = 1;
} finally {
  await browser.close();
  await server.close();
}
