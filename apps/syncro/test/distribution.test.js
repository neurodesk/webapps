import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

test('SYNcro pins the open MNI152NLin2009cAsym template consistently across worker, manifest and notice', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../models/syncro.manifest.json', import.meta.url), 'utf8'));
  const mniTemplate = manifest.assets.find((asset) => asset.filename === 'tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz');
  const worker = await readFile(new URL('../src/worker.js', import.meta.url), 'utf8');
  const license = await readFile(new URL('../../../packages/syncro/data/MNI152-LICENSE.txt', import.meta.url));
  assert.ok(mniTemplate, 'syncro manifest lists open MNI152NLin2009cAsym template');
  assert.equal(mniTemplate.sha256, '0d3f168c8f9990197d6dad59a7bab8e4f144fcc8a4e3e5513053ebd533edc309');
  assert.equal(mniTemplate.bytes, 3388655);
  assert.ok(worker.includes(mniTemplate.sha256), 'worker pins compressed template checksum');
  assert.ok(worker.includes('252adebe8d17287d9d87ec7fe1f46ff2f4ae4d829558729595105d157d5b755a'), 'worker pins decompressed template checksum');
  assert.equal(createHash('sha256').update(license).digest('hex'), '46e280fe1a24c6f37feef2445ed288435e0ad063504a06030b206b12fdd2629d');
});
