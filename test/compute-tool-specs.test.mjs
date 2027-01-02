import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { NESVOR_IMAGE, NESVOR_SPEC, NESVOR_VERSION } from '../apps/nesvor/src/spec.js';
import { SCT_IMAGE, SCT_SPEC, SCT_VERSION } from '../apps/spinalcordtoolbox/web/js/app/analysis-spec.js';
import { HISTO2MRI_IMAGE, HISTO2MRI_SPEC, HISTO2MRI_VERSION } from '../apps/histo2mri/src/remote-spec.js';
import { RELION_DEFINITION, RELION_IMAGE, RELION_VERSION } from '../packages/cryo-em/src/spec.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readText = rel => readFileSync(join(repoRoot, rel), 'utf8');

test('all four shared JSON compute tool specs agree with registry/neurocontainers.json', () => {
  const containers = JSON.parse(readText('registry/neurocontainers.json')).containers;
  assert.equal(NESVOR_SPEC.image, containers.nesvor.image);
  assert.equal(NESVOR_IMAGE, containers.nesvor.image);
  assert.equal(NESVOR_VERSION, containers.nesvor.version);

  assert.equal(SCT_SPEC.image, containers.spinalcordtoolbox.image);
  assert.equal(SCT_IMAGE, containers.spinalcordtoolbox.image);
  assert.ok(containers.spinalcordtoolbox.version.startsWith(SCT_VERSION));

  assert.equal(HISTO2MRI_SPEC.image, containers.histo2mri.image);
  assert.equal(HISTO2MRI_IMAGE, containers.histo2mri.image);
  assert.equal(HISTO2MRI_VERSION, containers.histo2mri.version);

  assert.equal(RELION_DEFINITION.image, containers.relion.image);
  assert.equal(RELION_IMAGE, containers.relion.image);
  assert.equal(RELION_VERSION, containers.relion.version);
});

test('Rust compute-server tool files and Node reference server consume shared JSON specs without duplicating container digests', () => {
  const rustFiles = [
    ['exes/compute-server/src/lib.rs', 'nesvor_lib_consts.rs'],
    ['exes/compute-server/src/tools/nesvor.rs', 'nesvor_spec.rs'],
    ['exes/compute-server/src/tools/sct.rs', 'sct_spec.rs'],
    ['exes/compute-server/src/tools/histo2mri/mod.rs', 'histo2mri_spec.rs'],
    ['exes/compute-server/src/tools/relion/mod.rs', 'relion_spec.rs'],
  ];
  for (const [rel, generated] of rustFiles) {
    const source = readText(rel);
    assert.ok(source.includes(generated), `${rel} must include ${generated}`);
    assert.doesNotMatch(
      source,
      /vnmd\/[a-z0-9._-]+@sha256:[0-9a-f]{64}/,
      `${rel} must not hardcode a container digest outside the shared JSON specs`,
    );
  }

  const refServer = readText('test-utils/compute-reference-server.mjs');
  assert.doesNotMatch(
    refServer,
    /vnmd\/[a-z0-9._-]+@sha256:[0-9a-f]{64}/,
    'test-utils/compute-reference-server.mjs must import pinned images from the shared tool specs',
  );
  assert.match(refServer, /from '\.\.\/packages\/local-http\/src\/origins\.js'/);
});
