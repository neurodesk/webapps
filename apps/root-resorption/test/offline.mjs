import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generateRootResorptionPhantom } from '@neurodesk/dental-core';
import examples from '../examples.json' with { type: 'json' };

export async function routeExampleAssets(page) {
  const phantom = generateRootResorptionPhantom();
  const files = examples[0].files;
  await page.context().route(files[0].url, (route) => route.fulfill({
    status: 200,
    contentType: 'image/png',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.t1PngBytes),
  }));
  await page.context().route(files[1].url, (route) => route.fulfill({
    status: 200,
    contentType: 'image/png',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.t2PngBytes),
  }));
}

export const verifyOffline = dentalReportWorkflow('root-resorption', 'synthetic-earr-magnified-pair', '2.5 mm');
