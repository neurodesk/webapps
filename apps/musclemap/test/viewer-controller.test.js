import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

import { writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import { MuscleMapViewer } from '../web/js/controllers/MuscleMapViewer.js';
import { FallbackNiftiPreview } from '../web/js/modules/fallback-nifti-preview.js';

function makeValidNiftiFile(name = 'valid.nii') {
  const affine = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const bytes = writeNiftiVolume({ data: new Float32Array(8).fill(42), dims: [2, 2, 2], affine });
  return new File([bytes], name);
}

function section(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing source section ${start}`);
  return source.slice(first, last);
}

test('maps class-index segmentation values to the same 8-bit colormap entries', () => {
  const segmentation = {
    id: 'segmentation',
    img: new Uint8Array([0, 100])
  };
  const nv = {
    volumes: [{}, segmentation],
    setColormap() {}
  };
  const viewer = new MuscleMapViewer({ nv });

  viewer.configureSegmentationVolume(1, 'musclemap');

  assert.equal(segmentation.cal_min, 0);
  assert.equal(segmentation.cal_max, 255);
  const lutIndex = Math.round(
    255 * (100 - segmentation.cal_min) / (segmentation.cal_max - segmentation.cal_min)
  );
  assert.equal(lutIndex, 100);
  assert.equal(segmentation.colormap, 'musclemap');
  assert.equal(segmentation.interpolation, false);
});

test('loadBaseVolume distinguishes unreadable files from viewer/WebGL failures when loadVolumes throws', async () => {
  const logs = [];
  const nv = {
    volumes: [],
    async loadVolumes() {
      throw new Error('WebGL context lost');
    }
  };
  const viewer = new MuscleMapViewer({ nv, updateOutput: (msg) => logs.push(msg) });

  // A truncated/invalid NIfTI fails the 8-bit preview parse too, marking a file error.
  const badFile = new File([new Uint8Array(64)], 'legs_trunc.nii');
  assert.equal(await viewer.loadBaseVolume(badFile), false);
  assert.ok(viewer.lastLoadError instanceof Error);
  assert.equal(viewer.lastLoadErrorKind, 'file');
  assert.ok(logs.some((line) => line.includes('Error loading legs_trunc.nii')));

  // A valid NIfTI parses cleanly into the 8-bit preview, so a loadVolumes failure is a viewer error.
  const goodFile = makeValidNiftiFile('legs_valid.nii');
  assert.equal(await viewer.loadBaseVolume(goodFile), false);
  assert.ok(viewer.lastLoadError instanceof Error);
  assert.equal(viewer.lastLoadErrorKind, 'viewer');
});

test('onFileLoaded uses 2D fallback on WebGL failure, keeps Run disabled during check, and runSegmentation skips invalid files', async () => {
  const source = await readFile(new URL('../web/js/musclemap-app.js', import.meta.url), 'utf8');
  const runBtn = { disabled: false };
  const elements = new Map([['runSegmentation', runBtn]]);
  const context = vm.createContext({
    document: { getElementById: (id) => elements.get(id) ?? null },
    Config: { INFERENCE_DEFAULTS: { overlap: 0.5, chunkSize: 'auto', sourceChunkSize: 'full' } },
    parseFloat,
    parseInt,
    getLabelsForLabelSpace: () => [],
    getLabelsForModel: () => [],
    generateNiivueColormap: () => ({}),
    findEditTarget: async () => null,
  });
  const snippet = [
    section(source, '  async onFileLoaded(file)', '\n  onFilesChanged()'),
    section(source, '  syncRunButtonState()', '\n  setWorkerButtonsBusy('),
    section(source, '  async runSegmentation(', '\n  syncImfControls()'),
  ].join('\n');
  const Harness = vm.runInContext(`class Harness { ${snippet} }; Harness`, context);

  const validFile = makeValidNiftiFile('valid.nii');
  const badFile = new File([new Uint8Array(64)], 'bad.nii');

  // 1) WebGL failure on a valid NIfTI falls back to 2D preview and keeps Run enabled (and disabled while checking).
  let resolveViewer;
  const fallbackCalls = [];
  const errors = [];
  const entries = [{ file: validFile, role: 'anatomical', segment: true }];
  const app = new Harness();
  Object.assign(app, {
    maskEditor: { cancel: async () => {} },
    isViewerAvailable: () => true,
    isActionLocked: () => false,
    viewerController: {
      lastLoadError: new Error('WebGL context lost'),
      lastLoadErrorKind: 'viewer',
      loadBaseVolume: () => new Promise((resolve) => { resolveViewer = resolve; }),
    },
    fallbackPreview: { isSupported: () => true, lastError: null, clear() {} },
    renderFallbackPreview: async (file) => { fallbackCalls.push(file); return true; },
    fileIOController: {
      getEntries: () => entries,
      getSegmentEntries: () => entries,
      getSegmentationEntries: () => [],
    },
    progress: {
      reset() {},
      setError(msg) { errors.push(msg); },
      end() {},
    },
    setStatusError() {},
    syncWindowControls() {},
    syncImfControls() {},
    syncPostprocessingControls() {},
    muscleLegend: { hide() {} },
    metricsSummary: { hide() {} },
  });

  const pendingLoad = app.onFileLoaded(validFile);
  // Synchronous onFilesChanged/syncRunButtonState during async check must keep Run disabled.
  app.syncRunButtonState();
  assert.equal(runBtn.disabled, true);
  await new Promise((resolve) => setImmediate(resolve));
  app.syncRunButtonState();
  assert.equal(runBtn.disabled, true);
  resolveViewer(false);
  await pendingLoad;
  assert.deepEqual(fallbackCalls, [validFile]);
  assert.equal(errors.length, 0);
  assert.equal(runBtn.disabled, false);

  // 2) Mixed valid + unreadable inputs: runSegmentation skips the unreadable file with a visible message.
  app._invalidInputFiles.add(badFile);
  entries.push({ file: badFile, role: 'anatomical', segment: true });
  const logs = [];
  const segmentedBytes = [];
  const endMessages = [];
  Object.assign(app, {
    getSelectedModelConfig: () => ({ name: 'm', labelSpaceId: 'ls', numClasses: 2, labelSpace: {} }),
    beginInferenceOperation: () => 1,
    isCurrentInferenceOp: () => true,
    finishInferenceOperation() {},
    setWorkerButtonsBusy() {},
    disableAllResultTabs() {},
    refreshResultsPanel() {},
    showSegmentationSource: async () => {},
    updateOutput: (msg) => logs.push(msg),
    onInferenceError: (msg) => errors.push(msg),
    cloneResultFile: async (f) => f,
    inferenceExecutor: {
      clearResults() {},
      async run({ inputData }) { segmentedBytes.push(inputData.byteLength); },
      getResult: (key) => (key === 'segmentation' ? { file: new File([new Uint8Array(8)], 'seg.nii'), provenance: {} } : null),
    },
    viewerController: { registerMuscleColormap() {} },
    progress: { end: (msg) => endMessages.push(msg), setError: (msg) => errors.push(msg) },
  });
  await app.runSegmentation();
  assert.equal(segmentedBytes.length, 1);
  assert.equal(segmentedBytes[0], validFile.size);
  assert.ok(logs.some((msg) => /skipped unreadable input file: bad\.nii/i.test(msg)));
  assert.ok(endMessages.some((msg) => /skipped 1 unreadable file/i.test(msg)));
});

test('FallbackNiftiPreview rejects truncated NIfTI voxel data', async () => {
  const preview = new FallbackNiftiPreview();
  const buf = new ArrayBuffer(352 + 32); // header expects 4*4*4*2 = 128 bytes
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, 4, true);
  view.setInt16(44, 4, true);
  view.setInt16(46, 4, true);
  view.setInt16(70, 4, true);
  view.setInt16(72, 16, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
  await assert.rejects(
    () => preview.decodeNiftiForFallback(new File([buf], 'trunc.nii')),
    /truncated/i
  );
});
