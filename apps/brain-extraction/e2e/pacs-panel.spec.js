import { test } from '@playwright/test';
import { startReferenceServer } from '../../../test-utils/compute-reference-server.mjs';
import { verifyPacsPanelStates } from '../../../test-utils/pacs-panel-check.mjs';

const TOKEN = 'brain-extraction-pacs-token';
let server;

test.beforeAll(async () => {
  server = await startReferenceServer({ token: TOKEN, stageDelayMs: 20 });
});

test.afterAll(async () => {
  await server?.close();
});

test('Brain Extraction PACS panel avoids compute-tool, job and GPU text across all states', async ({ page }) => {
  await verifyPacsPanelStates(page, { origin: server.origin, token: TOKEN, path: './' });
});
