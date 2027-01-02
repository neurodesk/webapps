import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import YAML from 'yaml';

const yaml = async (path) => YAML.parse(await readFile(new URL(`../.github/${path}`, import.meta.url), 'utf8'));
const restoreUses = './.github/actions/restore-pnpm-store';

test('pull request and tag runs restore the pnpm store without saving one', async () => {
  for (const name of ['ci', 'quality', 'pr-gate', 'node-cli-portable', 'node-drivers']) {
    const flow = await yaml(`workflows/${name}.yml`);
    let checked = 0;
    for (const [id, job] of Object.entries(flow.jobs)) {
      for (const [index, step] of (job.steps ?? []).entries()) {
        if (!step.uses?.startsWith('actions/setup-node@') || step.with?.cache === undefined) continue;
        assert.equal(step.with.cache, "${{ github.ref == 'refs/heads/main' && 'pnpm' || '' }}", `${name}:${id}`);
        assert.equal(job.steps[index + 1]?.uses, restoreUses, `${name}:${id}`);
        assert.equal(job.steps[index + 1].if, step.if, `${name}:${id}`);
        checked += 1;
      }
    }
    assert.ok(checked > 0, name);
  }
  const { runs } = await yaml('actions/restore-pnpm-store/action.yml');
  for (const step of runs.steps) assert.equal(step.if, "github.ref != 'refs/heads/main'");
  assert.ok(runs.steps.every((step) => !step.uses || step.uses.startsWith('actions/cache/restore@')));
});
