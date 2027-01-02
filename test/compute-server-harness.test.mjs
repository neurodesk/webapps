import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createComputeClient } from '../packages/components/src/compute/index.js';
import { hostedOrigins } from '../packages/local-http/src/origins.js';
import {
  buildComputeServeArgs,
  canUseSimulatedBinary,
  findComputeBinary,
  startComputeTestServer,
  startSimulatedComputeServer,
} from '../test-utils/compute-server-harness.mjs';

test('buildComputeServeArgs maps pairing, single-owner, CPU, strict-origins, data roots, and PACS flags cleanly', () => {
  const pairing = buildComputeServeArgs({
    port: 9001,
    dataDir: '/tmp/data',
    token: 'pair-secret',
    cpu: true,
    allowOrigins: ['https://custom.example'],
    allowHosts: ['compute.local'],
    strictOrigins: true,
    pacsConfigPath: '/tmp/pacs.json',
  });
  assert.deepEqual(pairing.args, [
    'serve', '--runner', 'simulate', '--listen', '127.0.0.1:9001',
    '--data-dir', '/tmp/data', '--insecure-http', '--token', 'pair-secret',
    '--cpu', '--strict-origins',
    '--allow-origin', 'https://custom.example',
    '--allow-host', 'compute.local',
    '--pacs-config', '/tmp/pacs.json',
  ]);

  const hpc = buildComputeServeArgs({
    port: 9002,
    dataDir: '/tmp/hpc',
    token: 'hpc-secret',
    singleOwner: true,
    dataRoots: { facility: '/data/facility' },
    maxDownloadBytes: 65536,
  });
  assert.ok(hpc.args.includes('--single-owner'));
  assert.ok(!hpc.args.includes('--token'));
  assert.equal(hpc.env.NEURODESK_COMPUTE_TOKEN, 'hpc-secret');
  assert.ok(hpc.args.includes('facility=/data/facility'));
  assert.ok(hpc.args.includes('65536'));
});

test('canUseSimulatedBinary respects backend overrides and JS-only hooks', () => {
  assert.equal(canUseSimulatedBinary({ backend: 'node' }), false);
  assert.equal(canUseSimulatedBinary({ clock: () => 0 }), false);
  assert.equal(canUseSimulatedBinary({ nesvorStartupWarning: 'warn' }), false);
  assert.equal(canUseSimulatedBinary({ pacs: { nodes: [{ adapter: { type: 'memory' } }] } }), false);
});

test('startComputeTestServer serves every catalogue origin over CORS and pairs cleanly', async (t) => {
  const server = await startComputeTestServer({ token: 'harness-pair' });
  t.after(() => server.close());

  for (const origin of hostedOrigins) {
    const preflight = await fetch(`${server.origin}/api/v1/info`, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
      },
    });
    assert.equal(preflight.status, 204, `${origin} preflight failed on ${server.backend}`);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin, `${origin} missing ACAO on ${server.backend}`);
  }
  const evil = await fetch(`${server.origin}/api/v1/info`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);

  const client = createComputeClient({ baseUrl: server.origin });
  await client.pair('harness-pair');
  const info = await client.info();
  assert.equal(info.service, 'neurodesk-compute');
  assert.deepEqual(
    info.tools.map(tool => tool.id).sort(),
    ['histo2mri', 'nesvor', 'sct'],
  );
});

const rustBinary = findComputeBinary();

test('startSimulatedComputeServer drives real Rust neurodesk-compute --runner simulate in single-owner HPC mode', {
  skip: !rustBinary ? 'neurodesk-compute binary not built' : false,
}, async (t) => {
  const rootDir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'nd-harness-root-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  writeFileSync(join(rootDir, 'sample.txt'), 'cryo-em-fixture\n');

  const server = await startSimulatedComputeServer({
    binary: rustBinary,
    singleOwner: true,
    token: 'rust-hpc-token',
    dataRoots: { facility: rootDir },
  });
  t.after(() => server.close());
  assert.equal(server.backend, 'rust');

  const client = createComputeClient({ baseUrl: server.origin });
  const paired = await client.pair('rust-hpc-token');
  const res = await fetch(`${server.origin}/api/v1/info`, {
    headers: { Authorization: `Bearer ${paired.token}`, Origin: 'https://microscopyapps.sciget.org' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://microscopyapps.sciget.org');
  const info = await res.json();
  assert.equal(info.ownership, 'single');
  assert.ok(info.features.includes('projects'));
  assert.ok(info.dataRoots.some(root => root.id === 'facility'));
  assert.ok(info.tools.some(tool => tool.id === 'relion'));
});
