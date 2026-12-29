import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

test('runSegmentation keeps finished scans, names the failing file, and continues with later scans', async () => {
  const dom = new JSDOM('<!doctype html><html><body><span id="statusText"></span></body></html>');
  Object.defineProperty(dom.window.document, 'readyState', { value: 'loading', configurable: true });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    // Minimal synthetic NIfTI-1 header + 8 voxels for cloneResultFile/findEditTarget.
    const makeNiftiBytes = (value) => {
      const bytes = new Uint8Array(352 + 8);
      const view = new DataView(bytes.buffer);
      view.setInt32(0, 348, true);
      view.setInt16(40, 3, true);
      view.setInt16(42, 2, true);
      view.setInt16(44, 2, true);
      view.setInt16(46, 2, true);
      view.setInt16(70, 2, true);
      view.setInt16(72, 8, true);
      view.setFloat32(108, 352, true);
      bytes.set([0x6e, 0x2b, 0x31, 0], 344);
      bytes.fill(value, 352);
      return bytes;
    };

    const { MuscleMapApp } = await import('../web/js/musclemap-app.js');
    const good1 = { file: new File([makeNiftiBytes(1)], 'good1.nii') };
    const bad4d = { file: new File([makeNiftiBytes(2)], 'mus_4D.nii.gz') };
    const good2 = { file: new File([makeNiftiBytes(3)], 'good2.nii') };

    const logs = [];
    const progressCalls = [];
    const shownIds = [];
    let refreshed = 0;
    let activeResult = null;
    let runIndex = 0;

    const app = Object.create(MuscleMapApp.prototype);
    app._workerBusy = false;
    app._exampleLoading = false;
    app._inferenceOpCounter = 0;
    app._activeInferenceOpId = null;
    app._suppressIntermediateResults = false;
    app._activeWorkerTask = null;
    app.segmentationResults = [];
    app.activeSegmentationId = null;
    app._lastDetectedLabelIndices = [];
    app.maskEditor = { cancel: async () => {} };
    app.muscleLegend = { hide() {} };
    app.metricsSummary = { hide() {} };
    app.progress = {
      begin: (msg) => progressCalls.push(['begin', msg]),
      end: (msg, opts) => progressCalls.push(['end', msg, opts]),
      stopTimer: () => {},
      setCancellable: () => {},
    };
    app.fileIOController = {
      getEntries: () => [good1, bad4d, good2],
      getSegmentEntries: () => [good1, bad4d, good2],
      getSegmentationEntries: () => [],
    };
    app.getSelectedModelConfig = () => ({
      name: 'musclemap-thigh-v0.0',
      labelSpaceId: 'thigh',
      numClasses: 8,
      labelSpace: {},
    });
    app.isViewerAvailable = () => false;
    app.disableAllResultTabs = () => {};
    app.syncPostprocessingControls = () => {};
    app.syncRunButtonState = () => {};
    app.getAvailableSegmentationSources = () => [];
    app.canCalculateMetrics = () => false;
    app.updateOutput = (msg) => logs.push(msg);
    app.refreshResultsPanel = () => { refreshed += 1; };
    app.showSegmentationSource = async (id) => { shownIds.push(id); };
    app.inferenceExecutor = {
      clearResults() { activeResult = null; },
      async run() {
        const idx = runIndex++;
        if (idx === 1) {
          app.onInferenceError('Unsupported NIfTI shape 172x288x52x2');
          throw new Error('Unsupported NIfTI shape 172x288x52x2');
        }
        activeResult = {
          file: new File([makeNiftiBytes(idx + 1)], 'segmentation.nii'),
          provenance: { labelSpaceId: 'thigh', encoding: 'uint8' },
        };
      },
      getResult(stage) {
        return stage === 'segmentation' ? activeResult : null;
      },
    };

    const produced = await app.runSegmentation();
    assert.equal(produced.length, 2, 'both valid scans must finish despite the middle scan failing');
    assert.deepEqual(
      app.segmentationResults.map((r) => r.file.name),
      ['good1_segmentation.nii', 'good2_segmentation.nii'],
    );
    assert.equal(refreshed, 1, 'results panel must refresh with completed segmentations');
    assert.equal(shownIds.length, 1);
    assert.ok(logs.some((line) => /Error segmenting mus_4D\.nii\.gz: Unsupported NIfTI shape/.test(line)));
    const endCall = progressCalls.find(([type]) => type === 'end');
    assert.ok(endCall, 'progress must finish with a partial-failure summary');
    assert.match(endCall[1], /Segmented 2 of 3 scans; failed: mus_4D\.nii\.gz/);
    assert.deepEqual(endCall[2], { success: false });

    // Automation mode (throwOnError: true) still keeps the completed results AND throws naming the failed scan.
    runIndex = 0;
    await assert.rejects(
      () => app.runSegmentation({ throwOnError: true }),
      /Segmented 2 of 3 scans; failed: mus_4D\.nii\.gz/,
    );
    assert.deepEqual(
      app.segmentationResults.map((r) => r.file.name),
      ['good1_segmentation.nii', 'good2_segmentation.nii'],
    );

    // One valid scan, one failing scan, and one skipped unreadable file: both summaries appear with success: false.
    const unreadable = { file: new File([new Uint8Array([1, 2, 3])], 'truncated.nii.gz') };
    app._invalidInputFiles = new Set([unreadable.file]);
    app.fileIOController = {
      getEntries: () => [good1, bad4d, unreadable],
      getSegmentEntries: () => [good1, bad4d, unreadable],
      getSegmentationEntries: () => [],
    };
    progressCalls.length = 0;
    runIndex = 0;
    const mixed = await app.runSegmentation();
    assert.equal(mixed.length, 1);
    const mixedEnd = progressCalls.find(([type]) => type === 'end');
    assert.ok(mixedEnd);
    assert.match(mixedEnd[1], /Segmented 1 of 2 scans; failed: mus_4D\.nii\.gz/);
    assert.match(mixedEnd[1], /skipped 1 unreadable file/);
    assert.deepEqual(mixedEnd[2], { success: false });

    // Only valid scan(s) plus one skipped unreadable file: keeps the skipped-unreadable Complete message.
    app.fileIOController = {
      getEntries: () => [good1, unreadable],
      getSegmentEntries: () => [good1, unreadable],
      getSegmentationEntries: () => [],
    };
    progressCalls.length = 0;
    runIndex = 0;
    const okWithSkip = await app.runSegmentation();
    assert.equal(okWithSkip.length, 1);
    const okSkipEnd = progressCalls.find(([type]) => type === 'end');
    assert.ok(okSkipEnd);
    assert.equal(okSkipEnd[1], 'Complete (skipped 1 unreadable file)');
    assert.equal(okSkipEnd[2], undefined);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    dom.window.close();
  }
});
