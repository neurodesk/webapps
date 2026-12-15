import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generateSmileDesignPhantom } from '@neurodesk/dental-core';
import examples from '../examples.json' with { type: 'json' };

export async function routeExampleAssets(page) {
  const phantom = generateSmileDesignPhantom();
  const file = examples[0].files[0];
  await page.context().route(file.url, (route) => route.fulfill({
    status: 200,
    contentType: 'image/png',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.pngBytes),
  }));
}

export const verifyOffline = dentalReportWorkflow('smile-design', 'synthetic-frontal-smile-photo', '80.95%');
