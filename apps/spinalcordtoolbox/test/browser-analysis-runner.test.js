import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserAnalysisRunner } from '../web/js/app/browser-analysis.js';
import { inspectMorphometryCsv, validateSlicesForMask } from '../web/js/controllers/SctAnalysis.js';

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

test('validateSlicesForMask rejects out-of-range slices using the superior-inferior axis and accepts valid ranges', () => {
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
    assert.doesNotThrow(() => validateSlicesForMask('0:319', header));
    assert.doesNotThrow(() => validateSlicesForMask('2:12,15', header));
    assert.throws(
        () => validateSlicesForMask('400:500', header),
        /outside the cord mask's superior-inferior range \(0–319; 320 slices\)/,
    );
    assert.throws(
        () => validateSlicesForMask('0:320', header),
        /0–319/,
    );
});

test('inspectMorphometryCsv rejects CSVs whose metric cells are all error strings and accepts numeric metrics', () => {
    const failedCsv = [
        'Timestamp,SCT Version,Filename,Slice (I->S),VertLevel,DistancePMJ,MEAN(area),STD(area)',
        '2026-12-25,7.3,cord.nii.gz,400:500,None,None,index 400 is out of bounds for axis 0 with size 320,index 400 is out of bounds for axis 0 with size 320',
    ].join('\n');
    const bad = inspectMorphometryCsv(failedCsv);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /index 400 is out of bounds for axis 0 with size 320/);

    const okCsv = [
        'Timestamp,SCT Version,Filename,Slice (I->S),VertLevel,DistancePMJ,MEAN(area),STD(area)',
        '2026-12-25,7.3,cord.nii.gz,10:20,None,None,72.45,3.12',
    ].join('\n');
    assert.deepEqual(inspectMorphometryCsv(okCsv), { ok: true });
});
