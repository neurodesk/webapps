import { test } from '@playwright/test';
import { startReferenceServer } from '../../../test-utils/compute-reference-server.mjs';
import { verifyPacsPanelStates } from '../../../test-utils/pacs-panel-check.mjs';

const TOKEN = 'easy-mp2rage-pacs-token';
let server;

test.beforeAll(async () => {
  server = await startReferenceServer({ token: TOKEN, stageDelayMs: 20 });
});

test.afterAll(async () => {
  await server?.close();
});

test('Easy MP2RAGE PACS panel avoids compute-tool, job and GPU text across all states', async ({ page }) => {
  await verifyPacsPanelStates(page, { origin: server.origin, token: TOKEN, path: '/' });
});
