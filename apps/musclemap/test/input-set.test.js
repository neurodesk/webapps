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

test('multi-contrast Dixon uploads default to segmenting in-phase while retaining fat and water for IMF', () => withDom(() => {
  const set = new MuscleMapInputSet({});
  set.addFiles([
    fakeFile('dixon_fat.nii.gz'),
    fakeFile('dixon_water.nii.gz'),
    fakeFile('dixon_in_phase.nii.gz')
  ]);
  const byName = Object.fromEntries(set.getEntries().map(entry => [entry.file.name, entry]));
  assert.equal(byName['dixon_fat.nii.gz'].role, 'dixon_fat');
  assert.equal(byName['dixon_water.nii.gz'].role, 'dixon_water');
  assert.equal(byName['dixon_in_phase.nii.gz'].role, 'dixon_in_phase');
  assert.equal(byName['dixon_in_phase.nii.gz'].runSegmentation, true);
  assert.equal(byName['dixon_fat.nii.gz'].runSegmentation, false);
  assert.equal(byName['dixon_water.nii.gz'].runSegmentation, false);
  assert.equal(set.getPrimaryImageEntry().file.name, 'dixon_in_phase.nii.gz');
}));

test('Dixon fat+water pairs default to segmenting water only, while solo fat remains segmentable', () => withDom(() => {
  const pair = new MuscleMapInputSet({});
  pair.setFiles([fakeFile('scan_fat.nii'), fakeFile('scan_water.nii')]);
  assert.deepEqual(
    pair.getSegmentEntries().map(entry => entry.file.name),
    ['scan_water.nii']
  );

  const soloFat = new MuscleMapInputSet({});
  soloFat.setFiles([fakeFile('scan_fat.nii')]);
  assert.deepEqual(
    soloFat.getSegmentEntries().map(entry => entry.file.name),
    ['scan_fat.nii']
  );
}));
