import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generateCbctQaPhantom } from '@neurodesk/dental-core';
import examples from '../examples.json' with { type: 'json' };

export async function routeExampleAssets(page) {
  const phantom = await generateCbctQaPhantom();
  const file = examples[0].files[0];
  await page.context().route(file.url, (route) => route.fulfill({
    status: 200,
    contentType: 'application/gzip',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.niftiGzBytes),
  }));
}

export const verifyOffline = dentalReportWorkflow('cbct-qa', 'synthetic-sedentexct-qa-phantom', 'MTF50 0.295 lp/mm');
