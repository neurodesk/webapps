import { checkCatphanReport } from '../../../test-utils/public-dental.mjs';
import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generateCbctQaPhantom } from '@neurodesk/dental-core';
import examples from '../../../test/example-fixtures/cbct-qa.json' with { type: 'json' };

async function fixtureInputs() {
  const phantom = await generateCbctQaPhantom();
  const files = examples[0].files;
  return [
    ['#phantomInput', { name: files[0].name, mimeType: 'application/gzip', buffer: Buffer.from(phantom.niftiGzBytes) }, '#statusText'],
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

export const verifyOffline = dentalReportWorkflow('cbct-qa', 'pylinac-catphan604', 'MTF50 0.441', checkCatphanReport);
