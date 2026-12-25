import reference from '../validation/reference.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { writeLabelTiff } from '@neurodesk/webapp-components/file-io/tiff';
import { selectExample } from '../../../test-utils/load-example.mjs';

// Nine bright discs (radius 8 px, soft edges) on a dim background: a synthetic 16-bit
// fluorescence image whose nuclei StarDist must find with the bundled model.
export function syntheticNuclei() {
  const size = 160;
  const image = new Int32Array(size * size);
  const centres = [];
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) centres.push([30 + 50 * row, 30 + 50 * col]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let value = 200 + ((x * 7 + y * 13) % 17);
      for (const [cy, cx] of centres) {
        const r = Math.hypot(y - cy, x - cx);
        value += 3000 / (1 + Math.exp((r - 8) * 1.5));
      }
      image[y * size + x] = Math.round(value);
    }
  }
  return { name: 'synthetic-nuclei.tif', mimeType: 'image/tiff', buffer: Buffer.from(writeLabelTiff(image, size, size)) };
}

// The installed desktop app segments the synthetic image with the bundled model and returns a
// label image and a table with one row per disc.
export async function verifyOffline(page, { download }) {
  await selectExample(page, 'dsb2018-nuclei');
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  const nuclei = reference.example['1x1'].nuclei;
  await expect(page.locator('#statusText')).toHaveText(`${nuclei.length} nuclei segmented`, { timeout: 180000 });
  const row = name => `#resultList .nd-volume-toggle:has-text("${name}") .nd-download-btn`;
  const table = await download(row('Nucleus table'));
  assert.equal(table.filename, 'dsb2018-nuclei-2d_stardist_nuclei.csv');
  const rows = table.bytes.toString('utf8').trim().split('\n').slice(1).map(line => line.split(',').map(Number));
  assert.equal(rows.length, nuclei.length);
  for (const [i, [id, x, y, area]] of rows.entries()) {
    const [expectedId, cx, cy, pixels] = nuclei[i];
    assert.deepEqual([id, area], [expectedId, pixels]);
    assert.ok(Math.abs(x - cx) < 0.0005 && Math.abs(y - cy) < 0.0005);
  }
  const labels = await download(row('Nucleus labels'));
  assert.equal(labels.filename, 'dsb2018-nuclei-2d_stardist_labels.tif');
  return { filename: table.filename, nuclei: rows.length };
}
