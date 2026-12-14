import { test } from 'node:test';
import assert from 'node:assert/strict';
import contract from '../automation.json' with { type: 'json' };
import examples from '../examples.json' with { type: 'json' };
import { operationParametersSchema } from '@neurodesk/webapp-components/automation/parameters';

test('every example satisfies the operation input bounds and accepts the default settings', () => {
  const { inputs, parameters } = contract.operations.analyze;
  for (const example of examples) {
    assert.ok(example.files.length >= inputs.dataset.minimum && example.files.length <= inputs.dataset.maximum);
    assert.ok(example.files.every(file => file.role === 'dataset' && inputs.dataset.formats.includes(file.name.split('.').at(-1))));
    operationParametersSchema(parameters).parse(example.automation?.parameters ?? {});
  }
});
