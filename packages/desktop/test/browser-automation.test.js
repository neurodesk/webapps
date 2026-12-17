import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createAutomationService } from '../src/automation.js';
import { runBrowserOperation } from '../src/browser-automation.js';
import { completeBrowserArtifacts } from '../src/artifact-completion.js';
import { generateJob, operationFor, parseContract, validateRequest } from '../src/contracts.js';
import { readJob } from '../src/jobs.js';
import { describeFile } from '../src/reports.js';

const contract = parseContract({ schemaVersion: 2, app: 'registration', appVersion: '0.1.20260928',
  title: 'Registration', description: 'Register a moving image.', defaultOperation: 'register', operations: {
    register: { title: 'Register', description: 'Register two inputs.', mode: 'batch', engines: ['browser'], parameters: {},
      inputs: Object.fromEntries(['moving', 'fixed'].map(role => [role, {
        type: 'neuro:volume', source: 'files', formats: ['nifti'], minimum: 1, maximum: 1, description: role,
      }])),
      artifacts: { registered: { type: 'neuro:volume', mediaType: 'application/x-nifti', minimum: 1, maximum: 1 } },
    },
  },
});

async function fixture(t, { tamperInput = false, tamperOutput = false, failure, delayedDownload = false, countInput = false } = {}) {
  const definition = structuredClone(contract);
  if (countInput) {
    const fields = definition.operations.register.inputs;
    fields.moving.record = 'count';
    fields.fixed.record = 'files';
    fields.optional = { ...fields.moving, minimum: 0 };
  }
  const appContract = parseContract(definition);
  const root = await mkdtemp(join(tmpdir(), 'desktop-browser-operation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = {};
  const image = gunzipSync(await readFile(new URL('../../../exes/synthseg/test/fixtures/small.nii.gz', import.meta.url)));
  for (const role of ['moving', 'fixed']) {
    const file = join(root, `${role}.nii`);
    await writeFile(file, image);
    inputs[role] = [file];
  }
  const request = await validateRequest(appContract, { inputs });
  const adopted = {};
  const session = new EventEmitter();
  let uploaded;
  let attached = false;
  let report;
  let pendingDownload;
  const data = Buffer.from('registered-image');
  const descriptor = { role: 'registered', type: 'neuro:volume', mediaType: 'application/x-nifti',
    filename: 'registered.nii', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  const contents = {
    session,
    isDestroyed: () => false,
    debugger: {
      attach() { attached = true; }, isAttached: () => attached, detach() { attached = false; },
      async sendCommand(command, args) {
        if (command === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (command === 'DOM.querySelector') return { nodeId: 2 };
        if (command === 'DOM.setFileInputFiles') uploaded = args.files;
      },
    },
    async executeJavaScript(code) { return vm.runInNewContext(code, { neurodeskAutomation: { dispatch } }); },
  };
  async function dispatch(command, args = {}) {
    if (command === 'describe') return appContract;
    if (command === 'adopt') {
      if (countInput && args.role === 'moving') {
        adopted.moving = { count: 1, bytes: image.length };
        adopted.optional = { count: 0, bytes: 0 };
      } else {
        adopted[args.role] = await Promise.all(uploaded.map(describeFile));
      }
      return { count: uploaded.length };
    }
    if (command === 'start') {
      report = { schemaVersion: 2, app: contract.app, appVersion: contract.appVersion, operation: 'register',
        runId: 'run-one', status: 'succeeded', inputs: structuredClone(adopted), parameters: {}, artifacts: { registered: descriptor } };
      if (countInput && tamperInput) Object.assign(report.inputs.moving, tamperInput);
      else if (tamperInput) report.inputs.fixed = report.inputs.moving;
      return { runId: 'run-one' };
    }
    if (command === 'snapshot') {
      if (pendingDownload) {
        const finish = pendingDownload;
        pendingDownload = undefined;
        await finish();
      }
      return failure
        ? { runId: 'run-one', state: 'failed', error: failure }
        : { runId: 'run-one', state: 'succeeded', message: 'Loading fitted map in the viewer', report };
    }
    if (command === 'download') {
      const item = new EventEmitter();
      const bytes = args.artifactId === 'report' ? Buffer.from(JSON.stringify(report)) : tamperOutput ? Buffer.from('tampered image') : data;
      let path;
      Object.assign(item, { getFilename: () => args.artifactId === 'report' ? 'report.json' : 'registered.nii',
        getReceivedBytes: () => bytes.length, setSavePath(value) { path = value; }, cancel() {} });
      session.emit('will-download', {}, item, contents);
      const finish = async () => {
        await writeFile(path, bytes);
        item.emit('done', {}, 'completed');
      };
      if (delayedDownload) pendingDownload = finish;
      else await finish();
    }
  }
  const run = async ({ signal, assertHostHealthy = () => {}, accept = async () => {}, onProgress } = {}) => {
    const { report } = await completeBrowserArtifacts(contents, { outputDirectory: join(root, 'outputs'), signal, assertHostHealthy }, async artifacts => {
      const report = await runBrowserOperation(contents, { contract: appContract, operation: operationFor(appContract), request, artifacts, signal, onProgress });
      await accept(report);
      return { report };
    });
    return report;
  };
  return { root, request, run, contents, adopted, appContract };
}

test('operation jobs round-trip two typed inputs and verify exact output/report downloads', async t => {
  const { root, request, run, contents, adopted } = await fixture(t);
  const path = join(root, 'job.json');
  await writeFile(path, JSON.stringify(generateJob(contract, request)));
  const job = await readJob(path);
  assert.deepEqual(job.request, request);
  const report = await run();
  assert.deepEqual(report.inputs, adopted);
  assert.equal(report.artifacts.registered.role, 'registered');
  assert.ok(report.artifacts.report.sha256);
  assert.equal(JSON.parse(await readFile(join(root, 'outputs/job-result.json'))).runId, 'run-one');
  assert.equal(contents.debugger.isAttached(), false);
  assert.equal(contents.session.listenerCount('will-download'), 0);
});

test('count-only roles verify totals alongside file hashes and reject leaked or incorrect details', async t => {
  const { run, adopted } = await fixture(t, { countInput: true });
  const report = await run();
  assert.deepEqual(report.inputs, adopted);
  assert.deepEqual(report.inputs.optional, { count: 0, bytes: 0 });
  assert.equal(report.inputs.fixed[0].filename, 'fixed.nii');
  for (const tamperInput of [{ count: 2 }, { bytes: 1 }, { filename: 'private.nii' }, { sha256: 'a'.repeat(64) }]) {
    const invalid = await fixture(t, { countInput: true, tamperInput });
    await assert.rejects(invalid.run(), /input count or byte total/);
  }
});

test('export progress identifies files instead of retaining the completed app preview message', { timeout: 10000 }, async t => {
  const { run } = await fixture(t, { delayedDownload: true });
  const messages = [];
  await run({ onProgress: snapshot => messages.push(snapshot.message) });
  assert.deepEqual([...new Set(messages)], [
    'Loading fitted map in the viewer',
    'Exporting registered (1/2)',
    'Exporting report (2/2)',
    'Verifying exported artifacts',
  ]);
  const firstExport = messages.findIndex(message => message.startsWith('Exporting '));
  assert.ok(messages.slice(firstExport).every(message => message !== 'Loading fitted map in the viewer'));
});

test('reports cannot substitute an input role or stale downloaded artifact', async t => {
  for (const options of [{ tamperInput: true }, { tamperOutput: true }]) {
    const { root, run } = await fixture(t, options);
    await assert.rejects(run(), /input hashes|checksum/);
    await assert.rejects(readFile(join(root, 'outputs/job-result.json')), { code: 'ENOENT' });
  }
});

test('ambiguous DICOM series returns actionable candidates immediately', async t => {
  const candidates = [{ sha256: 'a'.repeat(64), filename: 'series-1.nii.gz' }, { sha256: 'b'.repeat(64), filename: 'series-2.nii.gz' }];
  const { run, contents } = await fixture(t, { failure: { code: 'SERIES_SELECTION_REQUIRED', message: 'Choose a series', candidates } });
  await assert.rejects(run(), error => error.code === 'SERIES_SELECTION_REQUIRED' && assert.deepEqual(error.candidates, candidates) === undefined);
  assert.equal(contents.session.listenerCount('will-download'), 0);
});

test('host rejection after an operation verifies preserves downloads without publishing completion', async t => {
  const { root, run } = await fixture(t);
  let blocked = false;
  await assert.rejects(run({
    accept: async report => {
      assert.equal(report.runId, 'run-one');
      await assert.rejects(readFile(join(root, 'outputs/job-result.json')), { code: 'ENOENT' });
      blocked = true;
    },
    assertHostHealthy() { if (blocked) throw new Error('Offline asset missing'); },
  }), /Offline asset missing/);
  assert.equal(await readFile(join(root, 'outputs/registered.nii'), 'utf8'), 'registered-image');
  await assert.rejects(readFile(join(root, 'outputs/job-result.json')), { code: 'ENOENT' });
});

test('renderer loss rejects an outstanding browser command with its actual exit reason', async () => {
  const { browserDispatcher, watchRendererExit } = await import('../src/browser-automation.js');
  const contents = new EventEmitter();
  contents.executeJavaScript = () => new Promise(() => {});
  const renderer = watchRendererExit(contents);
  const page = browserDispatcher(contents, { signal: renderer.signal, timeoutMs: 7200000 });
  const pending = page.ready();
  contents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 9 });
  await assert.rejects(pending, error => error.code === 'RENDERER_EXIT' && /oom \(exit code 9\)/.test(error.message));
  renderer.dispose();
  assert.equal(contents.listenerCount('render-process-gone'), 0);
});

test('disposing a completed renderer watcher leaves intentional destruction successful', async () => {
  const { watchRendererExit } = await import('../src/browser-automation.js');
  const contents = new EventEmitter();
  const renderer = watchRendererExit(contents);
  renderer.dispose();
  contents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
  assert.equal(renderer.signal.aborted, false);
});

test('count-only and companion-paired file transfers reject duplicate basenames before flattening directories', async t => {
  for (const mode of ['volume', 'count', 'bids']) {
    const { root, run, request, adopted, appContract } = await fixture(t, { countInput: mode === 'count' });
    appContract.operations.register.inputs.moving.maximum = 2;
    if (mode === 'bids') appContract.operations.register.inputs.moving.type = 'neuro:bids';
    await mkdir(join(root, 'private'));
    const copy = join(root, 'private', 'moving.nii');
    await writeFile(copy, await readFile(request.inputs.moving[0]));
    request.inputs.moving.push(copy);
    if (mode === 'volume') {
      await run();
      continue;
    }
    await assert.rejects(run(), error => {
      assert.match(error.message, /Duplicate input basename/);
      assert.doesNotMatch(error.message, /private|moving.nii/);
      return true;
    });
    assert.deepEqual(adopted, {});
  }
});

test('count-only requests keep paths out of validation errors, snapshots and run.json on success and failure', async t => {
  const { root, appContract, request } = await fixture(t, { countInput: true });
  const folder = join(root, 'sensitive-folder');
  await mkdir(folder);
  const path = join(folder, 'sensitive-name.nii');
  const bytes = await readFile(request.inputs.moving[0]);
  await writeFile(path, bytes);
  request.inputs.moving = [path];
  const privateNames = /sensitive-folder|sensitive-name/;
  for (const moving of [['sensitive-name.nii'], [path + '.missing'], [path, path], [folder]]) {
    await assert.rejects(validateRequest(appContract, { inputs: { ...request.inputs, moving } }), error => {
      assert.doesNotMatch(error.message, privateNames);
      return true;
    });
  }
  for (const fail of [false, true]) {
    const service = createAutomationService({
      contracts: [{ contract: appContract, sha256: 'a'.repeat(64) }], outputRoot: join(root, 'runs'),
      async execute({ request: live, onProgress }) {
        assert.deepEqual(live.inputs.moving, [path]);
        onProgress({ state: 'running', message: path });
        if (fail) throw Object.assign(new Error(path), { candidates: [path], code: path });
        return { inputs: live.inputs, artifacts: {} };
      },
    });
    const start = await service.start(appContract.app, request);
    assert.doesNotMatch(JSON.stringify(start), privateNames);
    assert.deepEqual(start.request.inputs.moving, { count: 1, bytes: bytes.length });
    let result = start;
    while (result.state === 'running') {
      await new Promise(resolve => setTimeout(resolve, 5));
      result = await service.get(start.id);
    }
    assert.equal(result.state, fail ? 'failed' : 'succeeded');
    assert.doesNotMatch(JSON.stringify(result), privateNames);
    await service.close();
    const saved = await readFile(join(root, 'runs', start.id, 'run.json'), 'utf8');
    assert.doesNotMatch(saved, privateNames);
    assert.deepEqual(JSON.parse(saved).request.inputs.moving, start.request.inputs.moving);
  }
});

test('service.validate redacts count-only paths, rejects selections on count-only DICOM roles and blocks cross-directory companion collisions', async t => {
  const { root, appContract, request, run } = await fixture(t, { countInput: true });
  const dirA = join(root, 'participant-A');
  const dirB = join(root, 'participant-B');
  await mkdir(dirA);
  await mkdir(dirB);
  const scanA = join(dirA, 'moving.nii');
  const sidecarB = join(dirB, 'moving.json');
  const bytes = await readFile(request.inputs.moving[0]);
  await writeFile(scanA, bytes);
  await writeFile(sidecarB, '{"PatientID":"B"}');

  // Public validate() must not expose private file paths for count-only inputs.
  const service = createAutomationService({
    contracts: [{ contract: appContract, sha256: 'a'.repeat(64) }],
    outputRoot: join(root, 'runs-validate'),
    async execute() { throw new Error('not executed'); },
  });
  const validated = await service.validate(appContract.app, { inputs: { ...request.inputs, moving: [scanA] } });
  assert.deepEqual(validated.inputs.moving, { count: 1, bytes: bytes.length });
  assert.doesNotMatch(JSON.stringify(validated), /participant-A|moving\.nii/);
  await service.close();

  // Count-only DICOM-capable roles reject checksum selections at schema validation.
  const dicomDef = structuredClone(appContract);
  dicomDef.operations.register.inputs.moving.formats = ['dicom', 'nifti'];
  const dicomContract = parseContract(dicomDef);
  await assert.rejects(validateRequest(dicomContract, {
    inputs: { ...request.inputs, moving: [scanA] },
    selections: { moving: 'a'.repeat(64) },
  }));

  // Flattening participant-A/moving.nii + participant-B/moving.json must be rejected.
  appContract.operations.register.inputs.moving.maximum = 2;
  request.inputs.moving = [scanA, sidecarB];
  await assert.rejects(run(), error => {
    assert.equal(error.code, 'DUPLICATE_BASENAME');
    assert.doesNotMatch(error.message, /participant-A|participant-B|moving/);
    return true;
  });

  // Non-count neuro:dicom-series contracts (dcm2niix, DICOM View, mri2vid, dicompare, reproin)
  // still allow multi-series DICOM slices sharing basenames like A/IM0001.dcm and B/IM0001.dcm.
  const nonCount = await fixture(t, { countInput: false });
  nonCount.appContract.operations.register.inputs.moving.type = 'neuro:dicom-series';
  nonCount.appContract.operations.register.inputs.moving.formats = ['dicom'];
  nonCount.appContract.operations.register.inputs.moving.maximum = 2;
  const dcmA = join(nonCount.root, 'seriesA', 'IM0001.dcm');
  const dcmB = join(nonCount.root, 'seriesB', 'IM0001.dcm');
  await mkdir(join(nonCount.root, 'seriesA'));
  await mkdir(join(nonCount.root, 'seriesB'));
  await writeFile(dcmA, new Uint8Array([1, 2, 3]));
  await writeFile(dcmB, new Uint8Array([4, 5, 6]));
  nonCount.request.inputs.moving = [dcmA, dcmB];
  const res = await nonCount.run();
  assert.equal(res.inputs.moving.length, 2);

  // Non-count non-companion multi-file inputs (e.g. table-stack CSVs from separate folders)
  // must not be rejected for sharing a basename.
  const csvFixture = await fixture(t, { countInput: false });
  csvFixture.appContract.operations.register.inputs.moving.type = 'file:table';
  csvFixture.appContract.operations.register.inputs.moving.formats = ['csv', 'tsv'];
  csvFixture.appContract.operations.register.inputs.moving.maximum = 2;
  const csvA = join(csvFixture.root, 'table1', 'results.csv');
  const csvB = join(csvFixture.root, 'table2', 'results.csv');
  await mkdir(join(csvFixture.root, 'table1'));
  await mkdir(join(csvFixture.root, 'table2'));
  await writeFile(csvA, 'index\n1\n');
  await writeFile(csvB, 'index\n2\n');
  csvFixture.request.inputs.moving = [csvA, csvB];
  const csvRes = await csvFixture.run();
  assert.equal(csvRes.inputs.moving.length, 2);

  // Independent multi-directory NIfTI stacks without sidecar/gradient companions (e.g. NeSVoR)
  // must not be rejected for sharing a basename, while NIfTI + cross-directory sidecar still rejects.
  const stackFixture = await fixture(t, { countInput: false });
  stackFixture.appContract.operations.register.inputs.moving.type = 'neuro:volume';
  stackFixture.appContract.operations.register.inputs.moving.formats = ['nifti'];
  stackFixture.appContract.operations.register.inputs.moving.maximum = 2;
  const stackA = join(stackFixture.root, 'stack1', 'acquisition.nii');
  const stackB = join(stackFixture.root, 'stack2', 'acquisition.nii');
  const stackBJson = join(stackFixture.root, 'stack2', 'acquisition.json');
  await mkdir(join(stackFixture.root, 'stack1'));
  await mkdir(join(stackFixture.root, 'stack2'));
  await writeFile(stackA, bytes);
  await writeFile(stackB, bytes);
  await writeFile(stackBJson, '{}');
  stackFixture.request.inputs.moving = [stackA, stackB];
  const stackRes = await stackFixture.run();
  assert.equal(stackRes.inputs.moving.length, 2);

  const pairFixture = await fixture(t, { countInput: false });
  pairFixture.appContract.operations.register.inputs.moving.maximum = 2;
  pairFixture.request.inputs.moving = [stackA, stackBJson];
  await assert.rejects(pairFixture.run(), error => error.code === 'DUPLICATE_BASENAME');
});
