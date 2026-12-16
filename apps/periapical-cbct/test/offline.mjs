import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generatePeriapicalCbctPhantom } from '@neurodesk/dental-core';
import examples from '../../../test/example-fixtures/periapical-cbct.json' with { type: 'json' };

async function fixtureInputs() {
  const phantom = await generatePeriapicalCbctPhantom();
  const files = examples[0].files;
  return [
    ['#t1Input', { name: files[0].name, mimeType: 'application/gzip', buffer: Buffer.from(phantom.t1NiftiGzBytes) }, '#statusText'],
    ['#t2Input', { name: files[1].name, mimeType: 'application/gzip', buffer: Buffer.from(phantom.t2NiftiGzBytes) }, '#statusText'],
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

export const verifyOffline = dentalReportWorkflow('periapical-cbct', uploadFixture, 'CBCTPAI 4 → 3');
