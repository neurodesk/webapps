import assert from 'node:assert/strict';
import { test } from 'node:test';
import automation from '../automation.json' with { type: 'json' };
import { findModel, MODELS, outputNames } from '../src/models.js';

test('automated segmentation offers only models that produce a discrete label map', () => {
  const { parameters, artifacts } = automation.operations.segment;
  const labels = MODELS.filter((model) => model.kind === 'labels').map((model) => model.id);
  assert.deepEqual(new Set(parameters.model.enum), new Set(labels));
  assert.ok(labels.includes(parameters.model.default));
  for (const id of parameters.model.enum) {
    const model = findModel(id);
    assert.equal(model.kind, 'labels', id);
    assert.notEqual(model.coreModel, 'mindgrab');
    const outputs = outputNames('sub-01.nii', model.id);
    assert.deepEqual(Object.keys(outputs), Object.keys(artifacts));
    assert.equal(outputs.segmentation, `sub-01_${id}.nii`);
  }
});
