import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserAnalysisRunner } from '../web/js/app/browser-analysis.js';
import * as sctAnalysis from '../web/js/controllers/SctAnalysis.js';
const { SctAnalysis } = sctAnalysis;

function fixture() {
    const workers = [];
    const runner = createBrowserAnalysisRunner({ createWorker: () => {
        const worker = { sent: [], terminated: false, terminate() { this.terminated = true; }, postMessage(message) { this.sent.push(message); } };
        workers.push(worker);
        return worker;
    } });
    return { runner, workers };
}
const spec = { tool: 'sct', command: 'process_segmentation', cord: 'cord', options: {} };
const turn = () => new Promise(resolve => setImmediate(resolve));

test('worker receives unchanged mask bytes and returns original artifact bytes', async () => {
    const { runner, workers } = fixture();
    const running = runner.run({ spec, files: { cord: new File([new Uint8Array([0, 1, 255])], 'uploaded.nii.gz') } });
    await turn();
    assert.deepEqual(workers[0].sent[0].inputs[0], { role: 'cord', name: 'cord.nii.gz', bytes: new Uint8Array([0, 1, 255]) });
    const outputs = [{ name: 'morphometry.csv', bytes: new Uint8Array([2, 3]), contentType: 'text/csv' }];
    workers[0].onmessage({ data: { type: 'result', outputs } });
    assert.equal(await running, outputs);
    assert.equal(workers[0].terminated, true);
});

test('cancellation during mask reading terminates the worker and prevents late submission', async () => {
    const { runner, workers } = fixture();
    let resolve;
    const bytes = new Promise(done => { resolve = done; });
    const running = runner.run({ spec, files: { cord: { name: 'mask.nii', arrayBuffer: () => bytes } } });
    runner.cancel();
    await assert.rejects(running, error => error.name === 'AbortError');
    resolve(new ArrayBuffer(2));
    await turn();
    assert.equal(workers[0].terminated, true);
    assert.deepEqual(workers[0].sent, []);
    const retry = runner.run({ spec, files: { cord: new File(['mask'], 'mask.nii') } });
    await turn();
    workers[0].onmessage({ data: { type: 'result', outputs: ['stale'] } });
    workers[1].onmessage({ data: { type: 'result', outputs: [] } });
    assert.deepEqual(await retry, []);
});

test('worker failure rejects the run and releases it for retry', async () => {
    const { runner, workers } = fixture();
    const running = runner.run({ spec, files: { cord: new File(['mask'], 'mask.nii') } });
    workers[0].onerror({ message: 'Runtime unavailable' });
    await assert.rejects(running, /Runtime unavailable/);
    assert.equal(workers[0].terminated, true);
    const retry = runner.run({ spec, files: { cord: new File(['mask'], 'mask.nii') } });
    workers[1].onmessage({ data: { type: 'result', outputs: [] } });
    await retry;
});

test('SctAnalysis fails cleanly when morphometry CSV contains only error text and enforces slice range by perSlice mode', async () => {
    // Behavioral check through SctAnalysis.prototype.run: an error-only morphometry CSV must fail, not succeed.
    const failedCsv = [
        'Timestamp,SCT Version,Filename,Slice (I->S),VertLevel,DistancePMJ,MEAN(area),STD(area)',
        '2026-12-25,7.3,cord.nii.gz,400:500,None,None,index 400 is out of bounds for axis 0 with size 320,index 400 is out of bounds for axis 0 with size 320',
    ].join('\n');
    const progressCalls = [];
    const logs = [];
    const analysis = Object.create(SctAnalysis.prototype);
    analysis.connection = { client: null, info: null };
    analysis.execution = { value: 'browser' };
    analysis.revision = 1;
    analysis.job = null;
    analysis.canRun = () => true;
    analysis.invalidate = () => {};
    analysis.sync = () => {};
    analysis.refreshJobs = async () => {};
    analysis.log = (msg) => logs.push(msg);
    analysis.results = { render() {} };
    analysis.resultNote = { textContent: '' };
    analysis.resultSection = { open: false };
    analysis.renderTable = () => {};
    analysis.progress = {
        begin() {},
        setProgress() {},
        setCancellable() {},
        stopTimer() {},
        end(msg, opts) { progressCalls.push(['end', msg, opts]); },
        setError(msg) { progressCalls.push(['error', msg]); },
    };
    analysis.capture = () => ({
        spec: { tool: 'sct', command: 'process_segmentation', cord: 'cord', options: {} },
        files: { cord: new File([new Uint8Array([0])], 'cord.nii') },
    });
    analysis.createBrowserRunner = () => ({
        async run() {
            return [{ name: 'morphometry.csv', bytes: new TextEncoder().encode(failedCsv), contentType: 'text/csv' }];
        },
        cancel() {},
    });
    await analysis.run();
    const endCall = progressCalls.find(([kind]) => kind === 'end');
    assert.ok(endCall, 'run must end progress');
    assert.deepEqual(endCall[2], { success: false });
    assert.match(endCall[1], /index 400 is out of bounds for axis 0 with size 320/);

    // Sagittal-stored mask where SI is axis 1 (size 320), RL is axis 0 (size 64), AP is axis 2 (size 256).
    const header = {
        dims: [3, 64, 320, 256],
        affine: [
            [1, 0, 0, 0],
            [0, 0, 1, 0],
            [0, 1, 0, 0],
            [0, 0, 0, 1],
        ],
    };
    assert.doesNotThrow(() => sctAnalysis.validateSlicesForMask('0:319', header));
    assert.doesNotThrow(() => sctAnalysis.validateSlicesForMask('2:12,15', header));
    assert.throws(
        () => sctAnalysis.validateSlicesForMask('400:500', header),
        /outside the cord mask's superior-inferior range \(0–319; 320 slices\)/,
    );
    assert.throws(() => sctAnalysis.validateSlicesForMask('0:320', header), /0–319/);
    // With perSlice enabled, a partially overlapping range like 0:30 on a 24-slice mask is allowed,
    // while a completely non-overlapping range like 400:500 is still refused.
    const smallHeader = { dims: [3, 32, 32, 24], affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] };
    assert.throws(() => sctAnalysis.validateSlicesForMask('0:30', smallHeader, { perSlice: false }), /0–23/);
    assert.doesNotThrow(() => sctAnalysis.validateSlicesForMask('0:30', smallHeader, { perSlice: true }));
    assert.throws(() => sctAnalysis.validateSlicesForMask('400:500', smallHeader, { perSlice: true }), /0–23/);

    const okCsv = [
        'Timestamp,SCT Version,Filename,Slice (I->S),VertLevel,DistancePMJ,MEAN(area),STD(area)',
        '2026-12-25,7.3,cord.nii.gz,10:20,None,None,72.45,3.12',
    ].join('\n');
    assert.deepEqual(sctAnalysis.inspectMorphometryCsv(okCsv), { ok: true });
});
