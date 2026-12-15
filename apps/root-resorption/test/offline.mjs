import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generateRootResorptionPhantom } from '@neurodesk/dental-core';
import examples from '../../../test/example-fixtures/root-resorption.json' with { type: 'json' };

async function fixtureInputs() {
  const phantom = generateRootResorptionPhantom();
  const files = examples[0].files;
  return [
    ['#t1Input', { name: files[0].name, mimeType: 'image/png', buffer: Buffer.from(phantom.t1PngBytes) }, '#statusText'],
    ['#t2Input', { name: files[1].name, mimeType: 'image/png', buffer: Buffer.from(phantom.t2PngBytes) }, '#statusText'],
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

export const verifyOffline = dentalReportWorkflow('root-resorption', uploadFixture, '2.5 mm');
