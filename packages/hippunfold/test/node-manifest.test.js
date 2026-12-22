import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { BUNDLED_ASSETS } from '../src/node.js';

const pkgRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(pkgRoot, '../..');

test('packages/hippunfold/model.manifest.json matches models/hippunfold.manifest.json and bundles 34 default assets', () => {
  const pkgManifest = readFileSync(join(pkgRoot, 'model.manifest.json'), 'utf8');
  const rootManifest = readFileSync(join(repoRoot, 'models/hippunfold.manifest.json'), 'utf8');
  assert.equal(pkgManifest, rootManifest);
  assert.equal(BUNDLED_ASSETS.length, 34);
  const bundledModels = BUNDLED_ASSETS.filter((a) => a.model).map((a) => a.key).sort();
  assert.deepEqual(bundledModels, ['model:synthseg:fold1', 'model:t1w:fold2', 'model:t2w:fold3']);
});
