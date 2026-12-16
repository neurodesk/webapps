import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { generateThirdMolarCbctPhantom } from '../packages/dental-core/src/phantoms3d.js';
import { pinnedDentalGzip } from '../test-utils/dental-offline.mjs';
import examples from './example-fixtures/third-molar.json' with { type: 'json' };

test('generated dental uploads match the pinned gzip on different hosts without accepting changed data', async () => {
  const reference = examples[0].files[0];
  const { niiGz } = await generateThirdMolarCbctPhantom();
  const volume = gunzipSync(niiGz);
  for (const os of [3, 10, 19]) {
    const input = Buffer.from(niiGz);
    input[9] = os;
    const upload = pinnedDentalGzip(input, reference);
    assert.equal(input[9], os);
    assert.deepEqual(gunzipSync(upload), volume);
    assert.equal(createHash('sha256').update(upload).digest('hex'), reference.sha256);
  }
  const damaged = Buffer.from(niiGz);
  damaged[10] ^= 1;
  assert.throws(() => pinnedDentalGzip(damaged, reference), /differs from synthetic-cbct-third-molar/);
});
