import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generateCbctIosFusePhantom } from '@neurodesk/dental-core';
import examples from '../examples.json' with { type: 'json' };

export async function routeExampleAssets(page) {
  const phantom = await generateCbctIosFusePhantom();
  const files = examples[0].files;
  await page.context().route(files[0].url, (route) => route.fulfill({
    status: 200,
    contentType: 'application/gzip',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.cbctNiftiGzBytes),
  }));
  await page.context().route(files[1].url, (route) => route.fulfill({
    status: 200,
    contentType: 'model/stl',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.from(phantom.iosStlBytes),
  }));
}

export const verifyOffline = dentalReportWorkflow('cbct-ios-fuse', 'synthetic-cbct-ios-arch', 'Surface RMS 0.828 mm');
