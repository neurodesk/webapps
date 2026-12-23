import uploadOnly from '../registry/upload-only.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exampleMenuOrder } from '../packages/components/src/elements/example-order.js';
import { fetchModel } from '../packages/components/src/worker/fetchModel.js';
import { fetchExampleFile, publisherSpec } from '../packages/components/src/worker/publisherExample.js';
import { regressionFixtures, validationExample } from '../test-utils/example-fixtures.mjs';
import { genomicsStudies } from '../test-utils/public-genomics.mjs';
import { penguinResults, studyResults } from '../test-utils/public-tables.mjs';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { loadAppExamples, exampleAssets } from '../scripts/lib/app-examples.mjs';
import { modelManifestAssets } from '../scripts/lib/model-assets.mjs';

const example = {
  id: 't1', label: 'T1-weighted head MRI',
  description: 'A full-head anatomical MRI for brain extraction.',
  expectedResult: 'A downloadable extracted brain and brain mask.',
  files: [{ role: 'image', name: 'T1_head.nii.gz', url: 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/356a4adbce52cf9052d61ef90b14ba263e7c25e9/synthseg/validation/T1_head.nii.gz' }],
};

test('new apps cannot omit examples or browser coverage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'app-examples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = { id: 'future-app', ci: { browser_test: true } };
  await mkdir(join(root, 'apps/future-app'), { recursive: true });
  const path = join(root, 'apps/future-app/examples.json');
  await assert.rejects(loadAppExamples(app, root), /provide examples.json/);
  for (const [value, message] of [
    [[], /at least one/],
    [[example, { ...example, id: 'synthetic-session' }], /must use measured data/],
    [[{ ...example, label: 'Simulated MRI' }], /must use measured data/],
    [[{ ...example, files: [] }], /complete files bundle/],
    [[{ ...example, generated: { generator: 'phantom-v1' }, files: [] }], /must use measured data/],
    [[{ ...example, files: [{ ...example.files[0], url: example.files[0].url.replace(/[a-f0-9]{40}/, 'main') }] }], /pin example URLs/],
    [[{ ...example, files: [{ ...example.files[0], url: example.files[0].url.replace('/neurodeskorg/webapps/', '/another/dataset/') }] }], /pin example URLs/],
    [[{ ...example, label: 'TODO' }], /descriptive label/],
    [[example, example], /unique lowercase ids/],
  ]) {
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(loadAppExamples(app, root), message);
  }
  await writeFile(path, JSON.stringify([example]));
  assert.deepEqual(await loadAppExamples(app, root), [example]);
  await assert.rejects(loadAppExamples({ ...app, ci: { browser_test: false } }, root), /enable ci.browser_test/);
});

test('rotations name concrete cases and declare their first complete bundle', async t => {
  const root = await mkdtemp(join(tmpdir(), 'example-rotation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = { id: 'future-app', ci: { browser_test: true } };
  await mkdir(join(root, 'apps/future-app'), { recursive: true });
  const path = join(root, 'apps/future-app/examples.json');
  const second = { ...example, id: 'second' };
  const rotating = { ...example, id: 'rotate', rotation: ['t1', 'second'] };
  await writeFile(path, JSON.stringify([rotating, example, second]));
  assert.equal((await loadAppExamples(app, root)).length, 3);
  for (const rotation of [[], ['t1'], ['t1', 't1'], ['t1', 'missing'], ['t1', 'rotate']]) {
    await writeFile(path, JSON.stringify([{ ...rotating, rotation }, example, second]));
    await assert.rejects(loadAppExamples(app, root), /example rotations/);
  }
  await writeFile(path, JSON.stringify([{ ...rotating, files: [{ ...example.files[0], name: 'different.nii' }] }, example, second]));
  await assert.rejects(loadAppExamples(app, root), /rotation files must match/);
});

test('redistributable examples are locked offline and publisher extracts stay online', async () => {
  const { apps } = await loadAppsRegistry();
  const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json')));
  const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json')));
  for (const app of apps) {
    for (const example of exampleAssets(await loadAppExamples(app))) {
      if (example.publisher) {
        assert.equal(example.publisher, app.id);
        assert.equal(lock.assets[example.url], undefined);
        assert.ok(!sources.apps[app.id].some(asset => asset.url === example.url));
        assert.ok(!lock.apps[app.id].includes(example.url));
        continue;
      }
      assert.ok(sources.apps[app.id].some(asset => asset.url === example.url), `${app.id}: register ${example.name} offline source`);
      assert.ok(lock.apps[app.id].includes(example.url), `${app.id}: register ${example.name} offline lock`);
      assert.match(lock.assets[example.url].sha256, /^[a-f0-9]{64}$/);
      assert.ok(lock.assets[example.url].bytes > 0);
      assert.equal(example.sha256, lock.assets[example.url].sha256, `${app.id}: pin ${example.name} checksum for verified persistent caching`);
      assert.equal(example.bytes, lock.assets[example.url].bytes, `${app.id}: pin ${example.name} size`);
    }
  }
});

test('every model manifest asset is available in the locked offline inventory', async () => {
  const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json')));
  const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json')));
  for (const asset of await modelManifestAssets()) {
    const label = `${asset.manifest}: ${asset.name}`;
    assert.ok(sources.apps[asset.app]?.some(source => source.url === asset.url), `${label} needs an offline source; run scripts/lock-example-assets.mjs`);
    assert.ok(lock.apps[asset.app]?.includes(asset.url), `${label} needs an offline lock entry`);
    assert.equal(lock.assets[asset.url]?.sha256, asset.sha256, `${label} lock checksum`);
  }
});


test('existing apps cannot omit examples through a legacy exemption', async t => {
  const root = await mkdtemp(join(tmpdir(), 'app-examples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(loadAppExamples({ id: 'musclemap', ci: { browser_test: true } }, root), /provide examples.json/);
});

test('all catalog apps retain a browser workflow command', async () => {
  for (const app of (await loadAppsRegistry()).apps) {
    const manifest = JSON.parse(await readFile(join(repoRoot, 'apps', app.id, 'package.json')));
    assert.equal(app.ci.browser_test, true, `${app.id}: enable browser coverage`);
    assert.ok(manifest.scripts['test:e2e']?.trim(), `${app.id}: provide test:e2e`);
  }
});

test('quantitative apps and SeedSeg ship only the reviewed real-data bundles', async () => {
  const { analysisApps } = await import('../test-utils/analysis-workflows.mjs');
  const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json')));
  for (const id of [...analysisApps, ...Object.keys(genomicsStudies), ...Object.keys(penguinResults), ...Object.keys(studyResults), 'agreement-analysis', 'seedseg']) {
    const examples = await loadAppExamples({ id, ci: { browser_test: true } });
    if (genomicsStudies[id]) {
      assert.equal(examples[0].id, genomicsStudies[id].id, id);
      const licenses = { 'coverage-qc': 'LGPL-2.1-or-later', 'block-map': 'Public-Domain' };
      assert.equal(examples[0].license, licenses[id] ?? 'CC-BY-4.0', id);
    }
    if (studyResults[id]) {
      const [study] = examples;
      assert.equal(study.id, studyResults[id][0], id);
      const licenses = id === 'meta-analysis' ? ['GPL-2.0-or-later'] : ['CC0-1.0', 'CC-BY-4.0'];
      assert.ok(licenses.includes(study.license), id);
      const parameters = study.automation.parameters;
      assert.ok(Object.keys(parameters).length, id);
      if (parameters.features) {
        assert.ok(!parameters.features.includes(parameters.target), id);
        assert.ok(!parameters.features.includes('year'), id);
      }
    }
    for (const example of examples) {
      assert.doesNotMatch(JSON.stringify(example), /phantom|synthetic|simulated/i, id);
      for (const file of example.files) {
        const locked = lock.assets[file.url];
        assert.equal(locked.sha256, file.sha256, file.name);
        assert.equal(locked.bytes, file.bytes, file.name);
      }
    }
  }
  const [scan] = await loadAppExamples({ id: 'seedseg', ci: { browser_test: true } });
  assert.equal(scan.files[0].sha256, 'cc4a913396a7e33c115b7ea19be0315c2bf9c0cbb10bb81cd630777cb927e5b4');
  assert.match(scan.description, /no verified fiducial annotations/);
  assert.equal(scan.automation?.parameters?.pipeline, undefined);
});

test('public measurements are the first menu choice and locked to the reviewed studies', async () => {
  const { apps } = await loadAppsRegistry();
  const cases = {
    'cbct-qa': 'pylinac-catphan604',
    'agreement-analysis': 'osc-aus-systolic',
    'arch-analysis': 'xiangli-permanent-arches',
    'occlusion-map': 'serial-casts',
    'ios-superimpose': 'molar-crown-reduction',
    'mandible-indices': 'dentex-adult-opg',
    'bone-level': 'molar-26-vertical-defect',
    'dental-film-ruler': 'aariz-calibrated-ceph-rod',
    'canal-curvature': 'molar-36-curved-working-length',
    'bitewing-overlap': 'bitewing-27',
    'table-cleaner': 'palmer-penguins-raw',
    'outlier-check': 'heart-failure-labs',
    limbstack: 'bolsterlee-calf-s04',
  };
  for (const app of apps) {
    const examples = await loadAppExamples(app);
    if (examples.some(ex => !ex.id.startsWith('synthetic-'))) {
      assert.ok(!examples[0].id.startsWith('synthetic-'), app.id);
    }
    if (cases[app.id] || penguinResults[app.id]) {
      const [study] = examples;
      assert.equal(study.id, cases[app.id] ?? 'palmer-penguins');
      assert.match(study.license, /^(?:CC|MIT|Public-Domain)/);
      if (app.id === 'agreement-analysis') {
        assert.equal(examples.length, 1);
        assert.equal(study.files[0].sha256, 'bc568acb642143f2120178d81d5e13d84c0ca542c4b026ecb10a5181c3fb9a17');
      }
      if (penguinResults[app.id]) {
        const growth = examples.filter(example => example.id === 'orthodont-growth');
        assert.equal(growth.length, 1, app.id);
        assert.equal(growth[0].license, 'GPL-2.0-or-later', app.id);
        assert.equal(growth[0].files[0].sha256, '35fbc2217cc2d1f34dcf95981c5bde62d9958aa4907815d6002044d5e5758ea2');
        assert.equal(study.files[0].sha256, 'f204db2c753b0937caac3cb35258562c14f073e4bbc76be24b4c51ce22767a93');
        if (app.id === 'pca-explorer' || app.id === 'k-means') {
          const features = study.automation?.parameters?.features;
          assert.ok(Array.isArray(features) && features.length === 4, `${app.id}: pin morphological features`);
          assert.ok(!features.includes('year'), `${app.id}: exclude survey year from default features`);
        }
      }
    }
    for (const item of examples) {
      if (item.id === 'orthodont-growth' || item.id === 'orthodont-m01') {
        assert.equal(item.license, 'GPL-2.0-or-later', `${app.id}/${item.id}: declare nlme GPL license`);
      }
    }
  }
});

test('Wave 1 privacy, domain ordering, permissive licensing and alias bounds hold', async () => {
  const read = id => loadAppExamples({ id, ci: { browser_test: true } });
  const browserqc = await read('browserqc');
  assert.equal(browserqc[0].id, 'mr-art-standard');
  assert.equal(browserqc[0].license, 'CC0-1.0');
  assert.ok(browserqc.every(ex => ex.files.every(file => !file.url.includes('t1_crop'))));
  assert.equal((await read('t1-mapping'))[0].id, 'qmri-bids-vfa-brain');
  assert.equal((await read('t2-mapping'))[0].id, 'calipr-3t-brain-mese');
  assert.equal((await read('n4'))[0].id, 'dwi');
  assert.equal((await read('lcmodel'))[0].id, 'philips-press-t1');
  const [dixon] = await read('dixon-fat');
  assert.ok(dixon.automation.parameters.maxOffResonanceHz <= 250);
  const [fastq] = await read('fastq-qc');
  assert.match(fastq.expectedResult, /43\.7%/);
  for (const id of ['edgereg', 'greedy', 'ants', 'fireants', 'elastix']) {
    const [reg] = await read(id);
    assert.ok(reg.files.every(file => !file.url.includes('MNI152_T1_1mm')), `${id}: avoid non-commercial FSL template`);
  }
  const syncro = await read('syncro');
  const ct = syncro.find(ex => ex.id === 'ct-only');
  assert.equal(ct.license, 'CC-BY-4.0');
  assert.ok(ct.files.every(file => !file.url.includes('/syncro/tutorials/CT')));
});

test('offline examples include source notices and the terms for redistributed package data', async () => {
  const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json')));
  const required = {
    'meta-analysis': ['metadat/COPYING', 'metadat/DESCRIPTION', 'metadat/dat.bcg.rda', 'metadat/dat.bcg.Rd', 'public-studies.py'],
    'coverage-qc': ['pasilla/COPYING', 'pasilla/COPYING.LESSER', 'pasilla/DESCRIPTION', 'pasilla/pasillaBamSubset-package.Rd'],
  };
  for (const id of [...Object.keys(genomicsStudies), 'cbct-qa', 'signal-explorer', 'reliability-analysis', 'network-explorer', 'meta-analysis']) {
    const [example] = await loadAppExamples({ id, ci: { browser_test: true } });
    const base = new URL(required[id] ? '../' : './', example.files[0].url);
    for (const path of ['README.md', ...(required[id] ?? [])]) {
      const url = new URL(path, base).href;
      assert.ok(lock.apps[id].includes(url), id + ' missing ' + path);
      assert.equal(lock.assets[url].kind, 'attribution');
    }
  }
  // Every Wave 2 bundle redistributed offline must lock README.md, LICENSE, and NOTICE.txt.
  const { apps } = await loadAppsRegistry();
  for (const app of apps) {
    const manifest = await loadAppExamples(app);
    const wave2Dirs = new Set(
      exampleAssets(manifest)
        .filter(file => !file.publisher && file.url.includes('/examples-wave2/'))
        .map(file => file.url.replace(/\/[^/]+$/, '/')),
    );
    for (const dirUrl of wave2Dirs) {
      for (const doc of ['README.md', 'LICENSE', 'NOTICE.txt']) {
        const expectedUrl = dirUrl + doc;
        assert.ok((lock.apps[app.id] ?? []).includes(expectedUrl), `${app.id} missing offline attribution ${expectedUrl}`);
        assert.equal(lock.assets[expectedUrl]?.kind, 'attribution', `${app.id} ${expectedUrl} must have kind=attribution`);
      }
    }
  }
});

test('publisher examples stay out of disconnected pickers and have two integrity checks', async () => {
  const { apps } = await loadAppsRegistry();
  for (const app of apps) {
    const manifest = await loadAppExamples(app);
    const offline = exampleMenuOrder(manifest, true);
    assert.ok(exampleAssets(offline).every(file => !file.publisher), app.id);
    for (const item of manifest.filter(e => e.files.some(file => file.publisher))) {
      assert.ok(exampleMenuOrder(manifest, false).includes(item));
      for (const file of item.files) {
        const spec = publisherSpec(file);
        assert.equal(spec.url, file.url);
        assert.equal(spec.source, item.source);
        assert.match(spec.member.sha256, /^[a-f0-9]{64}$/);
        assert.ok(spec.member.bytes > 0);
        if (spec.archiveBytes) {
          assert.ok(spec.member.offset >= 0 && spec.member.length > 0);
          assert.ok(spec.member.offset + spec.member.length <= spec.archiveBytes);
        }
      }
    }
  }
});

test('direct publisher files pin their licence, original bytes and input role', async t => {
  const root = await mkdtemp(join(tmpdir(), 'direct-examples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const id of ['nesvor']) {
    const app = { id, ci: { browser_test: true } };
    const [item] = await loadAppExamples(app);
    const dir = join(root, 'apps', id);
    await mkdir(dir, { recursive: true });
    for (const change of [
      copy => { copy.license = 'unverified'; },
      copy => { copy.files[0].bytes++; },
      copy => { copy.files[0].sha256 = '0'.repeat(64); },
      copy => { copy.files[0].role = 'unrelated'; },
    ]) {
      const copy = structuredClone(item);
      change(copy);
      await writeFile(join(dir, 'examples.json'), JSON.stringify([copy]));
      await assert.rejects(loadAppExamples(app, root), /unknown or unpinned publisher example/);
    }
  }
});

test('publisher downloads reject replacements, cancellation, whole archives and wrong ranges', async t => {
  const asset = {
    publisher: 'canal-tracer',
    role: 'image',
    name: 'left-canal.nii',
    url: 'https://ndownloader.figshare.com/files/71291560',
    bytes: 1000,
    sha256: 'a'.repeat(64),
  };
  const fetches = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, asset.url);
    assert.equal(init.headers.Range, 'bytes=6088810762-6176739193');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.cache, 'no-store');
    return new Response(null, { status: 200 });
  });
  const load = (file, options = {}) => fetchExampleFile(file, fetchModel, options);
  await assert.rejects(load({ ...asset, role: 'ios' }), /Unrecognised/);
  await assert.rejects(load({ ...asset, url: example.files[0].url }), /Unrecognised/);
  await assert.rejects(load(asset, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(fetches.mock.callCount(), 0);
  await assert.rejects(load(asset), /requested archive member/);
  fetches.mock.mockImplementation(async () => new Response(null, {
    status: 206,
    headers: { 'Content-Range': 'bytes 0-87928431/8799308259', 'Content-Length': '87928432' },
  }));
  await assert.rejects(load(asset), /requested archive member/);
});

test('portable validation resolves public cases and test fixtures by ID without mixing the menus', async () => {
  const { apps } = await loadAppsRegistry();
  for (const id of ['expression-de', 'fastq-qc', 'interval-tools', 'read-mapper', 'variant-effects', 'vcf-inspect']) {
    const published = await loadAppExamples(apps.find(app => app.id === id));
    const fixtures = regressionFixtures(id);
    assert.ok(published.length && fixtures.length, id);
    for (const example of [...published, ...fixtures]) {
      assert.deepEqual(validationExample(id, published, example.id), example);
    }
    assert.throws(() => validationExample(id, published, 'missing-case'), { message: `Missing validation example ${id}/missing-case` });
  }
});

test('retired fixture URLs and digests cannot be republished under new labels', async () => {
  const fixtures = join(repoRoot, 'test/example-fixtures');
  const retired = new Set();
  for (const name of await readdir(fixtures)) {
    if (!name.endsWith('.json')) continue;
    for (const file of exampleAssets(JSON.parse(await readFile(join(fixtures, name))))) {
      retired.add(file.url);
      retired.add(file.sha256);
    }
  }
  const { apps } = await loadAppsRegistry();
  for (const app of apps) {
    for (const file of exampleAssets(await loadAppExamples(app))) {
      assert.ok(!retired.has(file.url) && !retired.has(file.sha256), app.id + '/' + file.name);
    }
  }
  const { assets } = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json')));
  for (const [url, entry] of Object.entries(assets)) {
    assert.ok(!retired.has(url) && !retired.has(entry.sha256), url);
  }
});

test('menus cannot include simulations and upload-only fixtures stay out of public bundles', async () => {
  const { apps } = await loadAppsRegistry();
  const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json')));
  const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json')));
  for (const app of apps) {
    const examples = await loadAppExamples(app);
    if (examples.length) {
      assert.ok(examples.every(item => !/\b(?:synthetic|simulated|simulation)\b/i.test(item.id + ' ' + item.label)), app.id);
    }
  }
  for (const [id, reason] of Object.entries(uploadOnly)) {
    assert.ok(reason.trim().length > 20, id);
    const app = apps.find(app => app.id === id);
    assert.ok(app, id);
    assert.deepEqual(await loadAppExamples(app), [], id);
    assert.ok(!sources.apps[id].some(file => file.kind === 'example'), id);
    assert.ok(!lock.apps[id].some(url => lock.assets[url].kind === 'example'), id);
    const fixtures = JSON.parse(await readFile(join(repoRoot, 'test/example-fixtures', id + '.json')));
    const files = exampleAssets(fixtures);
    assert.ok(files.length, id);
    for (const file of files) {
      assert.match(file.url, /\/resolve\/[a-f0-9]{40}\//, id);
      assert.match(file.sha256, /^[a-f0-9]{64}$/, id);
      assert.ok(file.bytes > 0, id);
      assert.ok(!lock.apps[id].includes(file.url), id);
    }
  }
});

test('an upload-only app still requires its manifest, CI coverage and removal of stale exceptions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'upload-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Verify empty manifest rejection when no upload-only exception applies.
  const regularApp = { id: 'plasmid-verify', ci: { browser_test: true } };
  const regularDir = join(root, 'apps', regularApp.id);
  await mkdir(regularDir, { recursive: true });
  await writeFile(join(regularDir, 'examples.json'), '[]');
  await assert.rejects(loadAppExamples(regularApp, root), /at least one/);
  // Exercise upload-only contract rules via an injected exception map even when registry/upload-only.json is empty.
  const id = Object.keys(uploadOnly)[0] ?? 'upload-only-contract-probe';
  const uploadOnlyMap = { [id]: { reason: 'contract test probe' } };
  const app = { id, ci: { browser_test: true } };
  const dir = join(root, 'apps', id);
  await mkdir(dir, { recursive: true });
  await assert.rejects(loadAppExamples(app, root, { uploadOnlyMap }), /provide examples.json/);
  await writeFile(join(dir, 'examples.json'), '[]');
  await assert.rejects(loadAppExamples({ ...app, ci: {} }, root, { uploadOnlyMap }), /enable ci.browser_test/);
  assert.deepEqual(await loadAppExamples(app, root, { uploadOnlyMap }), []);
  await writeFile(join(dir, 'examples.json'), JSON.stringify([example]));
  await assert.rejects(loadAppExamples(app, root, { uploadOnlyMap }), /remove the upload-only entry/);
});
