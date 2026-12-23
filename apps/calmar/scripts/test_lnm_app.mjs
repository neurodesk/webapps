#!/usr/bin/env node --no-warnings
// Executed checks for LesionNetworkMappingApp behaviour that the larger
// stubbed suite (scripts/test_lnm_app_behavior.mjs) does not reach: stage
// dispatch, the CSV export, "Start over", perf formatting and the pipeline
// log. The app runs against a jsdom copy of the real web/index.html, so
// every DOM id it reads or writes is the page's own.
//
// This file used to regex the app source for method names and call
// expressions. Importing the module already proves the import surface
// resolves; everything else is asserted by running it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8'), { url: 'http://localhost:8080/' });
for (const name of ['window', 'document', 'HTMLElement', 'customElements', 'Event', 'Node', 'MutationObserver']) {
  globalThis[name] = dom.window[name];
}
const { document } = dom.window;
globalThis.niivue = {
  SHOW_RENDER: { NEVER: 0, AUTO: 2 },
  Niivue: class {}
};
globalThis.Worker = class {
  postMessage() {}
  terminate() {}
};

const { LesionNetworkMappingApp } = await import(pathToFileURL(path.join(ROOT, 'web/js/lnm-app.js')).href);
const { MaskDrawingController } = await import(pathToFileURL(path.join(ROOT, 'web/js/controllers/MaskDrawingController.js')).href);
const { ATLAS_OPTIONS, getAtlasOptionById } = await import(pathToFileURL(path.join(ROOT, 'web/js/app/atlas-options.js')).href);

function makeApp() {
  const app = new LesionNetworkMappingApp();
  app.messages = [];
  app.updateOutput = message => app.messages.push(message);
  return app;
}

// Replace methods with recorders that resolve immediately.
function record(app, methods) {
  const calls = [];
  for (const method of methods) {
    assert.equal(typeof app[method], 'function', `app.${method} exists`);
    app[method] = async (...args) => {
      calls.push(args.length ? [method, ...args] : [method]);
    };
  }
  return calls;
}

const STAGE_METHODS = [
  'runBrainExtraction', 'prealignToMni160', 'runLesionSegmentation', 'startLesionMaskReview',
  'runRegistration', 'applyRegistrationToLesion', 'runAtlasOverlap', 'runFcNetworkMap', 'runKbReport'
];

// ---- _runStage: each pipeline module runs the right stage ----
{
  const app = makeApp();
  const calls = record(app, STAGE_METHODS);
  const run = async stage => {
    calls.length = 0;
    const result = await app._runStage(stage);
    return { result, calls: [...calls] };
  };

  const extraction = await run({ module: 'brain-extraction' });
  assert.equal(extraction.calls[0][0], 'runBrainExtraction');
  assert.equal(typeof extraction.calls[0][1], 'function');
  const alignment = await run({ module: 'prealign' });
  assert.equal(alignment.calls[0][0], 'prealignToMni160');
  assert.equal(alignment.calls[0][1].skipIfAligned, true);
  assert.equal(typeof alignment.calls[0][1].assertCurrent, 'function');

  // Auto segmentation always hands over to mask review and pauses there.
  const segmentation = await run({ module: 'inference-pipeline' });
  assert.equal(segmentation.calls[0][0], 'runLesionSegmentation');
  assert.equal(typeof segmentation.calls[0][1], 'function', 'segmentation shares the review handoff owner');
  assert.deepEqual(segmentation.calls.slice(1), [['startLesionMaskReview', { seedFile: null }]]);
  assert.deepEqual(segmentation.result, { pausedForMaskReview: true });

  // Registration is followed by the warp + atlas-grid bridge.
  assert.deepEqual((await run({ module: 'registration' })).calls, [['runRegistration'], ['applyRegistrationToLesion']]);
  assert.deepEqual((await run({ module: 'parcel-overlap' })).calls, [['runAtlasOverlap']]);
  assert.deepEqual((await run({ module: 'fc-weighted-sum' })).calls, [['runFcNetworkMap']]);
  assert.deepEqual((await run({ module: 'kb-report' })).calls, [['runKbReport']]);

  // Threshold stage: pipeline defaults are written into the controls, then
  // the threshold is applied from those controls.
  let thresholdApplied = 0;
  app.applyNetworkThreshold = () => {
    thresholdApplied++;
  };
  await app._runStage({ module: 'threshold', defaults: { value: 2.5, symmetric: false, minClusterVoxels: 12 } });
  assert.equal(thresholdApplied, 1);
  assert.equal(document.getElementById('networkThresholdValue').value, '2.5');
  assert.equal(document.getElementById('networkThresholdSymmetric').checked, false);
  assert.equal(document.getElementById('networkThresholdMinCluster').value, '12');
  assert.equal(document.getElementById('networkThresholdValueLabel').textContent, '2.5%');

  // Work that already exists is not redone.
  app.brainmaskFile = { name: 'mask.nii' };
  assert.deepEqual((await run({ module: 'brain-extraction' })).calls, [], 'an existing brain mask is reused');
  app.lesionMaskFile = { name: 'lesion.nii' };
  app.lesionMaskConfirmed = true;
  const confirmed = await run({ module: 'inference-pipeline' });
  assert.deepEqual(confirmed.calls, [], 'a confirmed lesion mask is not re-segmented');
  assert.equal(confirmed.result, undefined, 'and the pipeline does not pause again');
  app.lesionMaskConfirmed = false;
  app.autoLesionSeedFile = { name: 'seed.nii' };
  const seeded = await run({ module: 'inference-pipeline' });
  assert.deepEqual(seeded.calls, [['startLesionMaskReview', { seedFile: app.autoLesionSeedFile }]], 'an existing seed goes straight to review');
  assert.deepEqual(seeded.result, { pausedForMaskReview: true });

  await assert.rejects(app._runStage({ module: 'nope' }), /unknown module 'nope'/);
  await assert.rejects(app._runStage({}), /stage must declare a module/);
}

// ---- runFullPipeline: stages run in order, are timed, and stop at review ----
{
  const app = makeApp();
  const calls = record(app, STAGE_METHODS);
  app.structuralFile = { name: 'T1.nii' };
  app.selectedPipeline = {
    id: 'test-chain',
    stages: [
      { id: 'brain', module: 'brain-extraction' },
      { id: 'prealign', module: 'prealign' },
      { id: 'lesion', module: 'inference-pipeline' },
      { id: 'register', module: 'registration' }
    ]
  };
  await app.runFullPipeline();
  assert.deepEqual(
    calls.map(([method]) => method),
    ['runBrainExtraction', 'prealignToMni160', 'runLesionSegmentation', 'startLesionMaskReview'],
    'nothing after the lesion seed runs before the mask is confirmed'
  );
  // Completed stages are timed; the paused stage is not.
  const perfLines = app.messages.filter(message => message.startsWith('[perf] '));
  assert.equal(perfLines.length, 2, 'one timing line per completed stage');
  assert.match(perfLines[0], /^\[perf\] brain \(brain-extraction\): \d+ ms$/);
  assert.match(perfLines[1], /^\[perf\] prealign \(prealign\): \d+ ms$/);
  assert.deepEqual(app._perfStats.map(entry => entry.id), ['brain', 'prealign']);
  assert.equal(app.messages.at(-1), 'Pipeline paused for manual lesion-mask review.');
  assert.equal(app._pendingMaskResume.nextStageIndex, 3, 'confirming the mask resumes at registration');
  assert.equal(document.getElementById('statusText').textContent, 'Review and confirm the lesion mask');
}

// ---- Results view: the report takes the viewer's place once there is a result ----
{
  const app = makeApp();
  const calls = record(app, STAGE_METHODS);
  const viewTypes = [];
  app.viewerController = {
    setViewType: view => viewTypes.push(view),
    clearVolumes() {},
    removeVolumeForStage() {}
  };
  const tab = document.querySelector('.view-tab[data-view="results"]');
  const report = document.getElementById('resultsReport');
  const resultsSection = document.getElementById('resultsSection');
  const activeTabs = () => Array.from(document.querySelectorAll('.view-tab.active')).map(element => element.dataset.view);

  assert.equal(tab.disabled, true, 'Results is disabled before there is a result');
  app.setViewerView('results');
  assert.equal(report.hidden, true, 'Results cannot open without a result');
  assert.deepEqual(activeTabs(), ['multiplanar']);

  app.lesionFile = { name: 'lesion-atlas-grid.nii' };
  app._lesionFileMatchesAtlasGrid = async () => true;
  app.runAtlasOverlap = async () => {
    calls.push(['runAtlasOverlap']);
    app.overlapResult = { summary: { networks: [] } };
  };
  app.selectedPipeline = {
    id: 'manual',
    stages: [{ id: 'overlap', module: 'parcel-overlap' }, { id: 'fc', module: 'fc-weighted-sum' }, { id: 'kb', module: 'kb-report', required: false }]
  };
  const kbSection = document.getElementById('kbLocationResults');
  app.runKbReport = async () => {
    calls.push(['runKbReport']);
    kbSection.classList.remove('hidden');
    document.getElementById('kbLocationBody').textContent = 'evidence';
    app.kbReport = { result: {} };
  };
  resultsSection.classList.add('collapsed');
  await app.runFullPipeline();
  assert.deepEqual(calls.map(([method]) => method), ['runAtlasOverlap', 'runFcNetworkMap', 'runKbReport'],
    'the knowledge-base report is the last stage');
  assert.equal(kbSection.classList.contains('hidden'), false, 'its section is shown in the report');
  assert.equal(tab.disabled, false, 'a finished analysis enables Results');
  assert.equal(report.hidden, false, 'a finished analysis opens the report');
  assert.deepEqual(activeTabs(), ['results']);
  assert.equal(resultsSection.classList.contains('collapsed'), false, 'and the sidebar Results section');
  assert.deepEqual(viewTypes, [], 'showing the report leaves the image layout alone');

  app.applyNetworkThreshold();
  assert.deepEqual(activeTabs(), ['results'], 're-thresholding keeps the current view');

  app.setViewerView('axial');
  assert.equal(report.hidden, true, 'an image layout hides the report');
  assert.deepEqual(activeTabs(), ['axial']);
  assert.deepEqual(viewTypes, ['axial']);
  app.setViewerView('results');
  assert.equal(report.hidden, false);

  app.nativeStructuralFile = { name: 'T1.nii' };
  app.ensureNativeStructuralInfo = async () => {};
  app.loadViewerBaseVolume = async () => {};
  app.applyMaskDrawingVisibility = () => {};
  app.refreshViewerLayerControls = () => {};
  app.maskDrawingController = { startBlank() {}, ensureDrawing() {}, setTool() {} };
  await LesionNetworkMappingApp.prototype.startLesionMaskReview.call(app, { blank: true });
  assert.equal(report.hidden, true, 'mask review shows the image, not the report');
  assert.equal(tab.disabled, true, 'Results is unavailable while the mask is under review');
  assert.deepEqual(activeTabs(), ['multiplanar']);
  app.setViewerView('results');
  assert.equal(report.hidden, true, 'and cannot be opened during review');

  app.maskReviewActive = false;
  app.showResultsView();
  assert.equal(report.hidden, false, 'a resumed analysis returns to the report');
  app.clearResults({ full: false });
  assert.equal(tab.disabled, true, 'Start over disables Results again');
  assert.equal(report.hidden, true, 'and hides the report');
  assert.deepEqual(activeTabs(), ['multiplanar']);
  assert.equal(kbSection.classList.contains('hidden'), true, 'and clears the knowledge-base sections');
  assert.equal(document.getElementById('kbLocationBody').textContent, '');
  assert.equal(app.kbReport, null);
}

// ---- Knowledge-base report stage: skipped without an MNI-space lesion ----
{
  const app = makeApp();
  const messages = [];
  app.updateOutput = (message, options = {}) => messages.push([message, options.level || 'info']);
  app.mniLesionFile = null;
  app.lesionFile = null;
  await LesionNetworkMappingApp.prototype.runKbReport.call(app);
  assert.deepEqual(messages, [['Knowledge-base report skipped: no MNI-space lesion mask is available yet.', 'warning']]);
  assert.equal(app.kbReport, null);
  // A manifest without the kbReport block skips too, after loading the manifest.
  app.lesionFile = { name: 'lesion-atlas-grid.nii' };
  app.ensureManifest = async () => ({ atlasAssets: [], annotationAssets: [] });
  messages.length = 0;
  await LesionNetworkMappingApp.prototype.runKbReport.call(app);
  assert.deepEqual(messages, [['Knowledge-base report skipped: the manifest declares no kbReport block.', 'warning']]);
  // A results generation bump while loading discards the report.
  app.ensureManifest = async () => { app._resultsGeneration += 1; return { kbReport: { annotationAssetId: 'aphasia-kb' } }; };
  messages.length = 0;
  const result = await LesionNetworkMappingApp.prototype.runKbReport.call(app);
  assert.deepEqual(result, { stopPipeline: true });
  assert.match(messages[0][0], /Knowledge-base report discarded/);
}

// ---- A new input drops the previous patient's results ----
for (const [input, load] of [
  ['structural T1', app => app.setStructural({ name: 'case-b-T1.nii' })],
  ['lesion mask', app => app.setLesion({ name: 'case-b-lesion.nii' })],
  ['atlas choice', app => app.handleAtlasSelectionChange('yeo7')]
]) {
  const app = makeApp();
  app.viewerController = { setViewType() {}, removeVolumeForStage() {}, loadOverlay: async () => {} };
  app.loadViewerBaseVolume = async () => {};
  app.refreshViewerLayerControls = () => {};
  app.refreshMaskDrawingControls = () => {};
  app.assertViewerOverlaySpace = () => {};
  app.tagFileSpace = () => {};
  app._autoPromotePipeline = () => {};
  const tab = document.querySelector('.view-tab[data-view="results"]');
  const report = document.getElementById('resultsReport');
  const tbody = document.querySelector('#networkOverlapTable tbody');
  const csv = document.getElementById('downloadOverlapCsv');
  const mapDownloads = ['downloadNetworkMapButton', 'downloadThresholdedNetworkMapButton'].map(id => document.getElementById(id));
  const thresholdSummary = document.getElementById('networkThresholdSummary');
  app.selectedAtlasOptionId = 'schaefer400';
  app.overlapResult = { summary: { networks: [{ network: 'Visual' }] } };
  app.networkMapData = new Float32Array(8);
  app.thresholdedMaskFile = { name: 'case-a-threshold.nii' };
  tbody.innerHTML = '<tr><td>case A</td></tr>';
  csv.disabled = false;
  for (const button of mapDownloads) button.disabled = false;
  thresholdSummary.textContent = 'case A: 54,380 voxels survive top 5%';
  app.showResultsView();
  assert.equal(report.hidden, false);

  await load(app);
  assert.equal(app.overlapResult, null, `loading a new ${input} drops the previous overlap`);
  assert.equal(app.networkMapData, null, `loading a new ${input} drops the previous network map`);
  assert.equal(app.thresholdedMaskFile, null, `loading a new ${input} drops the previous threshold mask`);
  assert.equal(tbody.children.length, 0, `loading a new ${input} empties the overlap table`);
  assert.equal(csv.disabled, true, `loading a new ${input} disables the previous CSV download`);
  assert.deepEqual(mapDownloads.map(button => button.disabled), [true, true],
    `loading a new ${input} disables the previous network-map downloads`);
  assert.doesNotMatch(thresholdSummary.textContent, /case A/, `loading a new ${input} resets the threshold summary`);
  assert.equal(tab.disabled, true, `loading a new ${input} disables Results`);
  assert.equal(report.hidden, true, `loading a new ${input} hides the previous report`);
}

// ---- A new T1 drops the previous case's intermediates, so a second run cannot reuse them ----
{
  const app = makeApp();
  app.viewerController = { setViewType() {}, removeVolumeForStage() {} };
  app.loadViewerBaseVolume = async () => {};
  app.refreshViewerLayerControls = () => {};
  app.refreshMaskDrawingControls = () => {};
  app.brainmaskFile = { name: 'case-a-brainmask.nii' };
  app.nativeBrainmaskFile = { name: 'case-a-native-brainmask.nii' };
  app.mniLesionFile = { name: 'case-a-lesion-mni.nii' };
  app.lesionFile = { name: 'lnm-lesion-schaefer400.nii' };
  const maskDownloads = ['downloadBrainMaskButton', 'downloadLesionMaskButton'].map(id => document.getElementById(id));
  for (const button of maskDownloads) button.disabled = false;
  await app.setStructural({ name: 'case-b-T1.nii' });
  assert.deepEqual(maskDownloads.map(button => button.disabled), [true, true],
    'a new T1 disables the downloads of the masks it dropped');
  assert.equal(app.brainmaskFile, null, 'a new T1 drops the previous brain mask, so brain extraction runs again');
  assert.equal(app.nativeBrainmaskFile, null);
  assert.equal(app.mniLesionFile, null);
  assert.equal(app.lesionFile, null, 'a new T1 drops the lesion warped from the previous T1');
  await app.runAtlasOverlap();
  assert.equal(app.overlapResult, null, 'overlap cannot be recomputed from the previous case');
  assert.equal(app.messages.at(-1), 'Drop a lesion mask before computing overlap.');

}

// ---- A lesion the user loaded on the atlas grid survives its overlap and a later T1 ----
{
  const app = makeApp();
  app.viewerController = { setViewType() {}, removeVolumeForStage() {} };
  app.loadViewerBaseVolume = async () => {};
  app.refreshViewerLayerControls = () => {};
  app.refreshMaskDrawingControls = () => {};
  app._autoPromotePipeline = () => {};
  const atlasLesion = { name: 'atlas-grid-lesion.nii' };
  await app.setLesion(atlasLesion);
  app.tagFileSpace(atlasLesion, { space: 'atlas:yeo7-mni2mm', role: 'lesion', sourceStage: 'atlas-overlap' });
  await app.setStructural({ name: 'case-c-T1.nii' });
  assert.equal(app.lesionFile, atlasLesion, 'a lesion the user loaded on the atlas grid stays after overlap retags it');
}

// ---- duration formatting (hand-worked) ----
{
  const app = makeApp();
  assert.equal(app._formatMs(0), '0 ms');
  assert.equal(app._formatMs(999.4), '999 ms');
  assert.equal(app._formatMs(1000), '1.00 s');
  assert.equal(app._formatMs(12345), '12.35 s');
  assert.equal(app._formatMs(59999), '60.00 s');
  assert.equal(app._formatMs(60000), '1.00 min');
  assert.equal(app._formatMs(150000), '2.50 min');
  assert.ok(app._now() > 0);
}

// ---- exportCsv: a real .csv download of the displayed overlap ----
{
  const app = makeApp();
  const downloads = [];
  const blobs = new Map();
  globalThis.URL.createObjectURL = blob => {
    const url = `blob:test-${blobs.size}`;
    blobs.set(url, blob);
    return url;
  };
  const revoked = [];
  globalThis.URL.revokeObjectURL = url => revoked.push(url);
  dom.window.HTMLAnchorElement.prototype.click = function click() {
    downloads.push({ href: this.href, download: this.download, attached: document.body.contains(this) });
  };

  app.exportCsv();
  assert.deepEqual(downloads, [], 'nothing to export before an overlap exists');

  document.getElementById('networkThresholdMinCluster').value = '10';
  app.overlapResult = {
    summary: {
      totalLesionVoxels: 100,
      networks: [
        { network: 'Visual', voxelsInLesion: 60, fractionOfLesion: 0.6, parcels: [1] },
        { network: 'Default', voxelsInLesion: 35, fractionOfLesion: 0.35, parcels: [7] },
        { network: 'Limbic', voxelsInLesion: 5, fractionOfLesion: 0.05, parcels: [5] }
      ]
    },
    networkSizes: { Visual: 1200, Default: 700, Limbic: 500 }
  };
  app.exportCsv();
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].download, 'lnm-overlap.csv');
  assert.equal(downloads[0].attached, true, 'the link is in the document when clicked');
  assert.equal(document.querySelector('a[download]'), null, 'and removed afterwards');
  assert.deepEqual(revoked, [downloads[0].href]);
  const blob = blobs.get(downloads[0].href);
  assert.equal(blob.type, 'text/csv;charset=utf-8');
  // Fractions of network: 60 / 1200 = 0.05 and 35 / 700 = 0.05. Limbic has
  // 5 voxels, below the 10-voxel minimum set above, so it is not exported.
  assert.equal(
    await blob.text(),
    'network,voxelsInLesion,fractionOfLesion,voxelsInNetwork,fractionOfNetwork,parcels\n' +
    'Visual,60,0.6000,1200,0.0500,1\n' +
    'Default,35,0.3500,700,0.0500,7\n'
  );
  document.getElementById('networkThresholdMinCluster').value = '30';
}

// ---- Start over: results are dropped, the structural image is kept ----
{
  const app = makeApp();
  app.nv.opts = {};
  app.nv.drawBitmap = new Uint8Array([1, 0, 0, 1]);
  app.maskDrawingController = new MaskDrawingController({ nv: app.nv });
  app.maskDrawingController.manualUndoSnapshots = [new Uint8Array([1, 0, 0, 1])];
  const viewer = [];
  app.viewerController = {
    clearVolumes: () => viewer.push('clearVolumes'),
    removeVolumeForStage: stage => viewer.push(`remove ${stage}`),
    getVolumeIndexForStage: () => null
  };
  app.loadViewerBaseVolume = async file => {
    viewer.push(`base ${file.name}`);
  };
  let executorCleared = 0;
  app.executor.clearResults = () => {
    executorCleared++;
  };

  const structural = { name: 'T1.nii' };
  app.structuralFile = structural;
  app.overlapResult = { summary: {} };
  app.networkMapData = new Float32Array(8);
  app.lesionMaskFile = { name: 'lesion.nii' };
  app.lesionMaskConfirmed = true;
  app.hasRegistrationDisplacement = true;
  const results = document.getElementById('resultsSection');
  results.classList.remove('collapsed');
  const outputIds = [
    'downloadOverlapCsv', 'downloadBrainMaskButton', 'downloadLesionMaskButton', 'downloadNetworkMapButton',
    'downloadThresholdedNetworkMapButton', 'downloadEditedLesionMaskButton', 'checkAtlasAlignmentButton',
    'showSubjectAtlasButton', 'downloadSubjectAtlasButton'
  ];
  for (const id of outputIds) document.getElementById(id).disabled = false;
  document.querySelector('#networkOverlapTable tbody').innerHTML = '<tr><td>Visual</td><td>60</td><td>60%</td></tr>';
  app.showAtlasCoverageNote(4, 10);
  assert.match(
    document.getElementById('outsideAtlasWarning').textContent,
    /^6 of 10 lesion voxels are assigned to .+ labels; 4 are unlabeled by this atlas\.$/,
    'the coverage note is about atlas labels, not a brain mask'
  );
  assert.equal(document.getElementById('outsideAtlasWarning').classList.contains('hidden'), false);

  app.clearResults({ full: false });
  assert.equal(app.nv.drawBitmap, null, 'clearing results erases the previous subject drawing');
  assert.deepEqual(app.maskDrawingController.manualUndoSnapshots, [], 'old drawing Undo cannot restore a cleared subject');
  assert.equal(app.structuralFile, structural, 'the structural image survives');
  assert.deepEqual(
    [app.overlapResult, app.networkMapData, app.lesionMaskFile, app.lesionMaskConfirmed, app.hasRegistrationDisplacement],
    [null, null, null, false, false]
  );
  for (const id of outputIds) {
    assert.equal(document.getElementById(id).disabled, true, `${id} is disabled again`);
  }
  assert.ok(results.classList.contains('collapsed'), 'the results section collapses');
  assert.equal(document.querySelector('#networkOverlapTable tbody').children.length, 0, 'the overlap table is emptied');
  assert.ok(document.getElementById('outsideAtlasWarning').classList.contains('hidden'));
  assert.equal(document.getElementById('networkThresholdSummary').textContent, 'Run analysis first to enable thresholding.');
  assert.equal(executorCleared, 1, 'worker results are dropped too');
  assert.deepEqual(viewer, ['remove threshold-preview', 'clearVolumes', 'base T1.nii'],
    'the viewer is emptied at once and goes back to the structural image');
  assert.equal(app.messages.at(-1), 'Results cleared (structural retained).');

  viewer.length = 0;
  app.clearResults({ full: true });
  assert.equal(app.structuralFile, null, 'a full reset also drops the input');
  assert.deepEqual(viewer, ['remove threshold-preview', 'clearVolumes']);
  assert.equal(app.messages.at(-1), 'All state cleared.');
}

// ---- atlas registry: both atlases are selectable, Schaefer first ----
{
  assert.deepEqual(ATLAS_OPTIONS.map(option => [option.id, option.displayName]), [
    ['schaefer400', 'Schaefer 400 parcels'],
    ['harvardoxford', 'Harvard–Oxford cortical + subcortical (25% maximum probability, 2 mm)'],
    ['arterial', 'Arterial territories (Liu et al., 2023; 1 mm)'],
    ['yeo7', 'Yeo 7 networks']
  ]);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/models/manifest.json'), 'utf8'));
  const assetIds = new Set(
    Object.values(manifest)
      .filter(Array.isArray)
      .flat()
      .map(asset => asset?.id)
  );
  for (const option of ATLAS_OPTIONS) {
    assert.equal(getAtlasOptionById(option.id), option);
    for (const key of ['overlapAtlasAssetId', 'connectomeAssetId', 'functionProfileAssetId']) {
      if (key !== 'overlapAtlasAssetId' && !option[key]) continue;
      assert.ok(assetIds.has(option[key]), `${option.id}.${key} (${option[key]}) is a manifest asset`);
    }
  }
  assert.equal(getAtlasOptionById('yeo7').functionProfileAssetId, 'yeo7-neurosynth-v7-function-profiles');
  assert.equal(getAtlasOptionById('schaefer400').functionProfileAssetId, 'schaefer400-neurosynth-v7-function-profiles');
}

// ---- Run buttons disable while a pipeline runs and re-enable on settle/cancel ----
{
  const app = makeApp();
  const prepBtn = document.getElementById('runLesionPreparationButton');
  const reportBtn = document.getElementById('runFullPipelineButton');
  const stages = [];
  app._runStage = async stage => { stages.push(stage.id); };
  app.structuralFile = { name: 'T1.nii' };
  app.lesionMaskConfirmed = true;
  app.refreshPrimaryAction();
  assert.equal(prepBtn.disabled, false);
  assert.equal(reportBtn.disabled, false);

  app.beginStatus('Running lesion segmentation…');
  assert.equal(prepBtn.disabled, true, 'segmentation button is disabled while a pipeline runs');
  assert.equal(reportBtn.disabled, true, 'reporting button is disabled while a pipeline runs');
  await app.runLesionPreparation();
  await app.runReportingAnalysis();
  await app.runFullPipeline();
  assert.deepEqual(stages, [], 'mid-run calls do not restart pipelines');

  app.endStatus('Complete');
  assert.equal(prepBtn.disabled, false, 'endStatus re-enables segmentation button');
  assert.equal(reportBtn.disabled, false, 'endStatus re-enables reporting button');

  app.beginStatus('Running reporting analysis…');
  assert.equal(prepBtn.disabled, true);
  assert.equal(reportBtn.disabled, true);
  app.failStatus('Analysis failed');
  assert.equal(prepBtn.disabled, false, 'failStatus re-enables segmentation button');
  assert.equal(reportBtn.disabled, false, 'failStatus re-enables reporting button');

  app.beginStatus('Running reporting analysis…');
  app.invalidatePipeline('cancelled by the user');
  assert.equal(prepBtn.disabled, false, 'invalidatePipeline re-enables segmentation button');
  assert.equal(reportBtn.disabled, false, 'invalidatePipeline re-enables reporting button');

  app.beginStatus('Running reporting analysis…');
  app.handleWorkerProgress(0, 'Cancelled');
  assert.equal(prepBtn.disabled, false, 'worker Cancelled re-enables segmentation button');
  assert.equal(reportBtn.disabled, false, 'worker Cancelled re-enables reporting button');
}

// ---- Footer status updates when idle inputs/examples load, without clobbering active-run cancel ----
{
  const app = makeApp();
  app.viewerController = { setViewType() {}, removeVolumeForStage() {} };
  app.loadViewerBaseVolume = async () => {};
  app.refreshViewerLayerControls = () => {};
  app.refreshMaskDrawingControls = () => {};
  const statusEl = document.getElementById('statusText');
  statusEl.textContent = 'Drag and drop files';
  statusEl.classList.remove('error');

  await app.setStructural({ name: 'sub-M2051_T1w.nii.gz' });
  assert.equal(statusEl.textContent, 'Structural image ready: sub-M2051_T1w.nii.gz');
  assert.equal(statusEl.classList.contains('error'), false);

  app.setStatusText('Chronic stroke T1 (ARC sub-M2051) loaded.');
  assert.equal(statusEl.textContent, 'Chronic stroke T1 (ARC sub-M2051) loaded.');
  assert.equal(statusEl.classList.contains('error'), false);

  app.setStatusText('Could not download scan.', { error: true });
  assert.equal(statusEl.textContent, 'Could not download scan.');
  assert.equal(statusEl.classList.contains('error'), true);

  app.beginStatus('Running lesion segmentation…');
  await app.setStructural({ name: 'replacement-T1.nii.gz' });
  assert.equal(statusEl.textContent, 'Cancelled', 'replacing input during an active run preserves Cancelled status');
  assert.equal(statusEl.classList.contains('error'), false);

  // Selecting an example while a run is active leaves footer status untouched during download,
  // then clearResults cancels the run and the example selector announces "<label> loaded." once ready.
  app.beginStatus('Running lesion segmentation…');
  statusEl.textContent = 'Running lesion segmentation…';
  app.setStatusText('Loading Chronic stroke T1 (ARC sub-M2051)…');
  assert.equal(statusEl.textContent, 'Running lesion segmentation…', 'example download status does not clobber active run');
  app.clearResults({ full: true });
  assert.equal(statusEl.textContent, 'Cancelled');
  await app.setStructural({ name: 'sub-M2051_T1w.nii.gz' });
  app.setStatusText('Chronic stroke T1 (ARC sub-M2051) loaded.');
  assert.equal(statusEl.textContent, 'Chronic stroke T1 (ARC sub-M2051) loaded.');
}

// ---- Pre-flight synchronous lock prevents duplicate pipeline dispatch across async pre-checks ----
{
  const app = makeApp();
  const prepBtn = document.getElementById('runLesionPreparationButton');
  const reportBtn = document.getElementById('runFullPipelineButton');
  let releaseDiffusionCheck;
  let precheckCalls = 0;
  let pipelineStarts = 0;
  app.structuralFile = { name: 'T1.nii' };
  app.ensureStructuralForDiffusion = () => {
    precheckCalls += 1;
    return new Promise(resolve => { releaseDiffusionCheck = resolve; });
  };
  app._runPipelineWithStatus = async () => {
    pipelineStarts += 1;
    return 'paused';
  };

  const first = app.runLesionPreparation();
  assert.equal(app._pipelineRunning, true, 'lock is acquired synchronously before first await');
  assert.equal(prepBtn.disabled, true, 'segmentation button disables synchronously before async pre-check');
  assert.equal(reportBtn.disabled, true, 'reporting button disables synchronously before async pre-check');
  const second = app.runLesionPreparation();
  await second;
  assert.equal(precheckCalls, 1, 'second concurrent click does not re-enter async pre-check');
  releaseDiffusionCheck();
  await first;
  assert.equal(pipelineStarts, 1, 'only one lesion preparation pipeline executes');
  assert.equal(app._pipelineRunning, false, 'lock releases after settlement');
  assert.equal(prepBtn.disabled, false);
  assert.equal(reportBtn.disabled, false);

  // Re-entrant runReportingAnalysis -> runFullPipeline with delayed _lesionFileMatchesAtlasGrid.
  let releaseAtlasGridCheck;
  let atlasChecks = 0;
  let fullRuns = 0;
  app.structuralFile = null;
  app.lesionFile = { name: 'atlas-lesion.nii' };
  app.selectedPipeline = { id: 'manual', displayName: 'Manual', stages: [{ id: 'overlap', module: 'parcel-overlap' }] };
  app.ensureStructuralForDiffusion = async () => {};
  app._lesionFileMatchesAtlasGrid = () => {
    atlasChecks += 1;
    return new Promise(resolve => { releaseAtlasGridCheck = resolve; });
  };
  app._runPipelineWithStatus = async () => {
    fullRuns += 1;
    return 'complete';
  };

  const firstReport = app.runReportingAnalysis();
  assert.equal(app._pipelineRunning, true, 'reporting lock is acquired synchronously before delegating');
  assert.equal(prepBtn.disabled, true);
  assert.equal(reportBtn.disabled, true);
  const secondReport = app.runReportingAnalysis();
  const concurrentFull = app.runFullPipeline();
  await Promise.all([secondReport, concurrentFull]);
  assert.equal(atlasChecks, 1, 'concurrent calls do not duplicate _lesionFileMatchesAtlasGrid');
  releaseAtlasGridCheck(true);
  await firstReport;
  assert.equal(fullRuns, 1, 're-entrant runReportingAnalysis -> runFullPipeline runs once');
  assert.equal(app._pipelineRunning, false);
  assert.equal(prepBtn.disabled, false);
  assert.equal(reportBtn.disabled, false);

  // Adopting a diffusion stand-in during runLesionPreparation must keep the run's lock without cancelling itself.
  const diffApp = makeApp();
  diffApp.viewerController = { setViewType() {}, removeVolumeForStage() {} };
  diffApp.loadViewerBaseVolume = async () => {};
  diffApp.refreshViewerLayerControls = () => {};
  diffApp.deepIslesDwiFile = new File(['dwi'], 'dwi.nii');
  diffApp.deepIslesAdcFile = new File(['adc'], 'adc.nii');
  let diffRuns = 0;
  diffApp._runPipelineWithStatus = async () => {
    diffRuns += 1;
    assert.equal(diffApp._pipelineRunning, true, 'diffusion stand-in adoption keeps pipeline lock active');
    return 'paused';
  };
  await diffApp.runLesionPreparation();
  assert.equal(diffRuns, 1, 'diffusion pipeline proceeds after adopting stand-in structural image');
  assert.equal(diffApp._pipelineRunning, false);
  assert.ok(!diffApp.messages.some(msg => msg.includes('Analysis stopped')), 'adopting stand-in does not log Analysis stopped');

  // Invalidating a pre-flight run and immediately starting a successor must not let the old run release the new lock.
  let releaseStaleCheck;
  const raceApp = makeApp();
  raceApp.structuralFile = { name: 'T1.nii' };
  raceApp.ensureStructuralForDiffusion = () => new Promise(resolve => { releaseStaleCheck = resolve; });
  const stale = raceApp.runLesionPreparation();
  raceApp.invalidatePipeline('replaced');
  const nextOwner = raceApp.beginStatus('Replacement run');
  assert.ok(nextOwner);
  releaseStaleCheck();
  await stale;
  assert.equal(raceApp._pipelineRunning, true, 'settled stale run must not release a newer run lock');
  raceApp.endStatus('Complete');
  assert.equal(raceApp._pipelineRunning, false);
}

console.log('LNM app OK: stage dispatch, pipeline timing, CSV export, reset and atlas registry executed.');
process.exit(0);
