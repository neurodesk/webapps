import assert from 'node:assert/strict';
import test from 'node:test';
import { EXAMPLE_FETCH_COMMAND, tutorialPreviewData } from '../src/example.js';

test('tutorialPreviewData builds sorted movie list, gain entry, and pipeline parameters from SHA256SUMS', () => {
  const checksums = {
    'Movies/gain.mrc': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'Movies/movie_02.tiff': 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    'Movies/movie_01.tiff': 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
    'README.txt': 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
  };
  const preview = tutorialPreviewData(checksums);
  assert.equal(
    preview.lead,
    'RELION tutorial (EMPIAR-10204 · β-galactosidase) · 2 movies + gain reference listed (manifest checksums verified)',
  );
  assert.doesNotMatch(preview.lead, /gain reference verified/);
  assert.equal(preview.command, EXAMPLE_FETCH_COMMAND);
  assert.equal(preview.fileCount, 3);
  assert.deepEqual(
    preview.movies.map(movie => movie.name),
    ['movie_01.tiff', 'movie_02.tiff'],
  );
  assert.equal(preview.gain.path, 'Movies/gain.mrc');
  assert.equal(preview.gain.sha256, checksums['Movies/gain.mrc']);
  assert.equal(preview.steps.length, 7);
  assert.match(preview.steps[0].settings, /0\.885/);
  assert.match(preview.steps[5].settings, /D2/);
});

test('tutorialPreviewData rejects manifests lacking movies or gain reference', () => {
  assert.throws(
    () => tutorialPreviewData({ 'Movies/movie_01.tiff': 'a'.repeat(64) }),
    /SHA256SUMS does not list/,
  );
  assert.throws(
    () => tutorialPreviewData({ 'Movies/gain.mrc': 'a'.repeat(64) }),
    /SHA256SUMS does not list/,
  );
});
