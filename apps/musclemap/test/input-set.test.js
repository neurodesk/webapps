import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { MuscleMapInputSet } from '../web/js/controllers/MuscleMapInputSet.js';

function fakeFile(name) {
  return { name, size: 100, lastModified: 1 };
}

function withDom(run) {
  const dom = new JSDOM('<!doctype html><body><div id="fileList"></div></body>');
  const prevDocument = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    return run();
  } finally {
    globalThis.document = prevDocument;
  }
}

test('multi-contrast Dixon uploads default to segmenting in-phase regardless of upload order', () => withDom(() => {
  const batch = new MuscleMapInputSet({});
  batch.addFiles([
    fakeFile('dixon_fat.nii.gz'),
    fakeFile('dixon_water.nii.gz'),
    fakeFile('dixon_in_phase.nii.gz')
  ]);
  assert.deepEqual(
    batch.getSegmentEntries().map(entry => entry.file.name),
    ['dixon_in_phase.nii.gz']
  );
  assert.equal(batch.getPrimaryImageEntry().file.name, 'dixon_in_phase.nii.gz');

  // Adding files incrementally in reverse order converges to the same default
  const incremental = new MuscleMapInputSet({});
  incremental.addFiles([fakeFile('dixon_fat.nii.gz')]);
  assert.deepEqual(incremental.getSegmentEntries().map(entry => entry.file.name), ['dixon_fat.nii.gz']);
  incremental.addFiles([fakeFile('dixon_water.nii.gz')]);
  assert.deepEqual(incremental.getSegmentEntries().map(entry => entry.file.name), ['dixon_water.nii.gz']);
  incremental.addFiles([fakeFile('dixon_in_phase.nii.gz')]);
  assert.deepEqual(incremental.getSegmentEntries().map(entry => entry.file.name), ['dixon_in_phase.nii.gz']);

  // Removing in-phase falls back to segmenting water automatically
  const inPhase = incremental.getEntries().find(entry => entry.file.name === 'dixon_in_phase.nii.gz');
  incremental.removeEntry(inPhase.id);
  assert.deepEqual(incremental.getSegmentEntries().map(entry => entry.file.name), ['dixon_water.nii.gz']);
}));

test('manual checkbox toggles persist and generic anatomical names do not disable Dixon water', () => withDom(() => {
  const set = new MuscleMapInputSet({});
  set.setFiles([fakeFile('series_5.nii'), fakeFile('dixon_water.nii'), fakeFile('dixon_fat.nii')]);
  assert.deepEqual(
    set.getSegmentEntries().map(entry => entry.file.name),
    ['series_5.nii', 'dixon_water.nii']
  );

  // User manually opts fat back in -> preserved when adding in-phase later
  const fatEntry = set.getEntries().find(entry => entry.file.name === 'dixon_fat.nii');
  set.updateEntry(fatEntry.id, { runSegmentation: true, userToggledSegmentation: true });
  set.addFiles([fakeFile('dixon_in_phase.nii')]);
  assert.deepEqual(
    set.getSegmentEntries().map(entry => entry.file.name),
    ['series_5.nii', 'dixon_fat.nii', 'dixon_in_phase.nii']
  );
}));
