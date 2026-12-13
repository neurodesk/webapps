import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadCatalogContracts } from '../../../scripts/lib/neuroflow-bundle.mjs';
import { generateTools } from '../../../packages/desktop/neuroflow/generator.mjs';
import { createValidator } from '../src/validator.js';

test('a measurement table passes through cleaning, scaling, regression and profiling', async () => {
  const tools = (await loadCatalogContracts()).flatMap(generateTools);
  const validate = await createValidator(tools, await readFile(new URL('../vendor/neuroflow/neuroflow_wasm_bg.wasm', import.meta.url)));
  const workflow = JSON.parse(await readFile(new URL('../src/workflows/measurement-analysis.workflow.json', import.meta.url)));
  const result = validate(workflow);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(workflow.steps.report.inputs.input_dataset.ref, 'steps.fit.outputs.output_table');
  workflow.steps.report.inputs.input_dataset.ref = 'steps.fit.outputs.output_summary';
  assert.equal(validate(workflow).ok, false);
});
