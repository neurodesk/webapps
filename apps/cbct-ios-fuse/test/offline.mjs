import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { dentalReportWorkflow, pinnedDentalGzip } from '../../../test-utils/dental-offline.mjs';
import { generateCbctIosFusePhantom } from '@neurodesk/dental-core';
import examples from '../../../test/example-fixtures/cbct-ios-fuse.json' with { type: 'json' };

async function fixtureInputs() {
  const phantom = await generateCbctIosFusePhantom();
  const files = examples[0].files;
  return [
    ['#cbctInput', { name: files[0].name, mimeType: 'application/gzip', buffer: pinnedDentalGzip(phantom.cbctNiftiGzBytes, files[0]) }, '#statusText'],
    ['#iosInput', { name: files[1].name, mimeType: 'model/stl', buffer: Buffer.from(phantom.iosStlBytes) }, '#statusText'],
  ];
}

export async function uploadFixture(page) {
  await uploadFiles(page, await fixtureInputs());
}

export async function routeExampleAssets(page) {
  for (const [i, [, file]] of (await fixtureInputs()).entries()) {
    await page.context().route(examples[0].files[i].url, route => route.fulfill({
      contentType: file.mimeType,
      headers: { 'access-control-allow-origin': '*' },
      body: file.buffer,
    }));
  }
}

export const verifyOffline = dentalReportWorkflow('cbct-ios-fuse', uploadFixture, 'Surface RMS 0.828 mm');
