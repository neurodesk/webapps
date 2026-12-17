import assert from 'node:assert/strict';
import test from 'node:test';
import { reportModels } from '../src/report-models.js';

test('report downloads overlap in bounded batches and preserve model order', async () => {
  const requested = [];
  const releases = [];
  const models = reportModels(['a', 'b', 'c', 'd', 'e'], name => {
    requested.push(name);
    return new Promise(resolve => releases.push(() => resolve(name.toUpperCase())));
  });
  const first = models.next();
  assert.deepEqual(requested, ['a', 'b', 'c', 'd']);
  for (const release of releases.reverse()) release();
  assert.deepEqual((await first).value, ['a', 'A']);
  for (const name of ['b', 'c', 'd']) {
    assert.deepEqual((await models.next()).value, [name, name.toUpperCase()]);
  }
  const last = models.next();
  assert.equal(requested.at(-1), 'e');
  releases.at(-1)();
  assert.deepEqual((await last).value, ['e', 'E']);
  assert.equal((await models.next()).done, true);
});

test('a failed model download rejects the batch and prevents later requests', async () => {
  const requested = [];
  const models = reportModels(['a', 'b', 'c', 'd', 'e'], async name => {
    requested.push(name);
    if (name === 'c') throw new Error('checksum mismatch');
    return name;
  });
  await assert.rejects(models.next(), /checksum mismatch/);
  assert.ok(!requested.includes('e'));
});
