import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { unzipSync } from 'fflate';

// The pinned two-participant, seven-series DICOM study + naming CSV through conversion, defacing, scrubbing and the ZIP:
// dcm2niix, niimath, the MNI template and the face mask must all come from the offline bundle.
export async function verifyOffline(page, { download }) {
  const examples = JSON.parse(await readFile(new URL('../examples.json', import.meta.url), 'utf8'));
  const picker = page.getByRole('combobox', { name: 'Input', exact: true });
  await expect(picker).toBeEnabled({ timeout: 120000 });
  await picker.selectOption(examples[0].id);
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120000 });
  await expect(page.locator('#fileInfo')).toContainText('2 participants · 7 series');
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Study saved · 1 series', { timeout: 420000 });
  const result = await download('#resultList .nd-volume-toggle[data-stage="archive"] .nd-download-btn');
  assert.equal(result.filename, 'study-deidentify.zip');
  const entries = unzipSync(new Uint8Array(result.bytes));
  const names = Object.keys(entries).sort();
  const image = names.find(name => /^sub-R001\/anat\/sub-R001_[A-Za-z0-9]+\.nii\.gz$/.test(name));
  assert.ok(image, `the archive holds one anatomical image: ${names.join(', ')}`);
  assert.ok(names.includes(image.replace(/\.nii\.gz$/, '.json')), 'the image has its scrubbed sidecar');
  for (const name of ['dataset_description.json', 'participants.tsv', 'deidentification_report.json', 'deidentification_report.tsv']) {
    assert.ok(names.includes(name), `the archive holds ${name}`);
  }
  const report = JSON.parse(Buffer.from(entries['deidentification_report.json']).toString('utf8'));
  assert.equal(report.completed, 1);
  assert.equal(report.failed, 0);
  return { filename: result.filename, bytes: result.bytes.length, entries: names.length };
}
