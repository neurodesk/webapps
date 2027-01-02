import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { SctAnalysis, jobLabel, parseMetricTable } from '../web/js/controllers/SctAnalysis.js';
import { SCT_IMAGE, SCT_VERSION, validateSctSpec, sctArgv } from '../web/js/app/analysis-spec.js';

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function setup(overrides = {}, browserRunner = null) {
    const { window } = new JSDOM('<body><div id="before"></div></body>', { url: 'https://example.test/sct/' });
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.Option = window.Option;
    const calls = [];
    const csv = 'Timestamp,SCT Version,Filename,MEAN(area)\r\n2026-10-04,7.3,"a,b.nii.gz",23.000000000000004\r\n';
    const done = { id: 'job1', status: 'succeeded', simulated: false, outputs: [{ name: 'morphometry.csv', contentType: 'text/csv' }] };
    const client = {
        baseUrl: 'https://compute.example',
        token: 'paired',
        pair: async () => {},
        info: async () => ({ service: 'neurodesk-compute', runner: 'docker', tools: [{ id: 'sct', version: SCT_VERSION, image: SCT_IMAGE }] }),
        jobs: async () => ({ jobs: [] }),
        submit: async (spec, files) => { calls.push({ spec, files }); return { id: 'job1' }; },
        watch: async () => done,
        output: async () => new Blob([csv]),
        cancel: async id => { calls.push({ cancel: id }); },
        ...overrides,
    };
    const messages = [];
    const progress = Object.fromEntries(['begin', 'end', 'reset', 'setText', 'setIndeterminate', 'setProgress', 'setCancellable', 'stopTimer'].map(method => [method, (...args) => messages.push([method, ...args])]));
    const analysis = new SctAnalysis({ before: document.getElementById('before'), progress, log: () => {}, ...(browserRunner ? { createBrowserRunner: () => browserRunner } : {}) });
    if (browserRunner) return { analysis, calls, messages, client, csv, done, window };
    analysis.execution.value = 'server';
    analysis.execution.onchange();
    analysis.connection.configure({ createClient: () => client });
    analysis.connection.address = client.baseUrl;
    analysis.connection.token = 'code';
    await analysis.connection.connect();
    return { analysis, calls, messages, client, csv, done, window };
}

const turn = () => new Promise(resolve => setImmediate(resolve));

test('standalone morphometry sends only explicit masks and preserves downloaded CSV bytes', async () => {
    const { analysis, calls, csv } = await setup();
    const file = new File(['mask bytes'], 'cord.nii.gz');
    analysis.uploaded.cord = file;
    analysis.slices.value = '2:12,15';
    analysis.perSlice.checked = true;
    analysis.angleCorrection.checked = false;
    assert.equal(calls.length, 0);
    await analysis.run();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].files.cord, file);
    assert.deepEqual(calls[0].spec, { tool: 'sct', command: 'process_segmentation', cord: 'cord', options: { perSlice: true, angleCorrection: false, slices: '2:12,15' } });
    assert.equal(await analysis.outputs['morphometry.csv'].file.text(), csv);
    assert.equal(analysis.table.querySelector('tr:last-child td:last-child').textContent, '23.000000000000004');
    assert.equal(analysis.resultSection.open, true);
});

test('lesion analysis supports no cord and current generated mask selection without submitting automatically', async () => {
    const { analysis, calls } = await setup();
    const lesion = new File(['lesion bytes'], 'generated-lesion.nii');
    analysis.setGenerated({ lesion });
    analysis.command.value = 'analyze_lesion';
    analysis.command.onchange();
    analysis.sources.lesion.value = 'generated';
    assert.equal(calls.length, 0);
    assert.equal(analysis.sources.cord.value, 'none');
    const captured = analysis.capture();
    assert.deepEqual(captured.spec, { tool: 'sct', command: 'analyze_lesion', lesion: 'lesion', options: {} });
    assert.equal(captured.files.lesion, lesion);
    analysis.setGenerated({});
    assert.equal(analysis.sources.lesion.value, 'upload');
    assert.throws(() => analysis.capture(), /Choose a lesion mask/);
});

test('cancel during upload waits for the job receipt then cancels server work', async () => {
    const submitted = deferred();
    const watched = deferred();
    const { analysis, calls, messages } = await setup({ submit: () => submitted.promise, watch: () => watched.promise });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    const running = analysis.run();
    await analysis.cancel();
    assert.equal(analysis.busy, true);
    submitted.resolve({ id: 'upload-race' });
    await turn();
    assert.deepEqual(calls, [{ cancel: 'upload-race' }]);
    assert.equal(analysis.busy, true);
    watched.resolve(Promise.reject(Object.assign(new Error('Job was cancelled'), { code: 'cancelled' })));
    await running;
    assert.equal(analysis.busy, false);
    assert.ok(messages.some(([method, text]) => method === 'end' && text === 'Analysis cancelled'));
});

test('cancel after processing finishes clears busy state and never publishes partial downloads', async () => {
    const output = deferred();
    const { analysis, messages } = await setup({ output: () => output.promise });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    const running = analysis.run();
    await turn();
    await analysis.cancel();
    output.resolve(new Blob(['csv']));
    await running;
    assert.deepEqual(analysis.outputs, {});
    assert.ok(messages.some(([method, text]) => method === 'end' && text === 'Analysis cancelled'));
});

test('replaced inputs discard late output and allow retry with the new selection', async () => {
    const output = deferred();
    const { analysis } = await setup({ output: () => output.promise });
    analysis.uploaded.cord = new File(['old'], 'old.nii');
    const running = analysis.run();
    await turn();
    analysis.uploaded.cord = new File(['new'], 'new.nii');
    analysis.invalidate();
    output.resolve(new Blob(['old results']));
    await running;
    assert.equal(analysis.table.childElementCount, 0);
    assert.deepEqual(analysis.outputs, {});
    assert.equal(analysis.capture().files.cord.name, 'new.nii');
});

test('clearing generated results keeps analysis of uploaded masks and cancels analysis of generated ones', async () => {
    const watched = deferred();
    const { analysis, calls } = await setup({ watch: () => watched.promise });
    analysis.setGenerated({ cord: new File(['generated'], 'generated.nii') });
    analysis.uploaded.cord = new File(['uploaded'], 'uploaded.nii');
    const uploadedRun = analysis.run();
    await turn();
    analysis.setGenerated({});
    assert.equal(analysis.busy, true);
    assert.equal(calls.filter(call => call.cancel).length, 0);
    watched.resolve({ id: 'job1', outputs: [] });
    await uploadedRun;

    const generated = new File(['generated'], 'generated.nii');
    analysis.setGenerated({ cord: generated });
    analysis.sources.cord.value = 'generated';
    const pending = deferred();
    analysis.connection.client.watch = () => pending.promise;
    const generatedRun = analysis.run();
    await turn();
    analysis.setGenerated({ cord: generated });
    assert.equal(calls.filter(call => call.cancel).length, 0);
    analysis.setGenerated({});
    assert.deepEqual(calls.filter(call => call.cancel), [{ cancel: 'job1' }]);
    pending.resolve({ id: 'job1', outputs: [] });
    await generatedRun;
});

test('a server-confirmed cancellation reports one cancelled status', async () => {
    const watched = deferred();
    const { analysis, messages } = await setup({ watch: () => watched.promise });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    const running = analysis.run();
    await turn();
    await analysis.cancel();
    watched.resolve(Promise.reject(Object.assign(new Error('Job was cancelled'), { code: 'cancelled' })));
    await running;
    const ends = messages.filter(([method]) => method === 'end');
    assert.deepEqual(ends, [['end', 'Analysis cancelled', { success: false }]]);
});

test('an unconfirmed server cancel keeps the job active instead of reporting it cancelled', async () => {
    const watched = deferred();
    const { analysis, messages } = await setup({
        watch: () => watched.promise,
        cancel: async () => { throw new DOMException('Request timed out', 'TimeoutError'); },
    });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    const running = analysis.run();
    await turn();
    await analysis.cancel();
    assert.ok(messages.some(([method, text]) => method === 'setText' && /not confirmed/i.test(text)));
    watched.resolve({ id: 'job1', status: 'succeeded', outputs: [{ name: 'morphometry.csv', contentType: 'text/csv' }] });
    await running;
    const ends = messages.filter(([method]) => method === 'end');
    assert.ok(ends.some(([, text]) => /results ready/i.test(text)));
    assert.ok(!ends.some(([, text]) => /cancelled/i.test(text)));
});

test('cancel during upload that times out continues watching instead of reporting cancelled', async () => {
    const submitted = deferred();
    const watched = deferred();
    let watchCalls = 0;
    const { analysis, messages } = await setup({
        submit: () => submitted.promise,
        cancel: async () => { throw new DOMException('Request timed out', 'TimeoutError'); },
        watch: () => { watchCalls += 1; return watched.promise; },
    });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    const running = analysis.run();
    await analysis.cancel();
    submitted.resolve({ id: 'upload-timeout' });
    await turn();
    await turn();
    assert.equal(watchCalls, 1, 'watch must still run after upload-time cancel times out');
    assert.ok(messages.some(([method, text]) => method === 'setText' && /not confirmed/i.test(text)));
    watched.resolve({ id: 'upload-timeout', status: 'succeeded', outputs: [{ name: 'morphometry.csv', contentType: 'text/csv' }] });
    await running;
    assert.ok(analysis.outputs['morphometry.csv']);
    assert.ok(!messages.some(([method, text]) => method === 'end' && text === 'Analysis cancelled'));
});

test('a server job that succeeds despite a cancel request still delivers its outputs', async () => {
    // Case A: cancel response itself reports the job already succeeded.
    const watchedA = deferred();
    const { analysis: analysisA, messages: messagesA } = await setup({
        watch: () => watchedA.promise,
        cancel: async () => ({ id: 'job1', status: 'succeeded' }),
    });
    analysisA.uploaded.cord = new File(['mask'], 'cord.nii');
    const runA = analysisA.run();
    await turn();
    await analysisA.cancel();
    watchedA.resolve({ id: 'job1', status: 'succeeded', outputs: [{ name: 'morphometry.csv', contentType: 'text/csv' }] });
    await runA;
    assert.ok(analysisA.outputs['morphometry.csv']);
    assert.ok(!messagesA.some(([method, text]) => method === 'end' && text === 'Analysis cancelled'));

    // Case B: watch resolves with succeeded before a pending cancel fails.
    const watchedB = deferred();
    const cancelB = deferred();
    const { analysis: analysisB, messages: messagesB } = await setup({
        watch: () => watchedB.promise,
        cancel: () => cancelB.promise,
    });
    analysisB.uploaded.cord = new File(['mask'], 'cord.nii');
    const runB = analysisB.run();
    await turn();
    const cancellingB = analysisB.cancel();
    watchedB.resolve({ id: 'job1', status: 'succeeded', outputs: [{ name: 'morphometry.csv', contentType: 'text/csv' }] });
    await runB;
    cancelB.resolve(Promise.reject(new DOMException('Request timed out', 'TimeoutError')));
    await cancellingB;
    assert.ok(analysisB.outputs['morphometry.csv']);
    assert.ok(!messagesB.some(([method, text]) => method === 'end' && text === 'Analysis cancelled'));
});

test('previous jobs are labelled by analysis name', () => {
    assert.match(jobLabel({ command: 'process_segmentation', status: 'succeeded', createdAt: '2026-10-04T03:00:00Z' }), /^Cord morphometry · succeeded · (?!2026-10-04T)/);
    assert.equal(jobLabel({ command: 'analyze_lesion', status: 'running', createdAt: 'unknown' }), 'Lesion analysis · running · unknown');
});

test('unsupported native runtime is rejected before upload and selected files remain retryable', async () => {
    const { analysis, calls, messages } = await setup({ info: async () => ({ service: 'neurodesk-compute', runner: 'native', tools: [{ id: 'sct', version: SCT_VERSION, image: SCT_IMAGE }] }) });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    await analysis.run();
    assert.equal(calls.length, 0);
    assert.equal(analysis.uploaded.cord.name, 'cord.nii');
    assert.ok(messages.some(([, text]) => String(text).includes('pinned SCT')));
});

test('SCT schemas keep native defaults and reject unsupported scientific options', () => {
    const spec = validateSctSpec({ tool: 'sct', command: 'process_segmentation', cord: 'cord' }, ['cord']);
    assert.deepEqual(sctArgv(spec, { cord: 'cord.nii' }), ['sct_process_segmentation', '-i', '/job/in/cord.nii', '-o', '/job/out/morphometry.csv']);
    for (const options of [{ slices: '4:1' }, { slices: '1;rm' }, { angleCorrection: 'yes' }, { perSlice: 1 }, { atlas: '/tmp' }]) {
        assert.throws(() => validateSctSpec({ ...spec, options }, ['cord']));
    }
    assert.deepEqual(parseMetricTable('A,B\r\n"x,y","a""b"\r\n'), [['A', 'B'], ['x,y', 'a"b']]);
});

test('browser analysis needs no server and preserves mask inputs and every artifact byte', async () => {
    const bytes = new Uint8Array([0, 255, 128, 1]);
    let request;
    const { analysis, calls } = await setup({}, {
        run: async value => { request = value; return [{ name: 'lesion_analysis.xlsx', contentType: 'application/octet-stream', bytes }]; },
        cancel: () => {},
    });
    const cord = new File(['original mask'], 'cord.nii');
    analysis.uploaded.cord = cord;
    assert.equal(analysis.execution.value, 'browser');
    assert.equal(analysis.computePanel.hidden, true);
    assert.equal(analysis.previousPanel.hidden, true);
    await analysis.run();
    assert.equal(request.files.cord, cord);
    assert.deepEqual(request.spec, analysis.capture().spec);
    assert.deepEqual(calls, []);
    assert.deepEqual(new Uint8Array(await analysis.outputs['lesion_analysis.xlsx'].file.arrayBuffer()), bytes);
    assert.match(analysis.resultNote.textContent, /WebAssembly results may differ/);
    assert.equal(analysis.busy, false);
});

test('browser cancellation clears busy state and allows retry', async () => {
    let rejectRun;
    let attempts = 0;
    const { analysis, messages } = await setup({}, {
        run: () => {
            attempts += 1;
            return attempts === 1 ? new Promise((_resolve, reject) => { rejectRun = reject; }) : Promise.resolve([]);
        },
        cancel: () => rejectRun(new DOMException('Cancelled', 'AbortError')),
    });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    const running = analysis.run();
    assert.equal(analysis.busy, true);
    await analysis.cancel();
    await running;
    assert.equal(analysis.busy, false);
    assert.deepEqual(analysis.outputs, {});
    assert.ok(messages.some(([method, text]) => method === 'end' && text === 'Analysis cancelled'));
    await analysis.run();
    assert.equal(attempts, 2);
    assert.equal(analysis.resultSection.open, true);
});

test('browser late results from replaced inputs are discarded', async () => {
    const pending = deferred();
    const { analysis } = await setup({}, { run: () => pending.promise, cancel: () => {} });
    analysis.uploaded.cord = new File(['old'], 'old.nii');
    const running = analysis.run();
    analysis.uploaded.cord = new File(['new'], 'new.nii');
    analysis.invalidate();
    pending.resolve([{ name: 'morphometry.csv', contentType: 'text/csv', bytes: new TextEncoder().encode('A\nold\n') }]);
    await running;
    assert.deepEqual(analysis.outputs, {});
    assert.equal(analysis.table.childElementCount, 0);
    assert.equal(analysis.resultSection.open, false);
    assert.equal(analysis.capture().files.cord.name, 'new.nii');
});

test('browser runner errors keep masks retryable and report the failure', async () => {
    const { analysis, messages } = await setup({}, { run: async () => { throw new Error('Runtime failed'); }, cancel: () => {} });
    analysis.uploaded.cord = new File(['mask'], 'cord.nii');
    await analysis.run();
    assert.equal(analysis.busy, false);
    assert.equal(analysis.uploaded.cord.name, 'cord.nii');
    assert.deepEqual(analysis.outputs, {});
    assert.ok(messages.some(([method, text]) => method === 'end' && text === 'Analysis failed: Runtime failed'));
});

test('the SCT image pin is identical everywhere it is declared', async () => {
    const read = path => readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');
    const sharedSpec = JSON.parse(await read('apps/spinalcordtoolbox/web/js/app/analysis-spec.json'));
    assert.equal(sharedSpec.image, SCT_IMAGE);
    assert.equal(sharedSpec.version, SCT_VERSION);
    assert.equal(JSON.parse(await read('registry/neurocontainers.json')).containers.spinalcordtoolbox.image, SCT_IMAGE);
    const rust = await read('exes/compute-server/src/tools/sct.rs');
    assert.ok(rust.includes('include!(concat!(env!("OUT_DIR"), "/sct_spec.rs"));'));
    assert.ok(rust.includes('analysis-spec.json'));
    assert.equal(rust.includes('vnmd/spinalcordtoolbox_'), false, 'sct.rs must read its image from analysis-spec.json instead of duplicating it');
    for (const path of ['docs/architecture/remote-compute-protocol.md', 'exes/compute-server/README.md', 'apps/spinalcordtoolbox/README.md']) {
        assert.ok((await read(path)).includes(SCT_IMAGE), path);
    }
});
