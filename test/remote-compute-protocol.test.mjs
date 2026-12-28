// Conformance suite for the remote compute protocol v1. Runs against the Node
// reference server by default; set COMPUTE_SERVER_URL and COMPUTE_SERVER_TOKEN
// to run the same checks against a running `neurodesk-compute --runner simulate`,
// and COMPUTE_SERVER_CPU=1 when that server was started with `--cpu`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { startReferenceServer } from '../test-utils/compute-reference-server.mjs';
import { syntheticNifti, readVolume } from '../test-utils/nifti-fixture.mjs';
import { createComputeClient, ComputeError } from '../packages/components/src/compute/index.js';
import { QC_PNG, niftiLinearAffine } from '../test-utils/histo2mri-simulator.mjs';
import { listZip, readNpz } from '../apps/histo2mri/src/npz.js';
import { matchMri, readTransformGrid } from '../apps/histo2mri/src/result.js';
import { crc32 } from 'node:zlib';

const external = process.env.COMPUTE_SERVER_URL;
const externalCpu = Boolean(external) && process.env.COMPUTE_SERVER_CPU === '1';
let server = null;
let baseUrl = external;
const pairingCode = process.env.COMPUTE_SERVER_TOKEN || 'test-token';
let token;

before(async () => {
  if (!external) {
    server = await startReferenceServer({ token: pairingCode, stageDelayMs: 10 });
    baseUrl = server.origin;
  }
  const session = await createComputeClient({ baseUrl }).pair(pairingCode);
  token = session.token;
});

after(async () => {
  await server?.close();
});

const stackA = () => new Blob([syntheticNifti({ value: () => 2 })], { type: 'application/gzip' });
const stackB = () => new Blob([syntheticNifti({ value: () => 4 })], { type: 'application/gzip' });
const spec = (extra = {}) => ({
  tool: 'nesvor',
  command: 'reconstruct',
  stacks: [{ file: 'stack-0', thickness: 3 }, { file: 'stack-1', thickness: 3 }],
  options: { registration: 'stack', iterations: 400 },
  ...extra,
});

test('info answers without a token and adds tools with one', async () => {
  const anonymous = await createComputeClient({ baseUrl }).info();
  assert.equal(anonymous.service, 'neurodesk-compute');
  assert.equal(anonymous.protocol, 1);
  assert.equal(anonymous.auth, 'pairing');
  assert.equal(anonymous.tools, undefined);
  assert.equal(anonymous.cpu, undefined);
  const full = await createComputeClient({ baseUrl, token }).info();
  assert.equal(full.tools[0].id, 'nesvor');
  assert.equal(full.tools[0].startupWarning, undefined);
  assert.equal(full.tools[0].version, '0.5.0');
  assert.ok(full.tools[0].commands.includes('reconstruct'));
  assert.equal(typeof full.simulated, 'boolean');
  assert.equal(full.cpu, externalCpu);
  assert.equal(typeof full.gpu.available, 'boolean');
  assert.ok(full.limits.maxUploadBytes > 0);
});

test('startup warnings are confined to the affected tool on a paired connection', async () => {
  const instance = await startReferenceServer({ nesvorStartupWarning: 'low-space' });
  try {
    const client = createComputeClient({ baseUrl: instance.origin });
    const anonymous = await client.info();
    assert.equal(anonymous.tools, undefined);
    await client.pair('test-token');
    const { tools } = await client.info();
    assert.equal(tools.find(tool => tool.id === 'nesvor').startupWarning, 'low-space');
    assert.equal(tools.find(tool => tool.id === 'sct').startupWarning, undefined);
  } finally {
    await instance.close();
  }
});

test('a wrong token is rejected with the protocol error shape', async () => {
  const client = createComputeClient({ baseUrl, token: 'wrong' });
  await assert.rejects(client.job('missing'), error => error instanceof ComputeError && error.status === 401 && error.code === 'unauthorized');
});

test('CORS preflights admit the hosted site with private network access and refuse others', async () => {
  const preflight = await fetch(`${baseUrl}/api/v1/jobs`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://webapps.neurodesk.org', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' },
  });
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://webapps.neurodesk.org');
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
  assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/i);
  assert.match(preflight.headers.get('vary'), /origin/i);
  const refused = await fetch(`${baseUrl}/api/v1/info`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(refused.headers.get('access-control-allow-origin'), null);
});

// `fetch` sets `Host` itself, so this writes the request. Resolves to the raw answer.
function rawRequest({
  url = baseUrl,
  method = 'GET',
  target = '/api/v1/info',
  version = 'HTTP/1.1',
  headers = [],
  body = '',
} = {}) {
  const { hostname, port } = new URL(url);
  const lines = [`${method} ${target} ${version}`, ...headers];
  if (body) lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
  lines.push('Connection: close', '', body);
  return new Promise((resolve, reject) => {
    let answer = '';
    const socket = connect(Number(port), hostname, () => socket.write(lines.join('\r\n')));
    socket.on('data', bytes => { answer += bytes; });
    socket.on('error', reject);
    socket.on('close', () => resolve(answer));
  });
}

function answerTo(target, hosts) {
  return rawRequest({ target, headers: hosts.map(host => `Host: ${host}`) });
}

test('a request that names its host twice or in conflicting ways is refused', async () => {
  const path = '/api/v1/info';
  assert.match(await answerTo(path, ['localhost:8765']), /^HTTP\/1\.1 200 /);
  // The default port and case do not matter.
  assert.match(await answerTo(`http://localhost${path}`, ['LOCALHOST:80']), /^HTTP\/1\.1 200 /);
  for (const [target, hosts] of [
    [path, ['localhost', 'other.example']],
    [path, ['localhost', 'localhost']],
    [path, ['localhost/path']],
    [path, ['localhost:']],
    [path, [':8765']],
    [path, ['localhost:+80']],
    [path, ['[fe80::1%25eth0]:8765']],
    [`http://localhost${path}`, ['other.example']],
    [`http://localhost${path}`, ['localhost:8765']],
  ]) {
    const answer = await answerTo(target, hosts);
    assert.match(answer, /^HTTP\/1\.1 400 /, `${target} ${hosts}`);
    assert.match(answer, /^cache-control: no-store\r$/im);
  }
});

test('plain HTTP checks the host name of every request', async () => {
  const { protocol, port } = new URL(baseUrl);
  if (protocol !== 'http:') return;
  const path = '/api/v1/info';
  for (const [target, host] of [
    [path, `127.0.0.1:${port}`],
    [path, '127.0.0.1:19999'],
    [path, '192.168.1.5:19999'],
    [path, '[::1]:19999'],
    [path, '[fd00::1]:8765'],
    [path, 'localhost:19999'],
    [path, 'LOCALHOST:80'],
    [path, 'localhost.:8765'],
    [path, 'app.localhost:19999'],
    [path, 'APP.LOCALHOST.:19999'],
    [`http://localhost:19999${path}`, 'LOCALHOST:19999'],
  ]) {
    const answer = await answerTo(target, [host]);
    assert.match(answer, /^HTTP\/1\.1 200 /, `${target} ${host}`);
  }
  assert.match(
    await rawRequest({ target: `http://localhost:19999${path}`, version: 'HTTP/1.0', headers: ['Host: LOCALHOST:19999'] }),
    /^HTTP\/1\.[01] 200 /,
  );

  // HTTP/1.x requests without Host are refused, including with an absolute request target.
  for (const [version, target] of [
    ['HTTP/1.1', path],
    ['HTTP/1.0', path],
    ['HTTP/1.1', `http://localhost:19999${path}`],
    ['HTTP/1.0', `http://localhost:19999${path}`],
  ]) {
    const answer = await rawRequest({ target, version });
    assert.match(answer, /^HTTP\/1\.[01] 400 /, `${version} ${target}`);
    if (version === 'HTTP/1.0' || target.startsWith('http://') || !external) {
      assert.match(answer, /^cache-control: no-store\r$/im, `${version} ${target}`);
      assert.equal(JSON.parse(answer.split('\r\n\r\n')[1]).error.code, 'invalid-host');
    }
  }

  // Unrecognised host names are refused with 421 across methods and routes, without repeating the name.
  const auth = `Authorization: Bearer ${token}`;
  for (const request of [
    { method: 'GET', target: path, headers: ['Host: other.example:8765'] },
    { method: 'GET', target: path, headers: ['Host: OTHER.EXAMPLE.:19999'] },
    { method: 'GET', target: path, headers: ['Host: localhost.other.example:8765'] },
    { method: 'GET', target: path, headers: ['Host: 127.0.0.1.other.example:8765'] },
    { method: 'GET', target: path, headers: ['Host: other.example:8765', 'Origin: http://other.example:8765'] },
    { method: 'GET', target: `http://other.example:8765${path}`, headers: ['Host: other.example:8765'] },
    { method: 'POST', target: '/api/v1/jobs', headers: ['Host: other.example:8765', 'Origin: http://other.example:8765', auth], body: '{}' },
    { method: 'OPTIONS', target: '/api/v1/jobs', headers: ['Host: other.example:8765', 'Origin: http://other.example:8765', 'Access-Control-Request-Method: POST'] },
    { method: 'GET', target: '/', headers: ['Host: other.example:8765'] },
  ]) {
    const answer = await rawRequest(request);
    assert.match(answer, /^HTTP\/1\.1 421 /, `${request.method} ${request.target} ${request.headers.join('; ')}`);
    assert.match(answer, /^cache-control: no-store\r$/im);
    assert.doesNotMatch(answer, /^access-control-allow-origin:/im);
    assert.match(answer, /--allow-host/);
    const body = answer.split('\r\n\r\n')[1];
    assert.doesNotMatch(body, /other\.example/i);
    if (request.target.includes('/api/v1/')) {
      const payload = JSON.parse(body);
      assert.equal(payload.error.code, 'host-not-allowed');
    }
  }
});

test('plain HTTP host list uses --allow-host separately from --allow-origin and applies with --strict-origins', { skip: Boolean(external) }, async () => {
  const unusedDir = join(tmpdir(), `nd-invalid-allow-host-${crypto.randomUUID()}`);
  for (const bad of ['https://proxy.example', 'proxy.example:8765', 'proxy.example/api']) {
    assert.throws(() => startReferenceServer({ token: pairingCode, dataDir: unusedDir, allowHosts: [bad] }), /--allow-host/);
  }
  assert.equal(existsSync(unusedDir), false, 'invalid allowHosts must fail before creating dataDir');
  const strict = await startReferenceServer({
    token: pairingCode,
    allowOrigins: ['https://app.example'],
    allowHosts: ['proxy.example', 'alias.example.'],
    strictOrigins: true,
    singleOwner: true,
  });
  try {
    for (const host of ['proxy.example:8765', 'PROXY.EXAMPLE.:19999', 'alias.example:8765']) {
      const ok = await rawRequest({ url: strict.origin, target: '/api/v1/info', headers: [`Host: ${host}`] });
      assert.match(ok, /^HTTP\/1\.1 200 /, host);
    }
    for (const req of [
      { method: 'GET', target: '/api/v1/info', headers: ['Host: app.example:8765'] },
      { method: 'GET', target: '/api/v1/info', headers: ['Host: other.example:8765', 'Origin: http://other.example:8765'] },
      { method: 'POST', target: '/api/v1/jobs', headers: ['Host: other.example:8765', 'Origin: http://other.example:8765'], body: '{}' },
      { method: 'GET', target: '/api/v1/projects', headers: ['Host: other.example:8765'] },
      { method: 'GET', target: '/api/v1/roots', headers: ['Host: other.example:8765'] },
    ]) {
      const refused = await rawRequest({ url: strict.origin, ...req });
      assert.match(refused, /^HTTP\/1\.1 421 /, `${req.method} ${req.target}`);
      assert.doesNotMatch(refused, /^access-control-allow-origin:/im);
    }
  } finally {
    await strict.close();
  }

  // CLI --allow-host is repeatable and accepts every named host.
  const cliDataDir = mkdtempSync(join(tmpdir(), 'nd-compute-cli-'));
  const cliPath = fileURLToPath(new URL('../test-utils/compute-reference-server.mjs', import.meta.url));
  const child = spawn(process.execPath, [
    cliPath, '--port', '0', '--host', '127.0.0.1', '--data-dir', cliDataDir,
    '--allow-host', 'first-cli.example', '--allow-host', 'second-cli.example',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const cliUrl = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`reference CLI did not start: ${out}`)), 10000);
      child.stdout.on('data', chunk => {
        out += chunk;
        const match = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`reference CLI exited ${code}: ${out}`)); });
    });
    for (const host of ['first-cli.example:8765', 'second-cli.example:8765']) {
      assert.match(await rawRequest({ url: cliUrl, target: '/api/v1/info', headers: [`Host: ${host}`] }), /^HTTP\/1\.1 200 /, host);
    }
    assert.match(await rawRequest({ url: cliUrl, target: '/api/v1/info', headers: ['Host: third-cli.example:8765'] }), /^HTTP\/1\.1 421 /);
  } finally {
    const exited = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
    rmSync(cliDataDir, { recursive: true, force: true });
  }
});

test('a job streams status, progress, log and done, then serves its outputs', async () => {
  const client = createComputeClient({ baseUrl, token });
  const submitted = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() });
  assert.match(submitted.id, /^[a-f0-9]{32}$/);
  assert.equal(submitted.status, 'queued');
  assert.equal(typeof submitted.position, 'number');
  const seen = { status: [], progress: [], log: [] };
  const done = await client.watch(submitted.id, {
    onStatus: event => seen.status.push(event.status),
    onProgress: event => seen.progress.push(event.fraction),
    onLog: event => seen.log.push(event.line),
  });
  assert.equal(done.status, 'succeeded');
  assert.equal(done.id, submitted.id);
  assert.ok(seen.status.includes('running'));
  assert.ok(seen.progress.length >= 3);
  assert.ok(seen.progress.every((value, index) => index === 0 || value >= seen.progress[index - 1]), 'progress never decreases');
  assert.equal(seen.progress.at(-1), 1);
  assert.ok(seen.log.some(line => /\[INFO\] Registration starts/.test(line)));
  assert.deepEqual(done.outputs.map(output => output.name), ['volume.nii.gz', 'log.txt']);
  const detail = await client.job(submitted.id);
  assert.equal(detail.status, 'succeeded');
  assert.equal(detail.tool, 'nesvor');
  assert.equal(detail.progress, 1);
  assert.ok(detail.startedAt && detail.finishedAt && detail.createdAt);
  const volume = await client.output(submitted.id, 'volume.nii.gz');
  const bytes = Buffer.from(await volume.arrayBuffer());
  const parsed = readVolume(bytes);
  assert.deepEqual(parsed.dims, [4, 4, 4]);
  if (detail.simulated) assert.ok(parsed.data.every(value => Math.abs(value - 3) < 1e-6), 'simulated output is the mean of the stacks');
  const log = await (await client.output(submitted.id, 'log.txt')).text();
  assert.match(log, /nesvor/);
  assert.doesNotMatch(log, /--output-json/, 'NeSVoR 0.5.0 fails when it is asked for its JSON record');
  await client.remove(submitted.id);
  await assert.rejects(client.job(submitted.id), error => error.status === 404 && error.code === 'not-found');
});

test('a server started with --cpu runs nesvor on the CPU', { skip: external && !externalCpu && 'the external server runs on the GPU; scripts/conformance.sh also starts one with --cpu' }, async () => {
  const cpuServer = externalCpu ? null : await startReferenceServer({ token: pairingCode, stageDelayMs: 1, cpu: true });
  try {
    const client = createComputeClient({ baseUrl: cpuServer?.origin ?? baseUrl });
    await client.pair(pairingCode);
    const info = await client.info();
    assert.equal(info.cpu, true);
    assert.equal(info.gpu.available, false);
    const submitted = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() });
    const done = await client.watch(submitted.id);
    assert.deepEqual(done.outputs.map(output => output.name), ['volume.nii.gz', 'log.txt']);
    const log = await (await client.output(submitted.id, 'log.txt')).text();
    assert.match(log, /--device -1/);
    assert.doesNotMatch(log, /--output-json/);
  } finally {
    await cpuServer?.close();
  }
});

test('cancelling a running job ends the watch with a cancelled error', async () => {
  const client = createComputeClient({ baseUrl, token });
  const submitted = await client.submit(spec({ options: { registration: 'stack', iterations: 20000 } }), { 'stack-0': stackA(), 'stack-1': stackB() });
  const watching = client.watch(submitted.id, {
    onStatus: event => {
      if (event.status === 'running') void client.cancel(submitted.id);
    },
  });
  await assert.rejects(watching, error => error instanceof ComputeError && error.code === 'cancelled');
});

test('invalid specs and non-NIfTI uploads are refused as invalid-spec', async () => {
  const client = createComputeClient({ baseUrl, token });
  await assert.rejects(client.submit(spec({ options: { bogus: 1 } }), { 'stack-0': stackA(), 'stack-1': stackB() }), error => error.status === 400 && error.code === 'invalid-spec');
  await assert.rejects(client.submit(spec({ stacks: [{ file: 'stack-9', thickness: 3 }] }), { 'stack-0': stackA() }), error => error.code === 'invalid-spec');
  await assert.rejects(
    client.submit(spec({ stacks: [{ file: 'stack-0', thickness: 3, mask: 'mask-0' }, { file: 'stack-1', thickness: 3 }] }), { 'stack-0': stackA(), 'stack-1': stackB(), 'mask-0': stackA() }),
    error => error.status === 400 && error.code === 'invalid-spec' && /every stack or none/i.test(error.message),
  );
  await assert.rejects(client.submit(spec({ options: { outputResolution: 9 } }), { 'stack-0': stackA(), 'stack-1': stackB() }), error => error.code === 'invalid-spec');
  await assert.rejects(client.submit(spec(), { 'stack-0': new Blob(['not a nifti']), 'stack-1': stackB() }), error => error.code === 'invalid-spec');
});

test('outputs of unknown jobs and unknown names are not found', async () => {
  const client = createComputeClient({ baseUrl, token });
  await assert.rejects(client.output('0'.repeat(32), 'volume.nii.gz'), error => error.status === 404);
  const submitted = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() });
  await client.watch(submitted.id);
  await assert.rejects(client.output(submitted.id, 'secret.txt'), error => error.status === 404);
  await client.remove(submitted.id);
});

test('gunzipped output is a NIfTI-1 volume', async () => {
  const client = createComputeClient({ baseUrl, token });
  const submitted = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() });
  await client.watch(submitted.id);
  const bytes = Buffer.from(await (await client.output(submitted.id, 'volume.nii.gz')).arrayBuffer());
  const raw = gunzipSync(bytes);
  assert.equal(raw.readInt32LE(0), 348);
  assert.equal(raw.toString('latin1', 344, 347), 'n+1');
  await client.remove(submitted.id);
});

test('pairing code and URL credentials never authorize patient operations', async () => {
  const installation = createComputeClient({ baseUrl, token: pairingCode });
  await assert.rejects(installation.jobs(), error => error.status === 401);
  const response = await fetch(`${baseUrl}/api/v1/jobs?token=${encodeURIComponent(token)}`);
  assert.equal(response.status, 401);
});

test('paired clients own separate jobs and revocation invalidates the credential', async () => {
  const other = createComputeClient({ baseUrl });
  const credential = await other.pair(pairingCode);
  const client = createComputeClient({ baseUrl, token });
  const submitted = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() });
  assert.ok((await client.jobs()).jobs.some(job => job.id === submitted.id));
  assert.ok(!(await other.jobs()).jobs.some(job => job.id === submitted.id));
  for (const action of [() => other.job(submitted.id), () => other.cancel(submitted.id), () => other.output(submitted.id, 'volume.nii.gz')]) {
    await assert.rejects(action(), error => error.status === 404);
  }
  const deletion = await fetch(`${baseUrl}/api/v1/jobs/${submitted.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${credential.token}` } });
  assert.equal(deletion.status, 404);
  const events = await fetch(`${baseUrl}/api/v1/jobs/${submitted.id}/events`, { headers: { Authorization: `Bearer ${credential.token}` } });
  assert.equal(events.status, 404);
  await other.disconnect();
  await assert.rejects(createComputeClient({ baseUrl, token: credential.token }).jobs(), error => error.status === 401);
  await client.watch(submitted.id);
  await client.remove(submitted.id);
});

test('concurrent retries with the same key produce one owned job', async () => {
  const client = createComputeClient({ baseUrl, token });
  const idempotencyKey = crypto.randomUUID();
  const receipts = await Promise.all(Array.from({ length: 3 }, () => client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() }, { idempotencyKey })));
  assert.equal(new Set(receipts.map(receipt => receipt.id)).size, 1);
  assert.equal((await client.jobs()).jobs.filter(job => job.id === receipts[0].id).length, 1);
  await client.watch(receipts[0].id);
  const retry = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() }, { idempotencyKey });
  assert.equal(retry.id, receipts[0].id);
  await client.remove(receipts[0].id);
});

test('submission requires an idempotency key and live jobs cannot be deleted', async () => {
  const client = createComputeClient({ baseUrl, token });
  const missing = await fetch(`${baseUrl}/api/v1/jobs`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(missing.status, 400);
  const job = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() });
  await assert.rejects(client.remove(job.id), error => error.status === 409);
  const cancelling = await client.cancel(job.id);
  assert.ok(['cancelling', 'cancelled'].includes(cancelling.status));
  await assert.rejects(client.watch(job.id), error => error.code === 'cancelled');
  assert.equal((await client.job(job.id)).status, 'cancelled');
  await client.remove(job.id);
});

test('disallowed origins cannot pair or mutate state', async () => {
  const response = await fetch(`${baseUrl}/api/v1/pair`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pairingCode }) });
  assert.equal(response.status, 403);
});

test('reusing an idempotency key with changed content is a conflict', async () => {
  const client = createComputeClient({ baseUrl, token });
  const idempotencyKey = crypto.randomUUID();
  const submitted = await client.submit(spec(), { 'stack-0': stackA(), 'stack-1': stackB() }, { idempotencyKey });
  await assert.rejects(client.submit(spec({ options: { registration: 'none', iterations: 400 } }), { 'stack-0': stackA(), 'stack-1': stackB() }, { idempotencyKey }), error => error.status === 409 && error.code === 'conflict');
  await assert.rejects(client.submit(spec(), { 'stack-0': stackB(), 'stack-1': stackB() }, { idempotencyKey }), error => error.status === 409 && error.code === 'conflict');
  await client.watch(submitted.id);
  await client.remove(submitted.id);
});

test('SCT advertises a pinned CPU tool and preserves simulator artifact bytes', async () => {
  const client = createComputeClient({ baseUrl, token });
  const info = await client.info();
  const sct = info.tools.find(tool => tool.id === 'sct');
  assert.equal(sct.version, '7.3');
  assert.equal(sct.gpuRequired, false);
  assert.match(sct.image, /spinalcordtoolbox_7\.3\.3@sha256:974f6019/);
  assert.deepEqual(sct.commands, ['process_segmentation', 'analyze_lesion']);
  const cases = [
    [{ tool: 'sct', command: 'process_segmentation', cord: 'cord', options: { perSlice: true, angleCorrection: false, slices: '1:3,5' } }, { cord: stackA() }, ['morphometry.csv', 'log.txt']],
    [{ tool: 'sct', command: 'analyze_lesion', lesion: 'lesion', options: {} }, { lesion: stackA() }, ['lesion_analysis.xlsx', 'lesion_analysis.pkl', 'lesion_label.nii.gz', 'log.txt']],
    [{ tool: 'sct', command: 'analyze_lesion', lesion: 'lesion', cord: 'cord' }, { lesion: new Blob([gunzipSync(Buffer.from(await stackA().arrayBuffer()))]), cord: stackB() }, ['lesion_analysis.xlsx', 'lesion_analysis.pkl', 'lesion_label.nii', 'log.txt']],
  ];
  for (const [specification, files, names] of cases) {
    const receipt = await client.submit(specification, files);
    const done = await client.watch(receipt.id);
    assert.equal(done.status, 'succeeded');
    assert.deepEqual(done.outputs.map(output => output.name), names);
    const log = await (await client.output(done.id, 'log.txt')).text();
    assert.match(log, new RegExp(`sct_${specification.command}`));
    assert.doesNotMatch(log, /--device|--input-stacks/);
    if (specification.command === 'process_segmentation') {
      assert.match(log, /-perslice 1 -angle-corr 0 -z 1:3,5/);
      assert.equal(await (await client.output(done.id, 'morphometry.csv')).text(), 'Simulated,MEAN(area)\ntrue,0\n');
    } else {
      const label = names.find(name => name.includes('_label'));
      assert.deepEqual(Buffer.from(await (await client.output(done.id, label)).arrayBuffer()), Buffer.from(await files.lesion.arrayBuffer()));
    }
  }
});

test('SCT rejects unsupported command shapes and options before running', async () => {
  const client = createComputeClient({ baseUrl, token });
  const valid = { tool: 'sct', command: 'process_segmentation', cord: 'cord' };
  for (const [specification, files] of [
    [{ ...valid, options: { slices: '5:1' } }, { cord: stackA() }],
    [{ ...valid, options: { angleCorrection: 1 } }, { cord: stackA() }],
    [{ ...valid, options: { command: 'anything' } }, { cord: stackA() }],
    [{ ...valid, stacks: [] }, { cord: stackA() }],
    [{ ...valid, cord: 'other' }, { other: stackA() }],
    [valid, { cord: stackA(), lesion: stackB() }],
    [{ tool: 'sct', command: 'analyze_lesion', lesion: 'lesion', options: { perSlice: true } }, { lesion: stackA() }],
  ]) {
    await assert.rejects(client.submit(specification, files), error => error.code === 'invalid-spec');
  }
});

test('SCT cancellation reaches a terminal state without exposing artifacts', async () => {
  const client = createComputeClient({ baseUrl, token });
  const receipt = await client.submit({ tool: 'sct', command: 'analyze_lesion', lesion: 'lesion' }, { lesion: stackA() });
  await client.cancel(receipt.id);
  await assert.rejects(client.watch(receipt.id), error => error.code === 'cancelled');
  assert.deepEqual((await client.job(receipt.id)).outputs, []);
});

// histo2mri: one section registered to its MRI. A classic TIFF header with one IFD
// (640 × 480, no pixel data) stands in for the slide; the server checks only the magic.
function tinyTiff(width = 640, height = 480) {
  const bytes = Buffer.alloc(8 + 2 + 2 * 12 + 4);
  bytes.write('II*\0', 0, 'latin1');
  bytes.writeUInt32LE(8, 4);
  bytes.writeUInt16LE(2, 8);
  [[256, width], [257, height]].forEach(([tag, value], index) => {
    const entry = 10 + index * 12;
    bytes.writeUInt16LE(tag, entry);
    bytes.writeUInt16LE(4, entry + 2);
    bytes.writeUInt32LE(1, entry + 4);
    bytes.writeUInt32LE(value, entry + 8);
  });
  return bytes;
}
const histoMri = () => syntheticNifti({ dims: [12, 10, 8], spacing: [1, 1, 1], value: index => index % 7 });
const histoParts = ({ mask = true, histo = tinyTiff() } = {}) => ({
  mri: new Blob([histoMri()]),
  mri_mask: new Blob([syntheticNifti({ dims: [12, 10, 8], spacing: [1, 1, 1], value: () => 1 })]),
  histo: new Blob([histo]),
  ...(mask ? { histo_mask: new Blob([tinyTiff()]) } : {}),
});
const histoSpec = (options = {}) => ({
  tool: 'histo2mri',
  command: 'register',
  options: { orientation: 'coronal', pixelSizeUm: 4, rotation: 90, flip: 'none', ...options },
});

async function readGrid(client, id) {
  const bytes = new Uint8Array(await (await client.output(id, 'transform_grid.npz')).arrayBuffer());
  for (const entry of listZip(bytes)) {
    // Stored members with a CRC-32 that numpy's zipfile accepts.
    assert.equal(entry.method, 0, entry.name);
    const local = entry.dataOffset - 30 - Buffer.byteLength(entry.name);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    assert.equal(view.getUint32(local + 14, true), crc32(bytes.subarray(entry.dataOffset, entry.dataOffset + entry.size)), entry.name);
  }
  return { arrays: await readNpz(bytes), grid: readTransformGrid(await readNpz(bytes)) };
}

test('histo2mri advertises a pinned tool whose GPU use is optional', async () => {
  const info = await createComputeClient({ baseUrl, token }).info();
  const tool = info.tools.find(entry => entry.id === 'histo2mri');
  assert.ok(tool, 'histo2mri is advertised');
  assert.equal(tool.version, '0.2.0');
  assert.match(tool.image, /^vnmd\/histo2mri_0\.2\.0@sha256:fd1e60506ad8beae62be58f5087a6c2419b9a1d952b18280769be4f3db8e7d6a$/);
  assert.deepEqual(tool.commands, ['register', 'preprocess-mri']);
  assert.equal(tool.gpuRequired, false);
  assert.equal(tool.gpuOptional, true);
  assert.equal(typeof tool.gpu.available, 'boolean');
  assert.equal(info.tools.find(entry => entry.id === 'sct').gpuOptional ?? false, false);
});

async function checkHistoOutputs(client, done, cleanslide) {
  const pngs = [
    ...(cleanslide ? ['qc_00_cleanslide_stages.png', 'cleanslide_outputs.png'] : []),
    'qc_01_preprocessed_inputs.png',
    'qc_02_patch_matches.png',
    'qc_03_roi_plane_3d.png',
    'qc_04_roi_support.png',
    'qc_05_initial_surface.png',
    'qc_06_refined_sheet.png',
    'qc_07_sheet_in_mri_volume.png',
    'qc_08_mri_on_histology.png',
    'qc_09_mri_on_histology_rgb.png',
    'histo_in_mri_space.png',
    'mri_on_histo.png',
  ];
  assert.deepEqual(done.outputs.map(output => output.name), ['transform_grid.npz', ...pngs, 'log.txt']);
  for (const output of done.outputs.slice(1, -1)) {
    assert.equal(output.contentType, 'image/png');
    const blob = await client.output(done.id, output.name);
    assert.equal(blob.type, 'image/png');
    assert.equal(blob.size, output.bytes);
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), QC_PNG);
  }
}

test('a histo2mri job streams step progress and serves a version-5 grid that matches its MRI', async () => {
  const client = createComputeClient({ baseUrl, token });
  const receipt = await client.submit(histoSpec({ flip: 'xy', profile: 'default', ransacSampleSize: 3 }), histoParts());
  const seen = { progress: [], stages: [], log: [] };
  const done = await client.watch(receipt.id, {
    onProgress: event => {
      seen.progress.push(event.fraction);
      seen.stages.push(event.stage);
    },
    onLog: event => seen.log.push(event),
  });
  assert.equal(done.status, 'succeeded');
  assert.equal(done.tool, 'histo2mri');
  assert.equal(done.command, 'register');
  assert.ok(seen.progress.length >= 19, `${seen.progress.length} progress events`);
  assert.ok(seen.progress.every((value, index) => index === 0 || value >= seen.progress[index - 1]), 'progress never decreases');
  assert.equal(seen.progress.at(-1), 1);
  assert.ok(seen.stages.includes('Fine patch matching'));
  assert.ok(seen.stages.includes('Curved-sheet refinement'));
  assert.ok(seen.log.some(event => event.level === 'warning' && /SIMULATED histo2mri/.test(event.line)) || !done.simulated);
  await checkHistoOutputs(client, done, false);
  assert.equal(done.outputs[0].contentType, 'application/octet-stream');

  const log = await (await client.output(done.id, 'log.txt')).text();
  assert.match(log, /histo2mri register --histo \/job\/in\/histo\.tif --histo-mask \/job\/in\/histo_mask\.tif --mri \/job\/in\/mri\.nii\.gz --mri-mask \/job\/in\/mri_mask\.nii\.gz -o \/job\/out\/section --orientation coronal --histo-pixel-size 4 --rotation 90 --flip xy --profile default --ransac-sample-size 3 --save-roi-qc --verbose/);
  assert.match(log, /\[19\/19\] Save the transform/);
  assert.doesNotMatch(log, /--device|--cleanslide/);

  const { arrays, grid } = await readGrid(client, done.id);
  assert.equal(grid.version, 5);
  assert.equal(grid.orientation, 'coronal');
  assert.deepEqual([grid.width, grid.height], [48, 36]);
  assert.ok(grid.validCount > 0);
  assert.deepEqual(grid.commonToHr[0].slice(0, 2), [640 / 48, 0]);
  assert.deepEqual(grid.commonToHr[1].slice(0, 2), [0, 480 / 36]);
  assert.equal(grid.cropOriginXy, null);
  assert.equal(grid.sectionId, 'section');
  assert.equal(grid.mriSource, 'mri.nii.gz');
  if (done.simulated) assert.equal(arrays.simulated.data[0], 1);
  const { affine, dims } = niftiLinearAffine(histoMri());
  const matched = matchMri(grid, affine, dims);
  assert.ok(matched.ok, matched.reason);
  assert.deepEqual(grid.mriSize, [12, 8, 10]);
  await client.remove(done.id);
});

test('histo2mri with cleanslide takes the raw slide alone and records the crop', async () => {
  const client = createComputeClient({ baseUrl, token });
  const receipt = await client.submit(histoSpec({ cleanslide: true, backgroundThreshold: 'auto', pixelSizeUm: [0.5, 0.5], orientation: 'axial' }), histoParts({ mask: false }));
  const stages = [];
  const done = await client.watch(receipt.id, { onProgress: event => stages.push(event.stage) });
  assert.equal(done.status, 'succeeded');
  assert.ok(stages.includes('Cleaned with cleanslide'));
  await checkHistoOutputs(client, done, true);
  const log = await (await client.output(done.id, 'log.txt')).text();
  assert.match(log, /--histo-pixel-size 0\.5 0\.5 --rotation 90 --cleanslide --cleanslide-background-threshold auto --save-roi-qc --verbose/);
  assert.doesNotMatch(log, /--histo-mask|--flip/);
  const { grid } = await readGrid(client, done.id);
  assert.equal(grid.orientation, 'axial');
  assert.deepEqual(grid.cropOriginXy, [0, 0]);
  assert.deepEqual(grid.sourceShapeHw, [480, 640]);
  const { affine, dims } = niftiLinearAffine(histoMri());
  assert.ok(matchMri(grid, affine, dims).ok);
  await client.remove(done.id);
});

const PREPARED_NAMES = ['preproc_T1w.nii.gz', 'brain_mask.nii.gz', 'preproc_T1w.json'];

async function checkPreparedMri(client, done) {
  const byName = new Map(done.outputs.map(output => [output.name, output]));
  for (const name of PREPARED_NAMES) assert.ok(byName.get(name)?.bytes > 0, `${name} is served`);
  assert.equal(byName.get('preproc_T1w.nii.gz').contentType, 'application/gzip');
  assert.equal(byName.get('brain_mask.nii.gz').contentType, 'application/gzip');
  assert.equal(byName.get('preproc_T1w.json').contentType, 'application/json');
  const t1w = Buffer.from(await (await client.output(done.id, 'preproc_T1w.nii.gz')).arrayBuffer());
  const mask = Buffer.from(await (await client.output(done.id, 'brain_mask.nii.gz')).arrayBuffer());
  assert.equal(t1w[0], 0x1f, 'prepared T1w is gzipped');
  const volume = readVolume(t1w);
  const brain = readVolume(mask);
  assert.deepEqual(brain.dims, volume.dims);
  assert.ok(brain.data.every(value => value === 0 || value === 1));
  const sidecar = JSON.parse(await (await client.output(done.id, 'preproc_T1w.json')).text());
  assert.equal(sidecar.SkullStripped, true);
  assert.deepEqual(sidecar.Measurements.final_size, volume.dims);
  assert.ok(sidecar.Measurements.brain_mask_cm3 > 0);
  return { t1w, mask, sidecar };
}

test('histo2mri preprocess-mri prepares the raw MRI alone and reports its stages', async () => {
  const client = createComputeClient({ baseUrl, token });
  const receipt = await client.submit({ tool: 'histo2mri', command: 'preprocess-mri', options: {} }, { mri: new Blob([histoMri()]) });
  const seen = { progress: [], stages: [] };
  const done = await client.watch(receipt.id, {
    onProgress: event => {
      seen.progress.push(event.fraction);
      seen.stages.push(event.stage);
    },
  });
  assert.equal(done.status, 'succeeded');
  assert.equal(done.command, 'preprocess-mri');
  assert.deepEqual(done.outputs.map(output => output.name), [...PREPARED_NAMES, 'qc_00_mri_preproc.png', 'log.txt']);
  for (const stage of ['Preparing the MRI', 'N4 bias-field correction', 'SynthSeg 2.0', 'Crop and resample', 'Finished']) {
    assert.ok(seen.stages.includes(stage), stage);
  }
  for (const fraction of [0.15, 0.45, 0.85, 1]) assert.ok(seen.progress.includes(fraction), String(fraction));
  assert.ok(seen.progress.every((value, index) => index === 0 || value >= seen.progress[index - 1]), 'progress never decreases');
  const { sidecar } = await checkPreparedMri(client, done);
  assert.deepEqual(sidecar.Measurements.final_size, [12, 10, 8]);
  const log = await (await client.output(done.id, 'log.txt')).text();
  assert.match(log, /histo2mri preprocess-mri --mri \/job\/in\/mri\.nii\.gz -o \/job\/out\/section --verbose/);
  await client.remove(done.id);
});

test('histo2mri register with preprocessMri omits the mask and returns the prepared MRI its grid is on', async () => {
  const client = createComputeClient({ baseUrl, token });
  const { mri_mask: _mask, ...parts } = histoParts({ mask: false });
  const receipt = await client.submit(histoSpec({ preprocessMri: true, cleanslide: true }), parts);
  const stages = [];
  const done = await client.watch(receipt.id, { onProgress: event => stages.push(event.stage) });
  assert.equal(done.status, 'succeeded');
  assert.ok(stages.includes('Prepared the MRI'));
  const names = done.outputs.map(output => output.name);
  assert.deepEqual(names.slice(0, 4), ['transform_grid.npz', 'qc_00_cleanslide_stages.png', 'cleanslide_outputs.png', 'qc_00_mri_preproc.png']);
  assert.deepEqual(names.slice(-4), [...PREPARED_NAMES, 'log.txt']);
  await checkPreparedMri(client, done);
  const log = await (await client.output(done.id, 'log.txt')).text();
  assert.match(log, /--mri \/job\/in\/mri\.nii\.gz -o \/job\/out\/section .*--cleanslide --preprocess-mri --save-roi-qc --verbose/);
  assert.doesNotMatch(log, /--mri-mask|--histo-mask/);
  const { grid } = await readGrid(client, done.id);
  assert.equal(grid.mriSource, 'section_T1w.nii.gz');
  const { affine, dims } = niftiLinearAffine(histoMri());
  assert.ok(matchMri(grid, affine, dims).ok);
  await client.remove(done.id);
});

test('cancelling a histo2mri job ends it cancelled without outputs', async () => {
  const client = createComputeClient({ baseUrl, token });
  const receipt = await client.submit(histoSpec(), histoParts());
  const watching = client.watch(receipt.id, {
    onStatus: event => {
      if (event.status === 'running') void client.cancel(receipt.id);
    },
  });
  await assert.rejects(watching, error => error instanceof ComputeError && error.code === 'cancelled');
  const job = await client.job(receipt.id);
  assert.equal(job.status, 'cancelled');
  assert.deepEqual(job.outputs, []);
  await client.remove(receipt.id);
});

test('histo2mri refuses invalid specs and wrong files as invalid-spec', async () => {
  const client = createComputeClient({ baseUrl, token });
  const png = Buffer.from('\x89PNG\r\n\x1a\n0000', 'latin1');
  const cases = [
    [histoSpec(), histoParts({ histo: png }), /TIFF/],
    [histoSpec(), histoParts({ mask: false }), /histo_mask/],
    [histoSpec({ cleanslide: true }), histoParts(), /histo_mask/],
    [histoSpec({ bogus: 1 }), histoParts(), /bogus/],
    [histoSpec({ orientation: 'oblique' }), histoParts(), /orientation/],
    [histoSpec({ flip: '' }), histoParts(), /flip/],
    [histoSpec({ flip: undefined }), histoParts(), /flip/],
    [histoSpec({ rotation: undefined }), histoParts(), /rotation/],
    [histoSpec({ pixelSizeUm: 0 }), histoParts(), /pixelSizeUm/],
    [histoSpec({ pixelSizeUm: [4, 5, 6] }), histoParts(), /pixelSizeUm/],
    [histoSpec({ pixelSizeUm: undefined }), histoParts(), /pixelSizeUm/],
    [histoSpec({ cleanslide: true, pixelSizeUm: [4, 5] }), histoParts({ mask: false }), /square/],
    [histoSpec({ backgroundThreshold: 'auto' }), histoParts(), /backgroundThreshold/],
    [histoSpec({ profile: 'fast' }), histoParts(), /profile/],
    [histoSpec({ ransacSampleSize: 2 }), histoParts(), /ransacSampleSize/],
    [{ ...histoSpec(), argv: ['--pclip', '0', '100'] }, histoParts(), /argv/],
    [histoSpec(), { ...histoParts(), mri: new Blob(['not a nifti']) }, /NIfTI/],
    [histoSpec(), { ...histoParts(), 'stack-0': new Blob([histoMri()]) }, /stack-0/],
    [histoSpec({ preprocessMri: true }), histoParts(), /mri_mask/],
    [histoSpec({ preprocessMri: 'yes' }), histoParts(), /preprocessMri/],
    [{ tool: 'histo2mri', command: 'preprocess-mri', options: { orientation: 'coronal' } }, { mri: new Blob([histoMri()]) }, /orientation/],
    [{ tool: 'histo2mri', command: 'preprocess-mri', options: {} }, { mri: new Blob([histoMri()]), mri_mask: new Blob([histoMri()]) }, /mri_mask/],
    [{ tool: 'histo2mri', command: 'preprocess-mri', options: {} }, { histo: new Blob([tinyTiff()]) }, /histo|mri/],
  ];
  for (const [specification, files, reason] of cases) {
    await assert.rejects(
      client.submit(JSON.parse(JSON.stringify(specification)), files),
      error => error.status === 400 && error.code === 'invalid-spec' && reason.test(error.message),
      `${JSON.stringify(specification.options)} ${Object.keys(files).join(',')}`,
    );
  }
});
