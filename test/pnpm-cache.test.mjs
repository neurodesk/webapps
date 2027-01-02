import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import YAML from 'yaml';

const yaml = async (path) => YAML.parse(await readFile(new URL(`../.github/${path}`, import.meta.url), 'utf8'));
const restoreUses = './.github/actions/restore-pnpm-store';
const setupPnpmNodeUses = './.github/actions/setup-pnpm-node';
const mainOnlyCache = "${{ github.ref == 'refs/heads/main' && 'pnpm' || '' }}";

test('pull request and tag runs restore the pnpm store without saving one', async () => {
  for (const name of ['ci', 'quality', 'pr-gate', 'node-cli-portable', 'node-drivers']) {
    const flow = await yaml(`workflows/${name}.yml`);
    let checked = 0;
    for (const [id, job] of Object.entries(flow.jobs)) {
      for (const [index, step] of (job.steps ?? []).entries()) {
        if (step.uses === setupPnpmNodeUses) {
          assert.equal(step.with?.cache, undefined, `${name}:${id} must not override main-only pnpm caching`);
          checked += 1;
          continue;
        }
        if (!step.uses?.startsWith('actions/setup-node@') || step.with?.cache === undefined) continue;
        assert.equal(step.with.cache, mainOnlyCache, `${name}:${id}`);
        assert.equal(job.steps[index + 1]?.uses, restoreUses, `${name}:${id}`);
        assert.equal(job.steps[index + 1].if, step.if, `${name}:${id}`);
        checked += 1;
      }
    }
    assert.ok(checked > 0, name);
  }
  const setupAction = await yaml('actions/setup-pnpm-node/action.yml');
  const setupNodeIndex = setupAction.runs.steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.ok(setupNodeIndex >= 0, 'setup-pnpm-node must invoke actions/setup-node');
  assert.equal(setupAction.runs.steps[setupNodeIndex].with?.cache, mainOnlyCache);
  assert.equal(setupAction.runs.steps[setupNodeIndex + 1]?.uses, restoreUses);
  assert.equal(setupAction.runs.steps[setupNodeIndex + 1]?.if, undefined);
  const { runs } = await yaml('actions/restore-pnpm-store/action.yml');
  for (const step of runs.steps) assert.equal(step.if, "github.ref != 'refs/heads/main'");
  assert.ok(runs.steps.every((step) => !step.uses || step.uses.startsWith('actions/cache/restore@')));
});
