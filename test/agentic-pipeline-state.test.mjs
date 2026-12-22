import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientExampleError, pipelineSettled } from '../test-utils/agentic-pipeline-state.mjs';

test('Calmar stage progress cannot finish the analysis wait', () => {
  assert.equal(pipelineSettled('calmar', { text: 'Brain extraction complete.', value: 1, max: 1 }), false);
  assert.equal(pipelineSettled('calmar', { text: 'Patch 4/27 TTA 2/8', value: 1, max: 1 }), false);
  assert.equal(pipelineSettled('calmar', { text: 'Review and confirm the lesion mask', value: 1, max: 1 }), true);
  assert.equal(pipelineSettled('calmar', { text: 'Complete', value: 1, max: 1 }), true);
  assert.equal(pipelineSettled('calmar', { text: 'Threshold projection complete', value: 1, max: 1 }), true);
  assert.equal(pipelineSettled('calmar', { text: 'Analysis failed: model unavailable', value: 0, max: 1 }), true);
});

test('other apps retain their determinate and indeterminate completion contracts', () => {
  assert.equal(pipelineSettled('syncro', { text: 'Synthesizing', value: 0.3, max: 1 }), false);
  assert.equal(pipelineSettled('syncro', { text: 'Complete', value: 1, max: 1 }), true);
  assert.equal(pipelineSettled('dwi2trx', { text: 'Tracking', value: null, max: 1 }), false);
  assert.equal(pipelineSettled('dwi2trx', { text: 'Complete', value: 0, max: 1 }), true);
});

test('transient example download errors distinguish stalls and network blips from permanent errors', () => {
  for (const message of [
    'The download of halle-skull-bone.nii stalled (no data for 30 s). Load the example again to retry.',
    'Failed to fetch Load the example again to retry.',
    'Load failed Load the example again to retry.',
    'NetworkError when attempting to fetch resource. Load the example again to retry.',
    'Could not download scan.nii.gz (HTTP 429). Load the example again to retry.',
    'Could not download scan.nii.gz (HTTP 503). Load the example again to retry.',
  ]) {
    assert.equal(isTransientExampleError(message), true, message);
  }
  for (const message of [
    'Could not download scan.nii.gz (HTTP 404). Load the example again to retry.',
    'The checksum for scan.nii.gz did not match. Load the example again to retry.',
    'Unrecognised publisher example Load the example again to retry.',
    '',
  ]) {
    assert.equal(isTransientExampleError(message), false, message);
  }
});
