import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generatePeriapicalCbctPhantom } from '@neurodesk/dental-core';
import examples from '../examples.json' with { type: 'json' };

export async function routeExampleAssets(page) {
  const phantom = await generatePeriapicalCbctPhantom();
  const files = examples[0].files;
  await page.context().route(files[0].url, (route) => route.fulfill({
    status: 200,
    contentType: 'application/gzip',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.t1NiftiGzBytes),
  }));
  await page.context().route(files[1].url, (route) => route.fulfill({
    status: 200,
    contentType: 'application/gzip',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.t2NiftiGzBytes),
  }));
}

export const verifyOffline = dentalReportWorkflow('periapical-cbct', 'synthetic-endodontic-healing-pair', 'CBCTPAI 4 → 3');
