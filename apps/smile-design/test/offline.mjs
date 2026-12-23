import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { dentalReportWorkflow } from '../../../test-utils/dental-offline.mjs';
import { generateSmileDesignPhantom } from '@neurodesk/dental-core';
import examples from '../../../test/example-fixtures/smile-design.json' with { type: 'json' };

async function fixtureInputs() {
  const phantom = generateSmileDesignPhantom();
  const files = examples[0].files;
  return [
    ['#photoInput', { name: files[0].name, mimeType: 'image/png', buffer: Buffer.from(phantom.pngBytes) }, '#statusText'],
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

export const verifyOffline = dentalReportWorkflow('smile-design', 'frontal-smile-portrait', 'RED');
