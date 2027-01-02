import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createAutomationService } from '../src/automation.js';
import { createMcpServer } from '../src/mcp.js';
import {
  canonicalDescriptorSha256,
  descriptorFromOperation,
  discoverNativeExecutables,
  expandNativeInvocation,
  resolveNativeOptions,
  runNativeSynthseg,
  runNativeTool,
  validateNativeDescriptor,
} from '../src/native.js';
import { readContract } from '../src/contracts.js';
import { createNiftiFromData, createNiftiHeaderFromVolume } from '@neurodesk/webapp-components/file-io/nifti';

const options = { skip: process.platform === 'win32' ? 'The process fixture uses a POSIX executable script.' : false, timeout: 10000 };
const contract = {
  app: 'synthseg',
  appVersion: '0.3.20260924',
  artifacts: {
    labels: { type: 'neuro:label-map', mediaType: 'application/gzip', space: 'subject-1mm', labelSystem: 'FreeSurfer', selector: '#saveBtn' },
  },
};

async function setup(t, mode = 'success', { units = 2, slope = 1, labels = [0, 17, 17, 53, 53, 53, 1000, 1000] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'native-synthseg-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, 'synthseg fixture');
  await writeFile(binary, await readFile(new URL('./fixtures/native-synthseg.mjs', import.meta.url)), { mode: 0o755 });
  const input = join(directory, 'input ; $(not-a-command).nii');
  const header = createNiftiHeaderFromVolume({
    dims: [2, 2, 2],
    hdr: { affine: [[-2, 0.5, 0, 10], [0, 3, 0, -20], [0, 0, 4, 30], [0, 0, 0, 1]] },
  });
  new DataView(header).setUint8(123, units);
  const labelMap = createNiftiFromData(Int32Array.from(labels), header);
  new DataView(labelMap).setFloat32(112, slope, true);
  if (mode === 'invalid-nifti') new DataView(labelMap).setUint8(344, 0);
  if (mode === 'invalid-dimensions') new DataView(labelMap).setInt16(42, 32767, true);
  await writeFile(input, JSON.stringify({ mode, labels: Buffer.from(labelMap).toString('base64') }));
  return {
    contract,
    binary,
    outputDirectory: join(directory, 'output'),
    request: { inputs: { image: [input] }, parameters: { mode: 'fast', ct: true }, engine: 'native', timeoutMs: 5000 },
  };
}

const checksum = bytes => createHash('sha256').update(bytes).digest('hex');

test('native adapter passes literal argv and records actual sidecar provenance and file hashes', options, async t => {
  const args = await setup(t);
  const report = await runNativeSynthseg(args);
  const input = args.request.inputs.image[0];
  assert.deepEqual(JSON.parse(await readFile(`${input}.argv.json`, 'utf8')), [
    '--i', input, '--o', join(args.outputDirectory, 'labels.nii.gz'), '--quiet', '--fast', '--ct',
  ]);
  assert.equal(report.status, 'succeeded');
  assert.equal(report.appVersion, contract.appVersion);
  assert.equal(report.provenance.version, 'fixture-build-4');
  assert.equal(report.provenance.executionProvider, 'metal');
  assert.equal(report.inputs.image.sha256, checksum(await readFile(input)));
  assert.equal(report.artifacts.labels.sha256, checksum(await readFile(join(args.outputDirectory, 'labels.nii.gz'))));
  assert.equal(report.artifacts.labels.labelSystem, 'FreeSurfer');
  assert.equal(report.artifacts.labels.selector, undefined);
  assert.equal(report.measurements.voxelVolumeMl, 0.024);
  assert.deepEqual(report.measurements.geometry.dimensions, [2, 2, 2]);
  assert.equal(report.measurements.geometry.spatialUnits, 'mm');
  assert.deepEqual(report.measurements.labels.find(label => label.id === 17), {
    id: 17, name: 'Left-Hippocampus', voxels: 2, volumeMl: 0.048,
  });
  assert.deepEqual(report.measurements.labels.find(label => label.id === 53), {
    id: 53, name: 'Right-Hippocampus', voxels: 3, volumeMl: 0.07200000000000001,
  });
  const savedBytes = await readFile(join(args.outputDirectory, 'report.json'));
  const savedReport = JSON.parse(savedBytes);
  assert.equal(savedReport.runId, report.runId);
  assert.deepEqual(savedReport.measurements, report.measurements);
  assert.equal(savedReport.artifacts.report, undefined);
  assert.equal(report.artifacts.report.sha256, checksum(savedBytes));
  assert.equal(report.artifacts.report.bytes, savedBytes.length);
});

test('native measurements convert explicit spatial units and omit unknowable volumes', options, async t => {
  for (const [units, factor] of [[1, 1e9], [3, 1e-9], [0, null]]) {
    const report = await runNativeSynthseg(await setup(t, 'success', { units }));
    const left = report.measurements.labels.find(label => label.id === 17);
    assert.equal(left.voxels, 2);
    if (factor === null) {
      assert.equal(report.measurements.voxelVolumeMl, null);
      assert.equal(left.volumeMl, undefined);
      assert.match(report.measurements.volumeUnavailable, /unknown spatial units/);
    } else {
      assert.ok(Math.abs(left.volumeMl - 0.048 * factor) <= 1e-12 * factor);
    }
  }
});

test('native reports reject invalid label images, dimensions and scaled label values', options, async t => {
  for (const mode of ['invalid-nifti', 'invalid-dimensions']) {
    const args = await setup(t, mode);
    await assert.rejects(runNativeSynthseg(args), /Native SynthSeg output/);
    await assert.rejects(readFile(join(args.outputDirectory, 'report.json')), { code: 'ENOENT' });
  }
  for (const options of [{ slope: 0.5 }, { labels: [0, 17, -1, 53, 53, 53, 1000, 1000] }]) {
    const args = await setup(t, 'success', options);
    await assert.rejects(runNativeSynthseg(args), /invalid label/);
    await assert.rejects(readFile(join(args.outputDirectory, 'report.json')), { code: 'ENOENT' });
  }
});

test('native adapter omits false CT and default-mode flags but requires an explicit CT choice', options, async t => {
  const args = await setup(t);
  args.request.parameters = { mode: 'default', ct: false };
  const report = await runNativeSynthseg(args);
  const argv = JSON.parse(await readFile(`${args.request.inputs.image[0]}.argv.json`, 'utf8'));
  assert.equal(argv.includes('--fast'), false);
  assert.equal(argv.includes('--ct'), false);
  assert.equal(report.provenance.ct, false);
  assert.equal(report.provenance.fast, false);
  const missingCt = await setup(t);
  delete missingCt.request.parameters.ct;
  await assert.rejects(runNativeSynthseg(missingCt), /requires an explicit ct parameter/);
  await assert.rejects(readFile(`${missingCt.request.inputs.image[0]}.argv.json`), { code: 'ENOENT' });
});

test('native adapter preserves existing outputs and rejects missing executables', options, async t => {
  const args = await setup(t);
  args.outputDirectory = join(args.binary, '..');
  await assert.rejects(runNativeSynthseg(args), /Output directory must be empty/);
  assert.equal(JSON.parse(await readFile(args.request.inputs.image[0], 'utf8')).mode, 'success');
  const missing = await setup(t);
  missing.binary += '-missing';
  await assert.rejects(runNativeSynthseg(missing), { code: 'ENOENT' });
  await assert.rejects(runNativeSynthseg({ ...missing, binary: '' }), /NEURODESK_SYNTHSEG_BIN/);
});

test('native adapter bounds process diagnostics and reports failing exit status', options, async t => {
  const args = await setup(t, 'fail');
  await assert.rejects(runNativeSynthseg(args), error => {
    assert.equal(error.code, 'NATIVE_EXIT');
    assert.match(error.message, /code 7/);
    assert.match(error.message, /fixture inference error/);
    assert.ok(Buffer.byteLength(error.message) < 66000);
    return true;
  });
  await assert.rejects(readFile(join(args.outputDirectory, 'report.json')), { code: 'ENOENT' });
});

test('native adapter rejects absent, empty, symbolic-link and invalid provenance outputs', options, async t => {
  for (const mode of ['missing', 'empty', 'symlink', 'symlink-report', 'invalid-json', 'wrong-parameters', 'missing-backend']) {
    const args = await setup(t, mode);
    await assert.rejects(runNativeSynthseg(args));
    await assert.rejects(readFile(join(args.outputDirectory, 'report.json')), { code: 'ENOENT' });
  }
});

test('native cancellation kills a process that ignores SIGTERM and leaves no successful report', options, async t => {
  const args = await setup(t, 'hang');
  const controller = new AbortController();
  const running = runNativeSynthseg({ ...args, signal: controller.signal });
  const rejected = assert.rejects(running, { name: 'AbortError' });
  const started = Date.now();
  while (true) {
    try {
      await readFile(`${args.request.inputs.image[0]}.argv.json`);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || Date.now() - started > 3000) throw error;
      await delay(10);
    }
  }
  const aborted = Date.now();
  controller.abort();
  await rejected;
  assert.ok(Date.now() - aborted >= 200, 'the fixture must survive SIGTERM until the SIGKILL fallback');
  assert.ok(Date.now() - started < 3000);
  await assert.rejects(readFile(join(args.outputDirectory, 'report.json')), { code: 'ENOENT' });
});

test('native timeout and cancellation before launch settle without successful reports', options, async t => {
  const args = await setup(t, 'hang');
  args.request.timeoutMs = 150;
  await assert.rejects(runNativeSynthseg(args), { name: 'TimeoutError' });
  const cancelled = await setup(t);
  await assert.rejects(runNativeSynthseg({ ...cancelled, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(readFile(`${cancelled.request.inputs.image[0]}.argv.json`), { code: 'ENOENT' });
});

test('generic native runner executes any app described by scanner.json or automation.json', options, async t => {
  const root = await mkdtemp(join(tmpdir(), 'native-generic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const synthsrContract = {
    ...await readContract(new URL('../../../apps/synthsr/automation.json', import.meta.url)),
    appVersion: '0.7.20261230',
  };
  const operation = {
    ...synthsrContract.operations.synthesize,
    app: synthsrContract.app,
    appVersion: synthsrContract.appVersion,
    schemaVersion: 2,
    operation: 'synthesize',
  };
  const bundleDir = join(root, 'bundles', 'synthsr-0.7.20261230-linux-x64');
  await mkdir(bundleDir, { recursive: true });
  const binary = join(bundleDir, 'synthsr');
  await writeFile(binary, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[1];
const reportIdx = args.indexOf('--report');
writeFileSync(outFile, 'synthetic-volume-bytes');
writeFileSync(args[reportIdx + 1], JSON.stringify({
  tool: 'synthsr',
  argv: args,
  outputs: { synthetic: outFile },
}));
`, { mode: 0o755 });

  const descriptor = descriptorFromOperation(synthsrContract, operation, {
    executable: 'synthsr',
    version: '0.7.20261230',
    target: 'linux-x64',
  });
  await writeFile(join(bundleDir, 'scanner.json'), `${JSON.stringify(descriptor, null, 2)}\n`);

  const standaloneCatalog = {
    apps: {
      synthsr: {
        downloads: [{
          kind: 'cli',
          platform: 'linux-x64',
          scanner: { descriptorSha256: canonicalDescriptorSha256(descriptor) },
        }],
      },
    },
  };
  const discovered = await discoverNativeExecutables({
    env: { NEURODESK_NATIVE_BIN_DIR: join(root, 'bundles') },
    standaloneCatalog,
    platform: 'linux-x64',
  });
  const entry = discovered.get('synthsr');
  assert.ok(entry);
  assert.equal(entry.binary, binary);
  assert.equal(entry.source, 'scanner.json');
  assert.equal(entry.catalogVerified, true);

  const input = join(root, 'scan.nii.gz');
  await writeFile(input, 'input-volume');
  const outputDirectory = join(root, 'out');
  const report = await runNativeTool({
    contract: synthsrContract,
    operation,
    descriptor: entry.descriptor,
    binary: entry.binary,
    outputDirectory,
    request: {
      inputs: { image: [input] },
      parameters: { ct: true, flip: false, sharpen: true },
      engine: 'native',
      timeoutMs: 5000,
    },
  });
  assert.equal(report.status, 'succeeded');
  assert.equal(report.app, 'synthsr');
  assert.equal(report.operation, 'synthesize');
  assert.deepEqual(report.provenance.report.argv, [
    input,
    join(outputDirectory, 'synthetic.nii'),
    '--device', 'cpu', '--quiet', '--report', join(outputDirectory, '.native-report.json'),
    '--ct', '--no-flip',
  ]);
  assert.equal(report.artifacts.synthetic.sha256, checksum(Buffer.from('synthetic-volume-bytes')));
  assert.equal(report.artifacts.report.type, 'neuro:report');
  assert.deepEqual(report.parameters, { ct: true, flip: false, sharpen: true });
  assert.equal(report.provenance.descriptor.catalogVerified, null);

  // H2: explicitly supplying an unmapped browser parameter fails closed instead of silently ignoring it.
  await assert.rejects(runNativeTool({
    contract: synthsrContract,
    operation,
    descriptor: entry.descriptor,
    binary: entry.binary,
    outputDirectory: join(root, 'out-unsupported-param'),
    explicitOptions: ['unmappedParam'],
    request: {
      inputs: { image: [input] },
      parameters: { ct: true, flip: false, sharpen: true, unmappedParam: 42 },
      engine: 'native',
      timeoutMs: 5000,
    },
  }), /parameter "unmappedParam" is not supported/);

  // M2: tampered scanner.json (mismatched descriptorSha256) and wrong-target bundles are rejected.
  const warnings = [];
  const tamperedCatalog = {
    apps: {
      synthsr: {
        downloads: [{ kind: 'cli', platform: descriptor.target, scanner: { descriptorSha256: '0'.repeat(64) } }],
      },
    },
  };
  const rejected = await discoverNativeExecutables({
    env: { NEURODESK_NATIVE_BIN_DIR: join(root, 'bundles') },
    standaloneCatalog: tamperedCatalog,
    onWarning: msg => warnings.push(msg),
  });
  assert.equal(rejected.has('synthsr'), false);
  assert.ok(warnings.some(msg => msg.includes('descriptorSha256 mismatch')));

  const wrongTargetWarnings = [];
  const wrongTargetDir = join(root, 'wrong-target');
  await mkdir(wrongTargetDir, { recursive: true });
  await writeFile(join(wrongTargetDir, 'synthsr'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(wrongTargetDir, 'scanner.json'), `${JSON.stringify({
    ...descriptor,
    target: descriptor.target === 'linux-x64' ? 'macos-arm64' : 'linux-x64',
  }, null, 2)}\n`);
  const wrongTarget = await discoverNativeExecutables({
    env: { NEURODESK_NATIVE_BIN_DIR: wrongTargetDir },
    onWarning: msg => wrongTargetWarnings.push(msg),
  });
  assert.equal(wrongTarget.has('synthsr'), false);
  assert.ok(wrongTargetWarnings.some(msg => msg.includes('does not match host platform')));

  // Verify env var discovery takes precedence and refuses unsafe descriptors or escaped outputs.
  const envDiscovered = await discoverNativeExecutables({
    env: { NEURODESK_NATIVE_BIN_DIR: join(root, 'bundles'), NEURODESK_SYNTHSR_BIN: binary },
  });
  assert.equal(envDiscovered.get('synthsr').source, 'env+scanner.json');

  assert.throws(() => validateNativeDescriptor({ ...descriptor, executable: '../escape' }), /unsafe executable/);
  assert.throws(() => expandNativeInvocation({
    ...descriptor,
    invocation: { ...descriptor.invocation, args: ['{shell:bad}'] },
  }, { inputs: { image: input }, outputDir: outputDirectory }), /disallowed placeholder/);

  const badBin = join(root, 'escape-bin');
  const outsideFile = join(root, 'outside.nii');
  await writeFile(outsideFile, 'outside');
  await writeFile(badBin, `#!/usr/bin/env node
import { symlinkSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
symlinkSync(${JSON.stringify(outsideFile)}, args[1]);
writeFileSync(args[args.indexOf('--report') + 1], JSON.stringify({ outputs: { synthetic: args[1] } }));
`, { mode: 0o755 });
  await assert.rejects(runNativeTool({
    contract: synthsrContract,
    operation,
    descriptor,
    binary: badBin,
    outputDirectory: join(root, 'out-escape'),
    request: { inputs: { image: [input] }, parameters: { ct: false, flip: true, sharpen: true }, engine: 'native', timeoutMs: 5000 },
  }), /nonempty regular file|escapes/);
});

test('native SynthSeg with a scanner.json descriptor still enforces explicit ct and produces label measurements', options, async t => {
  const root = await mkdtemp(join(tmpdir(), 'native-synthseg-scanner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const synthsegContract = await readContract(new URL('../../../apps/synthseg/automation.json', import.meta.url));
  const operation = synthsegContract.operations[synthsegContract.defaultOperation];
  const descriptor = descriptorFromOperation(synthsegContract, operation, { executable: 'synthseg-cli', version: '0.5.20261230' });
  const input = join(root, 'scan.nii.gz');
  await writeFile(input, 'input-volume');

  const niftiHeader = createNiftiHeaderFromVolume({
    dims: [2, 2, 2],
    hdr: { affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] },
  });
  new DataView(niftiHeader).setUint8(123, 2);
  const labelVoxels = Int32Array.from([0, 17, 17, 53, 53, 53, 1000, 1000]);
  const niftiBytes = Buffer.from(createNiftiFromData(labelVoxels, niftiHeader));
  const bin = join(root, 'synthseg-cli');
  await writeFile(bin, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const outDir = args[1];
const reportPath = args[args.indexOf('--report') + 1];
const labelsPath = join(outDir, 'labels.nii');
writeFileSync(labelsPath, Buffer.from(${JSON.stringify(niftiBytes.toString('base64'))}, 'base64'));
writeFileSync(reportPath, JSON.stringify({ outputs: { labels: labelsPath } }));
`, { mode: 0o755 });

  await assert.rejects(runNativeTool({
    contract: synthsegContract,
    operation,
    descriptor,
    binary: bin,
    outputDirectory: join(root, 'out-no-ct'),
    request: { inputs: { image: [input] }, parameters: { mode: 'standard' }, engine: 'native', timeoutMs: 5000 },
  }), /explicit ct parameter/);

  const report = await runNativeTool({
    contract: synthsegContract,
    operation,
    descriptor,
    binary: bin,
    outputDirectory: join(root, 'out-ok'),
    explicitOptions: ['ct', 'mode'],
    request: { inputs: { image: [input] }, parameters: { ct: false, mode: 'fast' }, engine: 'native', timeoutMs: 5000 },
  });
  assert.equal(report.status, 'succeeded');
  assert.ok(report.measurements, 'SynthSeg with scanner.json must still compute FreeSurfer measurements');
  assert.equal(report.measurements.labels.find(label => label.id === 17)?.voxels, 2);
  assert.equal(report.measurements.labels.find(label => label.id === 53)?.voxels, 3);
});

test('every catalog app declaring a scanner descriptor expands its default native invocation cleanly', async () => {
  const appsDir = resolve(fileURLToPath(new URL('../../../apps', import.meta.url)));
  const entries = (await readdir(appsDir, { withFileTypes: true })).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  let checked = 0;
  for (const entry of entries) {
    const file = join(appsDir, entry.name, 'automation.json');
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      continue;
    }
    const ops = parsed.schemaVersion === 2 ? Object.entries(parsed.operations ?? {}) : [['run', parsed]];
    for (const [opName, op] of ops) {
      if (!op?.scanner) continue;
      const descriptor = descriptorFromOperation(parsed, { ...op, app: parsed.app, operation: opName }, { executable: parsed.app });
      const inputs = Object.fromEntries(descriptor.inputs.map(inp => [inp.role, `/tmp/${inp.role}.nii.gz`]));
      const defaults = resolveNativeOptions(descriptor, {
        options: Object.fromEntries(Object.entries(op.parameters ?? {}).map(([k, v]) => [k, v.default])),
        explicitOptions: [],
        contractParameters: op.parameters ?? null,
      });
      const argv = expandNativeInvocation(descriptor, {
        inputs,
        outputDir: '/tmp/out',
        outputFile: '/tmp/out/result.nii.gz',
        reportPath: '/tmp/out/report.json',
        options: defaults,
        explicitOptions: Object.keys(defaults),
      });
      assert.ok(Array.isArray(argv) && argv.length > 0, `${parsed.app}.${opName}`);
      if (parsed.app === 'niimath') {
        assert.deepEqual(argv.slice(-2), ['--preset', 'smooth-2mm']);
      }
      if (parsed.app === 'totalsegmentator') {
        const idx = argv.indexOf('--task');
        assert.ok(idx >= 0 && argv[idx + 1] === 'total_mr', `totalsegmentator native default task: ${argv.join(' ')}`);
      }
      checked += 1;
    }
  }
  assert.ok(checked >= 50, `expected at least 50 scanner-enabled apps, checked ${checked}`);
});

test('MCP run_<app> and runs_start resolve identical native parameters for every scanner app and reject unsupported explicit options', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-native-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sampleNifti = await readFile(new URL('../../../exes/synthseg/test/fixtures/small.nii.gz', import.meta.url));
  const appsDir = resolve(fileURLToPath(new URL('../../../apps', import.meta.url)));
  const entries = (await readdir(appsDir, { withFileTypes: true })).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));

  const contracts = [];
  const nativeBinaries = new Map();
  const scannerCases = [];
  for (const entry of entries) {
    const file = join(appsDir, entry.name, 'automation.json');
    let parsed;
    try {
      parsed = await readContract(file);
    } catch {
      continue;
    }
    const contract = { ...parsed, appVersion: parsed.appVersion ?? '0.1.20270102' };
    const ops = contract.schemaVersion === 2 ? Object.entries(contract.operations ?? {}) : [['run', contract]];
    let hasScanner = false;
    for (const [opName, op] of ops) {
      if (!op?.scanner) continue;
      hasScanner = true;
      scannerCases.push({ contract, opName, op });
    }
    if (!hasScanner) continue;
    contracts.push({ contract, sha256: 'a'.repeat(64) });
    nativeBinaries.set(contract.app, { app: contract.app, binary: `/opt/neurodesk/${contract.app}`, descriptor: null });
  }
  assert.ok(scannerCases.length >= 60, `expected at least 60 scanner operations, found ${scannerCases.length}`);

  const captured = [];
  const service = createAutomationService({
    contracts,
    outputRoot: join(root, 'runs'),
    nativeBinaries,
    execute: async options => {
      captured.push({
        app: options.contract.app,
        operation: options.operation.operation,
        parameters: structuredClone(options.request.parameters),
        explicitOptions: [...options.explicitOptions],
      });
      return { artifacts: {} };
    },
  });
  const server = await createMcpServer(service, { version: '0.14.20270102' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map();
  let nextId = 0;
  clientTransport.onmessage = message => {
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter.resolve(message);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  t.after(async () => {
    await clientTransport.close();
    await server.close();
    await service.close();
  });

  const rpc = (method, params = {}) => new Promise((resolveRpc, rejectRpc) => {
    const id = ++nextId;
    pending.set(id, { resolve: resolveRpc, reject: rejectRpc });
    clientTransport.send({ jsonrpc: '2.0', id, method, params }).catch(rejectRpc);
  });
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'native-parity-test', version: '1.0.0' },
  });
  assert.equal(init.error, undefined);
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

  const waitDone = async runId => {
    for (let i = 0; i < 200; i += 1) {
      const res = await rpc('tools/call', { name: 'runs_get', arguments: { runId } });
      const run = res.result.structuredContent;
      if (run.state !== 'running') return run;
      await delay(5);
    }
    throw new Error(`Run ${runId} did not finish`);
  };

  const inputsDir = join(root, 'inputs');
  await mkdir(inputsDir, { recursive: true });
  const materialiseInputs = async (app, opName, op) => {
    const inputs = {};
    for (const [role, field] of Object.entries(op.inputs ?? {})) {
      if ((field.minimum ?? 1) === 0) continue;
      const formats = field.formats ?? ['nifti'];
      let ext = '.nii.gz';
      let content = sampleNifti;
      if (!formats.includes('nifti')) {
        if (formats.includes('bval') || formats.includes('bvals')) {
          ext = '.bval';
          content = '0 1000\n';
        } else if (formats.includes('csv') || formats.includes('tsv')) {
          ext = '.csv';
          content = 'a,b\n1,2\n';
        } else {
          ext = `.${formats[0]}`;
          content = '{}';
        }
      }
      const filePath = join(inputsDir, `${app}-${opName}-${role}${ext}`);
      await writeFile(filePath, content);
      inputs[role] = [filePath];
    }
    return inputs;
  };

  const byApp = new Map();
  for (const { contract, opName, op } of scannerCases) {
    const inputs = await materialiseInputs(contract.app, opName, op);
    const baseArgs = {
      inputs,
      engine: 'native',
      ...(contract.app === 'synthseg' ? { parameters: { ct: false } } : {}),
    };
    const toolName = opName === contract.defaultOperation
      ? `run_${contract.app.replaceAll('-', '_')}`
      : `run_${contract.app.replaceAll('-', '_')}__${opName.replaceAll('-', '_')}`;

    captured.length = 0;
    const viaRunsStart = await rpc('tools/call', {
      name: 'runs_start',
      arguments: { app: contract.app, ...(opName !== contract.defaultOperation ? { operation: opName } : {}), ...baseArgs },
    });
    assert.notEqual(viaRunsStart.result?.isError, true, `runs_start failed for ${contract.app}.${opName}: ${JSON.stringify(viaRunsStart)}`);
    const startRun = await waitDone(viaRunsStart.result.structuredContent.id);
    assert.equal(startRun.state, 'succeeded', `${contract.app}.${opName} runs_start state`);
    const fromRunsStart = captured[0];

    captured.length = 0;
    const viaRunTool = await rpc('tools/call', { name: toolName, arguments: baseArgs });
    assert.notEqual(viaRunTool.result?.isError, true, `${toolName} failed for ${contract.app}.${opName}: ${JSON.stringify(viaRunTool)}`);
    const toolRun = await waitDone(viaRunTool.result.structuredContent.id);
    assert.equal(toolRun.state, 'succeeded', `${toolName} state`);
    const fromRunTool = captured[0];

    assert.deepEqual(fromRunTool.parameters, fromRunsStart.parameters, `${toolName} parameters must match runs_start`);
    assert.deepEqual(fromRunTool.explicitOptions, fromRunsStart.explicitOptions, `${toolName} explicitOptions must match runs_start`);
    assert.deepEqual(toolRun.request.parameters, startRun.request.parameters, `${toolName} recorded request parameters must match runs_start`);
    byApp.set(`${contract.app}.${opName}`, fromRunTool.parameters);
  }

  // Spot-check the apps whose scanner optionOverrides differ from browser defaults.
  assert.equal(byApp.get('dixon-fat.analyze').mode, 'auto');
  assert.equal(byApp.get('dixon-fat.analyze').imagingFrequencyMHz, 0);
  assert.equal(byApp.get('pc-flow.analyze').phaseEncoding, 'auto');
  assert.equal(byApp.get('pc-flow.analyze').rrIntervalMs, 0);
  assert.equal(byApp.get('cest-mri.analyze').b0Method, 'auto');
  assert.equal(byApp.get('niimath.process').command, 'smooth-2mm');
  assert.equal(byApp.get('totalsegmentator.segment').task, 'total_mr');

  // Explicitly passing an unsupported browser parameter must fail closed via both runs_start and run_<app>.
  const brainInput = join(inputsDir, 'brain-extraction-extract-image.nii.gz');
  for (const [name, args] of [
    ['runs_start', { app: 'brain-extraction', inputs: { image: [brainInput] }, engine: 'native', parameters: { threshold: 0.3 } }],
    ['run_brain_extraction', { inputs: { image: [brainInput] }, engine: 'native', parameters: { threshold: 0.3 } }],
    ['runs_start', { app: 'synthseg', inputs: { image: [join(inputsDir, 'synthseg-segment-image.nii.gz')] }, engine: 'native', parameters: { ct: false, age: 40 } }],
    ['run_synthseg', { inputs: { image: [join(inputsDir, 'synthseg-segment-image.nii.gz')] }, engine: 'native', parameters: { ct: false, age: 40 } }],
  ]) {
    const res = await rpc('tools/call', { name, arguments: args });
    assert.equal(res.result?.isError, true, `${name} must reject unsupported native parameter: ${JSON.stringify(res)}`);
    assert.match(res.result.content[0].text, /not supported by the native executable/);
  }
});

test('rejected sibling scanner.json fails closed for NEURODESK_SYNTHSEG_BIN across hash, target, app and JSON errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'synthseg-fail-closed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const synthsegContract = {
    ...await readContract(new URL('../../../apps/synthseg/automation.json', import.meta.url)),
    appVersion: '0.5.20270102',
  };
  const operation = synthsegContract.operations[synthsegContract.defaultOperation];
  const validDescriptor = descriptorFromOperation(synthsegContract, operation, {
    executable: 'synthseg',
    version: '0.5.20270102',
    target: 'linux-x64',
  });
  const image = join(root, 'head.nii.gz');
  await writeFile(image, await readFile(new URL('../../../exes/synthseg/test/fixtures/small.nii.gz', import.meta.url)));

  const cases = [
    {
      label: 'sha-mismatch',
      content: JSON.stringify(validDescriptor),
      catalog: { apps: { synthseg: { downloads: [{ kind: 'cli', platform: 'linux-x64', scanner: { descriptorSha256: '0'.repeat(64) } }] } } },
      expectedWarning: /descriptorSha256 mismatch/,
    },
    {
      label: 'wrong-target',
      content: JSON.stringify({ ...validDescriptor, target: 'macos-arm64' }),
      catalog: null,
      expectedWarning: /does not match host platform/,
    },
    {
      label: 'wrong-app',
      content: JSON.stringify({ ...validDescriptor, app: 'synthsr' }),
      catalog: null,
      expectedWarning: /does not match NEURODESK_SYNTHSEG_BIN/,
    },
    {
      label: 'malformed-json',
      content: '{not-json',
      catalog: null,
      expectedWarning: /JSON|Expected|Unexpected/,
    },
  ];

  for (const item of cases) {
    const dir = join(root, item.label);
    await mkdir(dir, { recursive: true });
    const binary = join(dir, 'synthseg');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(dir, 'scanner.json'), item.content);
    const warnings = [];
    const nativeBinaries = await discoverNativeExecutables({
      env: { NEURODESK_SYNTHSEG_BIN: binary },
      standaloneCatalog: item.catalog,
      platform: 'linux-x64',
      onWarning: msg => warnings.push(msg),
    });
    assert.equal(nativeBinaries.has('synthseg'), false, `${item.label} must not register synthseg`);
    assert.ok(warnings.some(msg => item.expectedWarning.test(msg)), `${item.label} warnings: ${warnings.join('; ')}`);

    let executed = false;
    const service = createAutomationService({
      contracts: [{ contract: synthsegContract, sha256: 'a'.repeat(64) }],
      outputRoot: join(dir, 'runs'),
      nativeBinaries,
      execute: async () => { executed = true; return { artifacts: {} }; },
    });
    try {
      assert.deepEqual((await service.listApps())[0].availableEngines, ['browser'], `${item.label} must omit native engine`);
      await assert.rejects(
        service.start('synthseg', { inputs: { image: [image] }, engine: 'native', parameters: { ct: false } }),
        /Native SynthSeg is unavailable/,
      );
      assert.equal(executed, false, `${item.label} must never execute rejected binary`);
    } finally {
      await service.close();
    }
  }
});
