import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCatalog } from '../src/validator.js';

const base = 'https://example.test/pipeline-builder/neuroflow/';

test('loadCatalog reads the aggregated neuroflow-catalog.json in one request', async () => {
  const calls = [];
  const sample = {
    index: { title: 'Test', tools: ['tools/n4/correct.tool.json', 'tools/niimath/run.tool.json'] },
    tools: [
      { id: 'n4/correct', inputs: {}, outputs: {} },
      { id: 'niimath/run', inputs: {}, outputs: {} },
    ],
  };
  const fetcher = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => sample };
  };
  const result = await loadCatalog(base, fetcher);
  assert.deepEqual(calls, ['https://example.test/pipeline-builder/neuroflow/neuroflow-catalog.json']);
  assert.deepEqual(result, sample);
});

test('loadCatalog rejects failed, incomplete, malformed, and duplicate aggregate payloads', async () => {
  await assert.rejects(
    loadCatalog(base, async () => ({ ok: false, status: 503 })),
    /HTTP 503/,
  );
  await assert.rejects(
    loadCatalog(base, async () => ({ ok: true, status: 200, json: async () => ({ index: { tools: ['a'] }, tools: [] }) })),
    /expected 1 tools, got 0/,
  );
  await assert.rejects(
    loadCatalog(base, async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        index: { tools: ['a', 'b'] },
        tools: [{ id: 'dup' }, { id: 'dup' }],
      }),
    })),
    /duplicate tool dup/,
  );
  await assert.rejects(
    loadCatalog(base, async () => ({ ok: true, status: 200, json: async () => ({ bad: true }) })),
    /malformed catalog payload/,
  );
});
