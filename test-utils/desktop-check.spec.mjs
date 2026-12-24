import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { failedResponse } from '../scripts/desktop/page-diagnostics.mjs';
import { prepareWorkflow, verifyWorkflow } from '../scripts/desktop/workflows.mjs';
import { serveSite } from './serve-site.mjs';

const root = resolve(import.meta.dirname, '..');
const id = basename(process.cwd());
const MOUNT = 'https://desktop-check.invalid/';

// The checks read downloads and mount folders through Electron's main process
// (globalThis.neurodeskOffline). In a browser this process plays that part.
function browserDesktop(page) {
  const downloads = [];
  page.on('download', async download => {
    const item = { state: 'progressing', filename: download.suggestedFilename() };
    downloads.push(item);
    item.path = await download.path();
    item.state = 'completed';
  });
  const mountDirectory = async folder => {
    await page.route(`${MOUNT}**`, route => {
      const path = join(folder, new URL(route.request().url()).pathname);
      const headers = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' };
      return route.fulfill(existsSync(path) ? { path, headers } : { status: 404, headers });
    });
    return MOUNT;
  };
  globalThis.neurodeskOffline = { downloads, mountDirectory };
  return { evaluate: async (callback, argument) => callback({}, argument) };
}

// Most builds only work at the app's path on the site, and name it in their links. It is usually
// the id. Reading it from the registry would make every app's CI jobs depend on the registry.
async function serveBuild() {
  const build = join(root, 'apps', id, 'dist');
  const [, path = id] = (await readFile(join(build, 'index.html'), 'utf8')).match(/(?:src|href)="\/([\w-]+)\//) ?? [];
  const site = await mkdtemp(join(tmpdir(), 'desktop-check-'));
  await symlink(build, join(site, path), 'junction');
  const { origin, close } = await serveSite(site);
  return {
    origin,
    url: `${origin}/${path}/`,
    async close() {
      await close();
      await rm(site, { recursive: true, force: true });
    },
  };
}

test(`the desktop check of ${id} passes in a browser`, async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const build = await serveBuild();
  // Only the build's own files: the desktop has the remote ones in its bundle.
  page.on('response', response => {
    const failure = response.url().startsWith(build.origin) && failedResponse(response, page);
    if (failure) errors.push(failure);
  });
  let prepared;
  try {
    prepared = await prepareWorkflow(id);
    await page.goto(build.url);
    await verifyWorkflow(id, page, { root, desktop: browserDesktop(page), ...prepared?.context });
  } finally {
    await prepared?.close();
    await build.close();
  }
  expect(errors).toEqual([]);
});
