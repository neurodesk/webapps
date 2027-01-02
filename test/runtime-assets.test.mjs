import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, readFile, readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import test from 'node:test';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';

const dist = join(repoRoot, 'dist');

test('one content-addressed workspace stylesheet precedes local CSS in the composite', async () => {
  const links = async app => {
    const html = await readFile(join(dist, app, 'index.html'), 'utf8');
    return [...html.matchAll(/<link\b[^>]*\bhref="([^"]+\.css)"/g)]
      .map(match => match[1]).filter(href => !href.endsWith('/app-theme.css'));
  };
  const [shared] = await links('omop-cohort-builder');
  const match = shared.match(/^\.\.\/_runtime\/styles\/([a-f0-9]{64})\/shared\.css$/);
  assert.ok(match, shared);
  const css = await readFile(join(dist, 'omop-cohort-builder', shared), 'utf8');
  assert.equal(createHash('sha256').update(css).digest('hex'), match[1]);
  assert.match(css, /\.nd-imaging-workspace/);
  assert.equal((await links('dicomview'))[0], shared, 'Vite 5 and 6 share the workspace stylesheet');
  const [workspace, local] = await links('bone-level');
  assert.equal(workspace, shared);
  assert.match(local, /\/assets\/[^/]+\.css$/);
  const localCss = await readFile(join(dist, 'bone-level', 'assets', local.split('/').at(-1)), 'utf8');
  assert.match(localCss, /\.bone-level-canvas/);
  assert.doesNotMatch(localCss, /\.nd-imaging-workspace/);
});

test('n4 and sdc share one N4 binary while each keeps its pthread module', async () => {
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const family = manifest.families.find(({ id }) => id === 'n4-wasm');
  assert.equal(family?.deduplicate, true);
  const checksum = createHash('sha256').update(await readFile(join(repoRoot, 'packages/n4/wasm/n4-bias.wasm'))).digest('hex');
  assert.equal(family.files[0].sha256, checksum, 'rebuild of packages/n4 must update the n4-wasm pin');
  const runtime = `_runtime/${family.target}/n4-bias.wasm`;
  assert.equal(createHash('sha256').update(await readFile(join(dist, runtime))).digest('hex'), checksum);
  for (const app of ['n4', 'phantomkit', 'sdc']) {
    await assert.rejects(access(join(dist, app, 'n4/n4-bias.wasm')), { code: 'ENOENT' }, `${app}: app copy remains`);
    const glue = await readFile(join(dist, app, 'n4/n4-bias.mjs'), 'utf8');
    assert.ok(glue.includes(`new URL("../../${runtime}",import.meta.url)`), `${app}: the module must load the shared binary`);
  }
});

test('sdc stages only the MindGrab CPU modules it runs', async () => {
  const files = await readdir(join(dist, 'sdc', 'mindgrab'));
  assert.deepEqual(files.filter(name => name.startsWith('brainchop-')).sort(), ['brainchop-mindgrab.js', 'brainchop-mindgrab.wasm']);
});

for (const { familyId, packageName, pinName, consumers } of [
  { familyId: 'hmc-registration-wasm', packageName: 'hmc-registration', pinName: 'HMC_REGISTRATION_WASM_SHA256', consumers: ['bison', 'hmc'] },
  { familyId: 'ants-denoise-wasm', packageName: 'ants-denoise', pinName: 'DENOISE_WASM_SHA256', consumers: ['bison', 'ants-denoise'] },
]) {
  test(`${consumers.join(' and ')} share the pinned ${packageName} binary while worker modules remain local`, async () => {
    const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
    const family = manifest.families.find(({ id }) => id === familyId);
    const pin = await import(`../packages/${packageName}/src/pin.js`);
    const checksum = pin[pinName];
    assert.equal(family?.deduplicate, true);
    assert.equal(family.files.length, 1);
    assert.equal(family.files[0].sha256, checksum);
    const runtime = `_runtime/${family.target}/${family.files[0].name}`;
    assert.equal(createHash('sha256').update(await readFile(join(dist, runtime))).digest('hex'), checksum);
    for (const app of consumers) {
      const files = await readdir(join(dist, app), { recursive: true });
      const binaryName = new RegExp(`^${packageName}(?:-[\\w-]{8})?\\.wasm$`);
      const moduleName = new RegExp(`^${packageName}(?:-[\\w-]{8})?\\.mjs$`);
      assert.ok(!files.some(file => binaryName.test(file.split('/').at(-1))), `${app}: app copy remains`);
      assert.ok(files.some(file => moduleName.test(file.split('/').at(-1))), `${app}: pthread module must remain app-local`);
      const modules = files.filter(file => /\.(?:m?js)$/.test(file));
      const references = [];
      for (const module of modules) {
        const source = await readFile(join(dist, app, module), 'utf8');
        if (source.includes(runtime)) references.push(module);
      }
      assert.ok(references.some(file => /worker.*\.js$/.test(file)), `${app}: local worker must reference the shared binary`);
    }
  });
}

test('composite site contains one checksum-verified runtime store', async () => {
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets', 'manifest.json'), 'utf8'));
  for (const family of manifest.families) {
    for (const file of family.files) {
      const bytes = await readFile(join(dist, '_runtime', family.target, file.name));
      assert.equal(
        createHash('sha256').update(bytes).digest('hex'),
        file.sha256,
        `${family.target}/${file.name} differs from its pinned checksum`,
      );
    }
  }
});

test('only declared app-scoped runtime families remain in composite app copies', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets', 'manifest.json'), 'utf8'));
  for (const app of registry.apps) {
    const appDist = join(dist, app.path);
    const ortFamily = manifest.families.find(family => app.app_scoped_runtime_families.includes(family.id) && family.files.some(file => file.name === 'ort.webgpu.bundle.min.mjs'));
    const ortHashes = new Map((ortFamily?.files ?? []).map(file => [file.name, file.sha256]));
    await assert.rejects(access(join(appDist, 'nifti-js')));
    await assert.rejects(access(join(appDist, 'vendor', 'webapp-components')));
    try {
      const wasm = await readdir(join(appDist, 'wasm'));
      const ortFiles = wasm.filter((name) => name.startsWith('ort')).sort();
      if (ortFamily) {
        // The shared 1.21 family also catalogs alternative loaders that not every app ships.
        const requiredFiles = ortFamily.id === 'ort-web'
          ? ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm', 'ort.webgpu.bundle.min.mjs']
          : ortFamily.files.map(({ name }) => name);
        for (const name of requiredFiles) {
          assert.ok(ortFiles.includes(name), `${app.id}: missing ${name}`);
        }
        const standaloneWasm = await readdir(join(repoRoot, 'apps', app.id, 'dist', 'wasm'));
        const expectedFiles = standaloneWasm.filter(name => name.startsWith('ort')).sort();
        assert.ok(expectedFiles.length > 0, `${app.id}: standalone ORT files are missing`);
        assert.deepEqual(ortFiles, expectedFiles, `${app.id}: composite must preserve its standalone ORT files`);
        for (const name of ortFiles) {
          assert.ok(ortHashes.has(name), `${app.id}: unpinned ORT file ${name}`);
          const bytes = await readFile(join(appDist, 'wasm', name));
          assert.equal(createHash('sha256').update(bytes).digest('hex'), ortHashes.get(name), `${app.id}: scoped ${name} checksum`);
        }
      } else {
        assert.deepEqual(ortFiles, [], `${app.id} retains app-local ORT files`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' || ortFamily) throw error;
    }
  }
});

test('composite references shared runtimes from the root store', async () => {
  const registry = await loadAppsRegistry();
  let workers = 0;
  for (const app of registry.apps) {
    let source;
    try {
      source = await readFile(join(dist, app.path, 'js', 'inference-worker.js'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    workers += 1;
    assert.match(source, /_runtime\/(?:ort-web|webapp-components)\//, `${app.id} worker does not use shared runtime`);
    if (app.app_scoped_runtime_families.some(id => id === 'ort-web' || id.startsWith('ort-web-'))) {
      assert.match(source, /\.\.\/wasm\/ort\.webgpu\.bundle\.min\.mjs/);
      assert.doesNotMatch(source, /_runtime\/ort-web/);
    }
  }
  assert.ok(workers >= 5, `expected at least five composite inference workers, found ${workers}`);
});


test('MindGrab binaries are shared per release while each app keeps its model modules', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const families = manifest.families.filter(family => family.id.startsWith('mindgrab-wasm-'));
  assert.ok(families.length >= 1, 'expected a shared MindGrab family per release');
  const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
  for (const family of families) {
    assert.equal(family.target, `mindgrab/${family.version}`, `${family.id}: one release per directory, so two releases never share a file name`);
    assert.equal(family.match_by, 'sha256');
    const pkgName = family.package ?? '@brainchop/mindgrab';
    const release = join(repoRoot, 'node_modules/.pnpm', `${pkgName.replace('/', '+')}@${family.version}`, 'node_modules', pkgName, 'dist');
    for (const file of family.files) {
      const shared = `_runtime/${family.target}/${file.name}`;
      assert.equal(await digest(join(release, file.name)), file.sha256, `${family.id}/${file.name}: not the binary of ${pkgName} ${family.version}`);
      assert.equal(await digest(join(dist, shared)), file.sha256, shared);
      const consumers = file.consumers ?? family.consumers;
      assert.ok(consumers?.length > 1, `${family.id}/${file.name}: a shared binary lists the apps that load it`);
      const moduleName = file.name.replace(/\.wasm$/, '.js');
      for (const id of consumers) {
        const app = registry.apps.find(candidate => candidate.id === id);
        assert.ok(app, `${family.id}: unknown consumer ${id}`);
        const directory = join(dist, app.path);
        const modules = [];
        for (const path of await readdir(directory, { recursive: true })) {
          if (path.endsWith('.wasm')) assert.notEqual(await digest(join(directory, path)), file.sha256, `${id}/${path}: a copy of ${shared} stayed in the app`);
          if (path.split(sep).at(-1) === moduleName) modules.push(path);
        }
        assert.equal(modules.length, 1, `${id}: expected one staged ${moduleName}`);
        const source = await readFile(join(directory, modules[0]), 'utf8');
        const binaries = [...source.matchAll(/new URL\("([^"]+\.wasm)",import\.meta\.url\)/g)].map(match => match[1]);
        assert.equal(binaries.length, 1, `${id}/${modules[0]}: one static binary URL`);
        assert.equal(new URL(binaries[0], `https://site.invalid/${app.path}/${modules[0].split(sep).join('/')}`).pathname, `/${shared}`);
        if (!/-(?:gpu|gl)\.wasm$/.test(file.name)) {
          assert.match(source, new RegExp(`new Worker\\(new URL\\("${moduleName.replaceAll('.', '\\.')}",import\\.meta\\.url\\)`), `${id}/${modules[0]}: the pthread workers must start from the app's own module`);
        }
      }
    }
  }
});

test('threaded modules stay in app scope and shared ORT references name only the pinned binary', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const binary = manifest.families.find(family => family.id === 'ort-web-asyncify-wasm');
  assert.equal(binary.deduplicate, true);
  assert.equal(binary.files.length, 1);
  assert.equal(binary.files[0].name, 'ort-wasm-simd-threaded.asyncify-CsxMlmQ8.wasm');
  const sharedBinary = `_runtime/${binary.target}/${binary.files[0].name}`;
  const escapedBinary = sharedBinary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactBinaryReference = new RegExp(`${escapedBinary}(?=['"\x60])`, 'g');
  for (const app of registry.apps) {
    const directory = join(dist, app.path);
    for (const file of await readdir(directory, { recursive: true })) {
      if (!/\.(?:html|m?js)$/.test(file)) continue;
      const source = await readFile(join(directory, file), 'utf8');
      assert.doesNotMatch(source.replace(exactBinaryReference, 'verified-shared-binary'),
        /_runtime\/(?:ort-web|mindgrab-cpu|dcm2niix)\//,
        `${app.id}/${file}: threaded module escapes the app service-worker scope`);
    }
  }
});

test('composite JPEG DICOM workers use one pinned WASM without moving the workers', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  // One family per pinned dcm2niix version; each app's copy loads the family with its bytes.
  const families = manifest.families.filter(family => family.files.some(file => file.name === 'dcm2niix.jpeg.wasm'));
  assert.ok(families.some(family => family.id === 'dcm2niix-jpeg'));
  for (const family of families) {
    assert.ok(family.deduplicate, `${family.id}: JPEG DICOM WASM must declare physical deduplication`);
    const runtime = join(dist, '_runtime', family.target, family.files[0].name);
    assert.equal(createHash('sha256').update(await readFile(runtime)).digest('hex'), family.files[0].sha256);
  }
  let consumers = 0;
  for (const app of registry.apps) {
    const standalone = await readdir(join(repoRoot, 'apps', app.id, 'dist'), { recursive: true });
    const copies = standalone.filter(file => /(?:^|\/)dcm2niix\.jpeg[^/]*\.wasm$/.test(file));
    if (!copies.length) continue;
    const digest = createHash('sha256').update(await readFile(join(repoRoot, 'apps', app.id, 'dist', copies[0]))).digest('hex');
    const family = families.find(candidate => candidate.files[0].sha256 === digest);
    assert.ok(family, `${app.id}: its JPEG WASM matches no pinned runtime family`);
    if (family.id === 'dcm2niix-jpeg') consumers++;
    for (const copy of copies) await assert.rejects(access(join(dist, app.path, copy)), { code: 'ENOENT' });
    const workers = standalone.filter(file => /(?:^|\/)worker\.jpeg[^/]*\.js$/.test(file));
    assert.ok(workers.length, `${app.id}: JPEG worker must remain app-local`);
    // A bundled worker inlines the Emscripten glue; a static app keeps it beside the worker.
    const modules = standalone.filter(file => /(?:^|\/)(?:worker|dcm2niix)\.jpeg[^/]*\.js$/.test(file));
    const sources = await Promise.all(modules.map(file => readFile(join(dist, app.path, file), 'utf8')));
    assert.ok(sources.some(source => source.includes(`_runtime/${family.target}/dcm2niix.jpeg.wasm`)),
      `${app.id}: JPEG worker must load the shared WASM`);
  }
  assert.ok(consumers > 1, 'multiple app consumers must share the JPEG runtime');
});

test('composite apps import one nv-mcp browser client from the shared store', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const components = JSON.parse(await readFile(join(repoRoot, 'packages/components/package.json'), 'utf8'));
  const family = manifest.families.find(family => family.id === 'nv-mcp');
  assert.ok(family?.deduplicate, 'the nv-mcp client must declare physical deduplication');
  assert.equal(family.target, `nv-mcp/${components.devDependencies['@niivue/nv-mcp']}`,
    'the shared path must name the nv-mcp version the components bundle');
  const runtimePath = `_runtime/${family.target}/${family.files[0].name}`;
  let consumers = 0;
  for (const app of registry.apps) {
    const standalone = await readdir(join(repoRoot, 'apps', app.id, 'dist'), { recursive: true });
    const copies = standalone.filter(file => /(?:^|\/)nv-mcp-[\w-]{8}\.js$/.test(file));
    if (!copies.length) continue;
    consumers++;
    for (const copy of copies) await assert.rejects(access(join(dist, app.path, copy)), { code: 'ENOENT' }, `${app.id}/${copy} must not stay in the app`);
    let imports = 0;
    const composite = await readdir(join(dist, app.path), { recursive: true });
    for (const file of composite.filter(file => file.endsWith('.js'))) {
      const source = await readFile(join(dist, app.path, file), 'utf8');
      for (const [, reference] of source.matchAll(/import\("([^"]*nv-mcp[^"]*\.js)"\)/g)) {
        imports++;
        for (const base of ['https://example.test/', 'https://example.test/webapps/']) {
          assert.equal(new URL(reference, new URL(`${app.path}/${file}`, base)).href, new URL(runtimePath, base).href,
            `${app.id}/${file} must import the shared nv-mcp client`);
        }
      }
    }
    assert.ok(imports, `${app.id}: no module imports the shared nv-mcp client`);
  }
  assert.ok(consumers > 1, 'multiple app consumers must share the nv-mcp client');
});


test('brain extraction ships its compact shared BET kernel without a second QSM runtime', async () => {
  const directory = join(dist, 'brain-extraction', 'bet');
  assert.deepEqual((await readdir(directory, { recursive: true })).sort(), ['LICENSE', 'bet.wasm']);
  const binary = await readFile(join(directory, 'bet.wasm'));
  assert.deepEqual(binary, await readFile(join(repoRoot, 'packages/brain-extraction/wasm/bet.wasm')));
  assert.ok(binary.length < 128 * 1024, 'BET must ship the compact kernel, not the full QSM pipeline');
  await access(join(dist, 'qsmbly/wasm/qsm_wasm.js'));
  await access(join(dist, 'qsmbly/wasm/qsm_wasm_bg.wasm'));
  await access(join(dist, 'qsmbly/wasm/snippets/rayon-base/workerHelpers.js'));
});

test('composite apps load one NiiVue UMD script from the shared store', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const family = manifest.families.find(family => family.id === 'niivue-umd');
  assert.ok(family?.deduplicate, 'the NiiVue UMD script must declare physical deduplication');
  assert.equal(family.target, `niivue/${family.version}`, 'the shared path must name the NiiVue version');
  const [{ name, sha256 }] = family.files;
  const runtimePath = `_runtime/${family.target}/${name}`;
  let consumers = 0;
  for (const app of registry.apps) {
    const standalone = join(repoRoot, 'apps', app.id, 'dist');
    const copies = [];
    for (const file of (await readdir(standalone, { recursive: true })).filter(file => file.endsWith('.js'))) {
      const bytes = await readFile(join(standalone, file));
      if (createHash('sha256').update(bytes).digest('hex') === sha256) copies.push(file);
    }
    if (!copies.length) continue;
    consumers++;
    for (const copy of copies) await assert.rejects(access(join(dist, app.path, copy)), { code: 'ENOENT' }, `${app.id}/${copy} must not stay in the app`);
    const page = await readFile(join(dist, app.path, 'index.html'), 'utf8');
    const scripts = [...page.matchAll(/<script\b[^>]*\bsrc="([^"]*niivue\.umd\.js)"/g)].map(match => match[1]);
    assert.equal(scripts.length, 1, `${app.id}: the page must load NiiVue with one script tag`);
    // A site is served at its host root and, for a project page, below a path.
    for (const base of ['https://example.test/', 'https://example.test/webapps/']) {
      assert.equal(new URL(scripts[0], new URL(`${app.path}/`, base)).href, new URL(runtimePath, base).href,
        `${app.id} must load the shared NiiVue script`);
    }
  }
  assert.ok(consumers > 1, 'multiple app consumers must share the NiiVue UMD script');
});

test('ants and syncro share the registration binary while each keeps its pthread module', async () => {
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const family = manifest.families.find(({ id }) => id === 'syncro-registration-wasm');
  assert.equal(family?.deduplicate, true);
  const checksum = createHash('sha256').update(await readFile(join(repoRoot, 'packages/registration/wasm/syncro-registration.wasm'))).digest('hex');
  assert.equal(family.files[0].sha256, checksum, 'rebuild of packages/registration must update the syncro-registration-wasm pin');
  const runtime = `_runtime/${family.target}/syncro-registration.wasm`;
  assert.equal(createHash('sha256').update(await readFile(join(dist, runtime))).digest('hex'), checksum);
  for (const app of family.consumers) {
    await assert.rejects(access(join(dist, app, 'registration/syncro-registration.wasm')), { code: 'ENOENT' }, `${app}: app copy remains`);
    const glue = await readFile(join(dist, app, 'registration/syncro-registration.mjs'), 'utf8');
    assert.ok(glue.includes(`new URL("../../${runtime}",import.meta.url)`), `${app}: the module must load the shared binary`);
    assert.ok(glue.includes('new URL("syncro-registration.mjs",import.meta.url)'), `${app}: pthread workers must start from the app's own module`);
  }
});

test('every content-matched family names the apps that share it', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const known = new Set(registry.apps.map(app => app.id));
  for (const family of manifest.families.filter(family => family.deduplicate)) {
    // Matching by content skips unknown bytes; only a consumer list turns an app's move to another build into a failure.
    // A file used by fewer apps than its family lists its own consumers.
    for (const file of family.files) {
      const consumers = file.consumers ?? family.consumers;
      if (family.match_by === 'sha256') assert.ok(consumers?.length > 1, `${family.id}/${file.name}: list the apps that share it under consumers`);
      for (const id of consumers ?? []) assert.ok(known.has(id), `${family.id}/${file.name}: unknown consumer ${id}`);
      assert.equal(new Set(consumers).size, consumers?.length ?? 0, `${family.id}/${file.name}: duplicate consumer`);
    }
    const named = family.files.every(file => family.target.includes(family.version) || family.target.includes(file.sha256.slice(0, 8)));
    assert.ok(named, `${family.id}: the target must carry the version or a hash prefix, or a rebuild replaces bytes a cached worker still requests`);
  }
});

test('apps on the same niimath build load one binary from the shared store', async () => {
  const registry = await loadAppsRegistry();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const families = manifest.families.filter(({ id }) => id.startsWith('niimath-wasm-'));
  assert.equal(families.length, 3);
  for (const family of families) {
    assert.equal(family.deduplicate, true, family.id);
    assert.equal(family.match_by, 'sha256', `${family.id}: Vite names differ between apps, so the checksum identifies the build`);
    const [{ name, sha256 }] = family.files;
    const runtimePath = `_runtime/${family.target}/${name}`;
    const sharing = [];
    for (const app of registry.apps) {
      const standalone = join(repoRoot, 'apps', app.id, 'dist');
      const copies = [];
      for (const file of (await readdir(standalone, { recursive: true })).filter(file => file.endsWith('.wasm'))) {
        const bytes = await readFile(join(standalone, file));
        if (createHash('sha256').update(bytes).digest('hex') === sha256) copies.push(file);
      }
      if (!copies.length) {
        assert.ok(!family.consumers.includes(app.id), `${app.id}: declared consumer of ${family.id} builds no ${name} with sha256 ${sha256}`);
        continue;
      }
      sharing.push(app.id);
      for (const copy of copies) await assert.rejects(access(join(dist, app.path, copy)), { code: 'ENOENT' }, `${app.id}/${copy} must not stay in the app`);
      const modules = (await readdir(join(dist, app.path), { recursive: true })).filter(file => /\.m?js$/.test(file));
      const loaders = [];
      for (const module of modules) {
        const source = await readFile(join(dist, app.path, module), 'utf8');
        for (const [, reference] of source.matchAll(/new URL\("([^"]*niimath\.wasm)",import\.meta\.url\)/g)) {
          // A site is served at its host root and, for a project page, below a path.
          for (const base of ['https://example.test/', 'https://example.test/webapps/']) {
            assert.equal(new URL(reference, new URL(`${app.path}/${module}`, base)).href, new URL(runtimePath, base).href,
              `${app.id}/${module} must load the shared niimath binary`);
          }
          loaders.push(module);
        }
      }
      assert.ok(loaders.length > 0, `${app.id}: no module loads ${runtimePath}`);
    }
    assert.deepEqual(sharing.sort(), [...family.consumers].sort(), `${family.id}: the apps sharing the binary must be its consumers`);
  }
});
