import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { failedResponse } from '../scripts/desktop/page-diagnostics.mjs';
import { prepareWorkflow, verifyWorkflow } from '../scripts/desktop/workflows.mjs';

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

test(`the desktop check of ${id} passes in a browser`, async ({ page, baseURL }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Only the build's own files: the desktop has the remote ones in its bundle.
  page.on('response', response => {
    const failure = response.url().startsWith(new URL(baseURL).origin) && failedResponse(response, page);
    if (failure) errors.push(failure);
  });
  const prepared = await prepareWorkflow(id);
  try {
    await page.goto('./');
    await verifyWorkflow(id, page, { root, desktop: browserDesktop(page), ...prepared?.context });
  } finally {
    await prepared?.close();
  }
  expect(errors).toEqual([]);
});
