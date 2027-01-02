import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import sourceParser from '@neurodesk/code-quality';
import { changedManifests, createAppPlan } from '../scripts/lib/app-plan.mjs';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { moduleClosure } from '../scripts/lib/module-closure.mjs';
import {
  isScopedDeclaration,
  LISTED_READS,
  RUNTIME_SUPPORT_LISTED_READS,
  RUNTIME_SUPPORT_PACKAGE,
  SHARED_MODULE_PACKAGE,
  SHARED_MODULE_PACKAGES,
  sharedModuleUsers,
} from '../scripts/lib/shared-module-users.mjs';
import { COMPUTE_SHELL_COMPONENTS, SHELL_COMPONENTS, SHELL_ENTRIES } from '../scripts/lib/standalone.mjs';
import { loadConservativeWorkspaceGraph } from '../scripts/lib/workspace-graph.mjs';

const SHARED = 'packages/shared';

// A repository with one shared package and the users `files` describes; every
// user gets a graph edge to the package, as a workspace dependency gives it.
async function fixture(t, files, users, listed = []) {
  const root = await mkdtemp(join(tmpdir(), 'shared-module-users-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const all = {
    [`${SHARED}/package.json`]: JSON.stringify({
      name: '@scope/shared',
      exports: { '.': './src/index.js', './tiff': { types: './src/tiff-api.d.ts', default: './src/tiff.js' }, './fft': './src/fft.js', './lut': './src/lut.json', './base.css': './src/base.css' },
    }),
    [`${SHARED}/src/index.js`]: "export * from './fft.js';\n",
    [`${SHARED}/src/tiff.js`]: "import { strips } from './strips.js';\nexport const read = strips;\n",
    [`${SHARED}/src/strips.js`]: 'export const strips = 1;\n',
    [`${SHARED}/src/tiff-api.d.ts`]: 'export const read: number;\n',
    [`${SHARED}/src/fft.js`]: "export const fft = new URL('./lut.json', import.meta.url);\n",
    [`${SHARED}/src/lut.json`]: '{}\n',
    [`${SHARED}/src/base.css`]: 'body {}\n',
    [`${SHARED}/src/extra/one.js`]: 'export const one = 1;\n',
    [`${SHARED}/test/fixtures/a.tif`]: '',
    // moduleClosure lists the workspace packages of both trees.
    'exes/.keep': '',
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const graph = { edges: new Map([[SHARED, new Set()], ...users.map((user) => [user, new Set([SHARED])])]) };
  const usersOf = sharedModuleUsers(root, graph, SHARED, listed);
  return { usersOf: (path, manifest) => usersOf(`${SHARED}/${path}`, manifest) };
}

test('a module reaches the users whose imports load it, through the package and through each other', async (t) => {
  const repo = await fixture(t, {
    'apps/stack/package.json': JSON.stringify({ dependencies: { '@scope/shared': 'workspace:*' } }),
    'apps/stack/src/main.js': "import { read } from '@scope/shared/tiff';\n",
    'apps/spectrum/package.json': JSON.stringify({ dependencies: { '@scope/shared': 'workspace:*' } }),
    'apps/spectrum/src/main.js': "const { fft } = await import('@scope/shared');\n",
    'apps/idle/package.json': JSON.stringify({ dependencies: { '@scope/shared': 'workspace:*' } }),
    'apps/idle/src/main.js': 'export {};\n',
  }, ['apps/stack', 'apps/spectrum', 'apps/idle']);
  assert.deepEqual(repo.usersOf('src/tiff.js'), ['apps/stack']);
  // strips.js is loaded only through tiff.js.
  assert.deepEqual(repo.usersOf('src/strips.js'), ['apps/stack']);
  assert.deepEqual(repo.usersOf('src/fft.js'), ['apps/spectrum']);
  // A file read through new URL(..., import.meta.url) is loaded with its module.
  assert.deepEqual(repo.usersOf('src/lut.json'), ['apps/spectrum']);
  // A dependency declaration alone loads nothing.
  assert.deepEqual(repo.usersOf('src/extra/one.js'), []);
});

test('TypeScript imports follow emitted extensions and directory indexes, including deleted sources', async (t) => {
  const repo = await fixture(t, {
    'apps/stack/src/main.ts': "import '@scope/shared/tiff';\n",
    'apps/other/src/main.js': "import '@scope/shared/fft';\n",
    [`${SHARED}/src/tiff.js`]: "export * from './reader';\n",
    [`${SHARED}/src/reader/index.ts`]: "export * from './decode.js';\n",
    [`${SHARED}/src/reader/decode.ts`]: "import './view.js';\n",
    [`${SHARED}/src/reader/view.tsx`]: "import './missing.js';\n",
  }, ['apps/stack', 'apps/other']);
  for (const file of ['index.ts', 'decode.ts', 'missing.ts']) {
    assert.deepEqual(repo.usersOf(`src/reader/${file}`), ['apps/stack'], file);
  }
});

test('module-scoped declarations follow AST imports, bridges, and syntax edge cases without widening runtime selection', async (t) => {
  const repo = await fixture(t, {
    [`${SHARED}/package.json`]: JSON.stringify({
      name: '@scope/shared',
      exports: {
        '.': './src/index.js',
        './tiff': { types: './src/tiff-api.d.ts', default: './src/tiff.js' },
        './fft': './src/fft.js',
        './node-cond': { node: './src/node-only.js', default: './src/browser-default.js' },
      },
    }),
    [`${SHARED}/src/node-only.js`]: 'export const n = 1;\n',
    [`${SHARED}/src/browser-default.js`]: 'export const b = 1;\n',
    'apps/stack/src/main.ts': "import { read } from '@scope/shared/tiff';\n",
    'apps/spectrum/src/main.ts': "import '@scope/shared/fft';\nimport '@scope/shared/node-cond';\n",
    [`${SHARED}/src/tiff-api.d.ts`]: [
      "import type { // the caller's type",
      "  Helper",
      "} from './types';",
      "import req = require('./req-dep.js');",
      '/// <reference path="./ref-dep.d.ts" />',
      "export{Compact}from'./compact.js';",
      "export*from'./star.js';",
      "export { Aliased as 'aliased-name' } from './aliased.js';",
      "export type WithAttr = import('./with-attr.js', { with: { type: 'json' } }).WithAttr;",
      "export type Bridged = import('./bridge.ts').Bridged;",
      "export type Dual = import('./dual').Dual;",
      "export type JsBridge = import('./js-bridge.js').JsBridge;",
      'export { Helper, req };',
      'export const read: number;',
    ].join('\n'),
    [`${SHARED}/src/types.d.ts`]: "export type Helper = import('./fft.js').FftKind;\n",
    [`${SHARED}/src/req-dep.d.ts`]: 'export const reqVal: number;\n',
    [`${SHARED}/src/ref-dep.d.ts`]: 'export interface RefDep { id: string }\n',
    [`${SHARED}/src/compact.d.ts`]: 'export type Compact = number;\n',
    [`${SHARED}/src/star.d.ts`]: 'export type Star = number;\n',
    [`${SHARED}/src/aliased.d.ts`]: 'export type Aliased = number;\n',
    [`${SHARED}/src/with-attr.d.ts`]: 'export type WithAttr = number;\n',
    [`${SHARED}/src/bridge.ts`]: "import type { Target } from './target.js';\nexport type Bridged = Target;\n",
    [`${SHARED}/src/target.d.ts`]: 'export type Target = string;\n',
    [`${SHARED}/src/dual.ts`]: "export type { DualLeaf } from './dual-leaf.js';\nexport type Dual = number;\n",
    [`${SHARED}/src/dual.d.ts`]: 'export type Dual = number;\n',
    [`${SHARED}/src/dual-leaf.d.ts`]: 'export type DualLeaf = string;\n',
    [`${SHARED}/src/js-bridge.js`]: "export * from './js-bridge-leaf.js';\n",
    [`${SHARED}/src/js-bridge-leaf.d.ts`]: 'export type JsBridge = boolean;\n',
    [`${SHARED}/src/fft.d.ts`]: 'export type FftKind = string;\n',
    [`${SHARED}/src/strips.d.ts`]: 'export declare const strips: number;\n',
  }, ['apps/stack', 'apps/spectrum']);
  // Every declaration reached through AST imports, require, reference path, TS bridge,
  // dual .ts/.d.ts, and allowJs .js bridge selects stack (without widening runtime .js).
  for (const dts of [
    'src/types.d.ts',
    'src/req-dep.d.ts',
    'src/ref-dep.d.ts',
    'src/compact.d.ts',
    'src/star.d.ts',
    'src/aliased.d.ts',
    'src/with-attr.d.ts',
    'src/target.d.ts',
    'src/dual.d.ts',
    'src/dual-leaf.d.ts',
    'src/js-bridge-leaf.d.ts',
    'src/strips.d.ts',
  ]) {
    assert.deepEqual(repo.usersOf(dts), ['apps/stack'], dts);
  }
  assert.deepEqual(repo.usersOf('src/fft.d.ts'), ['apps/stack', 'apps/spectrum']);
  // Runtime fft.js and js-bridge.js are never widened by declaration-only imports.
  assert.deepEqual(repo.usersOf('src/fft.js'), ['apps/spectrum']);
  assert.deepEqual(repo.usersOf('src/js-bridge.js'), []);
  // Export condition `default` (browser bundle) is not shadowed by `node`.
  assert.deepEqual(repo.usersOf('src/browser-default.js'), ['apps/spectrum']);
  // Removing ambient declarations between base and head fails closed to whole-package.
  assert.equal(repo.usersOf('src/types.d.ts', { before: 'declare const GLOBAL_X: number;\n', after: 'export {};\n' }), null);
  assert.equal(repo.usersOf('src/types.d.ts', { before: 'export {};\ndeclare global { interface Window { x?: number } }\n', after: 'export {};\n' }), null);
  assert.equal(repo.usersOf('src/types.d.ts', { unreadable: true }), null);
  // Adding a brand-new module-scoped declaration (absent at base) narrows cleanly.
  assert.deepEqual(repo.usersOf('src/types.d.ts', { before: null, after: 'export type Helper = string;\n' }), ['apps/stack']);
});

test('ambient, indented triple-slash, export=, opaque intermediate, or deleted declarations fail closed', async (t) => {
  const repo = await fixture(t, {
    [`${SHARED}/package.json`]: JSON.stringify({
      name: '@scope/shared',
      exports: {
        '.': './src/index.js',
        './tiff': { types: './src/tiff-api.d.ts', default: './src/tiff.js' },
        './opaque': { types: './src/opaque-entry.d.ts', default: './src/fft.js' },
      },
    }),
    'apps/stack/src/main.ts': "import { read } from '@scope/shared/tiff';\n",
    'apps/opaque-user/src/main.ts': "import '@scope/shared/opaque';\n",
    [`${SHARED}/src/opaque-entry.d.ts`]: '  /// <reference types="node" />\nexport const x: number;\n',
    [`${SHARED}/src/ambient.d.ts`]: 'declare const GLOBAL_X: number;\n',
    [`${SHARED}/src/global-aug.d.ts`]: 'export {};\ndeclare global { interface Window { nd?: boolean } }\n',
    [`${SHARED}/src/module-aug.d.ts`]: "export {};\ndeclare module 'other' { export const x: number; }\n",
    [`${SHARED}/src/triple-slash.d.ts`]: '/// <reference types="node" />\nexport const a: number;\n',
    [`${SHARED}/src/triple-slash-space.d.ts`]: '  /// <reference types="node" />\nexport const a: number;\n',
    [`${SHARED}/src/triple-slash-tab.d.ts`]: '\t/// <reference types="node" />\nexport const a: number;\n',
    [`${SHARED}/src/triple-slash-bom.d.ts`]: '\uFEFF/// <reference types="node" />\nexport const a: number;\n',
    [`${SHARED}/src/triple-slash-block.d.ts`]: '/* comment */ /// <reference types="node" />\nexport const a: number;\n',
    [`${SHARED}/src/import-equals.d.ts`]: "import x = require('node:fs');\nexport type X = typeof x;\n",
    [`${SHARED}/src/export-assign.d.ts`]: "import type { A } from './strips.js';\nexport = A;\n",
    [`${SHARED}/src/umd-ns.d.ts`]: 'export const a: number;\nexport as namespace SharedLib;\n',
    [`${SHARED}/src/broken.d.ts`]: 'export interface {{{ broken\n',
  }, ['apps/stack', 'apps/opaque-user']);
  // An intermediate declaration with an opaque triple-slash directive marks its user WHOLE.
  assert.deepEqual(repo.usersOf('src/tiff-api.d.ts'), ['apps/stack', 'apps/opaque-user']);
  for (const path of [
    'src/ambient.d.ts',
    'src/global-aug.d.ts',
    'src/module-aug.d.ts',
    'src/triple-slash.d.ts',
    'src/triple-slash-space.d.ts',
    'src/triple-slash-tab.d.ts',
    'src/triple-slash-bom.d.ts',
    'src/triple-slash-block.d.ts',
    'src/import-equals.d.ts',
    'src/export-assign.d.ts',
    'src/umd-ns.d.ts',
    'src/broken.d.ts',
    'src/deleted.d.ts',
    'src/package.json',
    'src/extra/package.json',
    'src/extra/tsconfig.json',
    'src/extra/tsconfig.build.json',
    'src/base.css',
    'package.json',
    'test/fixtures/a.tif',
    'scripts/build.mjs',
  ]) assert.equal(repo.usersOf(path), null, path);
});

test('a deleted module still reaches the users that import it', async (t) => {
  const repo = await fixture(t, {
    [`${SHARED}/src/tiff.js`]: "import { strips } from './gone.js';\n",
    'apps/stack/src/main.js': "import '@scope/shared/tiff';\n",
    'apps/other/src/main.js': "import '@scope/shared/fft';\n",
  }, ['apps/stack', 'apps/other']);
  assert.deepEqual(repo.usersOf('src/gone.js'), ['apps/stack']);
});

test('a reference that names no single file loads the directory it names, or the whole package', async (t) => {
  const cases = {
    // Computed specifiers and import-map prefixes.
    'apps/computed/src/main.js': 'await import(`@scope/shared/${name}`);\n',
    'apps/prefix/index.html': '<script type="importmap">{ "imports": { "@scope/shared/": "./vendor/shared/src/" } }</script>\n',
    'apps/missing/src/main.js': "import '@scope/shared/not-exported';\n",
    // Paths: the package root, its source directory, a join of its parts.
    'apps/root/build.mjs': "cp(join(repo, 'packages/shared'), out);\n",
    'apps/joined/build.mjs': "cp(join(repo, 'packages', 'shared', 'src'), out);\n",
    'packages/sibling/build.mjs': "cp(new URL('../shared/', import.meta.url), out);\n",
  };
  const users = Object.keys(cases).map((path) => path.split('/').slice(0, 2).join('/'));
  const repo = await fixture(t, {
    ...cases,
    'apps/directory/build.mjs': "cp(join(repo, 'packages/shared/src/extra'), out);\n",
    'apps/fixtures/e2e/spec.js': "const dir = '../../../packages/shared/test/fixtures/';\n",
    'apps/prose/src/main.js': "// The reader lives in packages/shared/src/fft.js.\n",
    // Another directory called `shared` is not the package.
    'apps/own/src/main.js': "import '../shared/helper.js';\n",
  }, [...users, 'apps/directory', 'apps/fixtures', 'apps/prose', 'apps/own']);
  assert.deepEqual(repo.usersOf('src/tiff.js'), users);
  assert.deepEqual(repo.usersOf('src/extra/one.js'), [...users, 'apps/directory']);
  assert.deepEqual(repo.usersOf('src/fft.js'), [...users, 'apps/prose']);
});

test('a script that reads a listed set of modules loads those, until its text stops matching the list', async (t) => {
  const script = "for (const name of LIST) cp(join(repo, 'packages/shared/src', name), out);\n";
  const listed = [{ file: 'scripts/copy.mjs', expression: "join(repo, 'packages/shared/src', name)", modules: ['strips.js'] }];
  {
    const repo = await fixture(t, { 'scripts/copy.mjs': script }, ['scripts/copy.mjs'], listed);
    assert.deepEqual(repo.usersOf('src/strips.js'), ['scripts/copy.mjs']);
    assert.deepEqual(repo.usersOf('src/fft.js'), []);
  }
  {
    // A second reference the list does not cover.
    const repo = await fixture(t, { 'scripts/copy.mjs': `${script}cp(join(repo, 'packages/shared/src'), other);\n` }, ['scripts/copy.mjs'], listed);
    assert.deepEqual(repo.usersOf('src/fft.js'), ['scripts/copy.mjs']);
  }
  {
    // The expression was rewritten: the list no longer describes the script.
    const repo = await fixture(t, { 'scripts/copy.mjs': "cp(join(repo, 'packages/shared/src', file), out);\n" }, ['scripts/copy.mjs'], listed);
    assert.deepEqual(repo.usersOf('src/fft.js'), ['scripts/copy.mjs']);
  }
});

const registry = await loadAppsRegistry();
const graph = await loadConservativeWorkspaceGraph(repoRoot);
const selected = (path, manifests = new Map()) => createAppPlan(registry, [path], graph, manifests).selected.map((app) => app.id);

test('each listed read still describes its script', async () => {
  for (const { file, expression, modules } of LISTED_READS) {
    const text = await readFile(join(repoRoot, file), 'utf8');
    assert.equal(text.split(expression).length, 2, `${file} holds ${expression} exactly once`);
    for (const module of modules) await readFile(join(repoRoot, SHARED_MODULE_PACKAGE, 'src', module));
  }
  for (const { file, expression, modules } of RUNTIME_SUPPORT_LISTED_READS) {
    const text = await readFile(join(repoRoot, file), 'utf8');
    assert.equal(text.split(expression).length, 2, `${file} holds ${expression} exactly once`);
    for (const module of modules) await readFile(join(repoRoot, RUNTIME_SUPPORT_PACKAGE, 'src', module));
  }
  // The modules the import-map bundler names are the ones listed for it.
  const bundler = LISTED_READS.find(({ file }) => file === 'scripts/lib/operation-parameters-runtime.mjs');
  const bundled = [...(await readFile(join(repoRoot, bundler.file), 'utf8')).matchAll(/\bmodule: '([^']+)'/g)].map(([, module]) => module);
  assert.deepEqual(bundled.sort(), [...bundler.modules].sort());
  // The shell loads its components by name from the directory those scripts serve.
  const shell = await readFile(join(repoRoot, 'site/app-shell.js'), 'utf8');
  const loaded = [...shell.matchAll(/new URL\('([^']+)', metadata\.componentsHref\)/g)].map(([, module]) => module);
  assert.ok(loaded.length > 0);
  const allShell = [...SHELL_ENTRIES, ...COMPUTE_SHELL_COMPONENTS];
  assert.deepEqual(loaded.filter((module) => !allShell.includes(module)), []);
  // Compute/PACS shell modules must remain gated behind app?.computeServer || app?.pacsGateway and staged only for those apps.
  for (const module of COMPUTE_SHELL_COMPONENTS) {
    assert.ok(!SHELL_COMPONENTS.includes(module), `${module} must stay out of universal SHELL_COMPONENTS`);
    const pattern = new RegExp(`\\(app\\?\\.computeServer \\|\\| app\\?\\.pacsGateway\\)\\s*\\?\\s*import\\(/\\* @vite-ignore \\*/ new URL\\('${module.replaceAll('.', '\\.')}', metadata\\.componentsHref\\)\\.href\\)`);
    assert.match(shell, pattern, `${module} must load only when app?.computeServer or app?.pacsGateway is set`);
    assert.equal(shell.split(module).length, 2, `${module} must appear only once in site/app-shell.js`);
  }
  const appThemeDist = await readFile(join(repoRoot, 'scripts/lib/app-theme-dist.mjs'), 'utf8');
  assert.match(appThemeDist, /stageStandaloneAssets\(distDir,\s*\{\s*appId:\s*app\.id\s*\}\)/);
  const standaloneLib = await readFile(join(repoRoot, 'scripts/lib/standalone.mjs'), 'utf8');
  assert.match(standaloneLib, /includeCompute \? \[\.\.\.SHELL_ENTRIES, \.\.\.COMPUTE_SHELL_COMPONENTS\] : SHELL_ENTRIES/);
  // runtime-assets.mjs copies only the files runtime-assets/manifest.json pins from runtime-support.
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const runtimeAssetsExpected = manifest.families
    .flatMap((family) => family.files)
    .filter((entry) => entry.source_package === 'runtime-support')
    .map((entry) => entry.source.replace(/^src\//, ''));
  const runtimeAssetsListed = RUNTIME_SUPPORT_LISTED_READS.find(({ file }) => file === 'scripts/lib/runtime-assets.mjs');
  assert.deepEqual([...runtimeAssetsListed.modules].sort(), [...runtimeAssetsExpected].sort());
  // vendor-runtime-support.mjs copies src/nifti-js, resolves package.json, and builds src/freebrowse-viewer.
  const vendorListed = RUNTIME_SUPPORT_LISTED_READS.find(({ file }) => file === 'scripts/vendor-runtime-support.mjs');
  const vendorText = await readFile(join(repoRoot, vendorListed.file), 'utf8');
  const vendorUses = vendorText.split('\n').filter((line) => /\bruntimeSupport\b/.test(line) && !/^\s*\/\//.test(line)).map((line) => line.trim());
  assert.deepEqual(vendorUses, [
    "const runtimeSupport = join(repoRoot, 'packages', 'runtime-support');",
    "await cp(join(runtimeSupport, 'src', 'nifti-js'), niftiJs, { recursive: true });",
    "const dcm2niixDist = join(dirname(createRequire(join(runtimeSupport, 'package.json')).resolve('@niivue/dcm2niix/package.json')), 'dist');",
  ]);
  const freebrowseBuilder = await readFile(join(repoRoot, RUNTIME_SUPPORT_PACKAGE, 'scripts/build-freebrowse-viewer.mjs'), 'utf8');
  assert.ok(freebrowseBuilder.includes("const sourceDir = join(packageRoot, 'src', 'freebrowse-viewer');"));
  const vendorExpected = [
    ...(await readdir(join(repoRoot, RUNTIME_SUPPORT_PACKAGE, 'src/nifti-js'))).map((name) => `nifti-js/${name}`),
    ...(await readdir(join(repoRoot, RUNTIME_SUPPORT_PACKAGE, 'src/freebrowse-viewer'))).map((name) => `freebrowse-viewer/${name}`),
  ];
  assert.deepEqual([...vendorListed.modules].sort(), vendorExpected.sort());
});

test('a change to one runtime-support module selects the apps that load it', () => {
  const gpuUnet = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/gpu-unet/session.js`);
  for (const app of ['lst-ai', 'synthseg', 'synthsr']) assert.ok(gpuUnet.includes(app), app);
  for (const app of ['dermoscope', 'cbct-ceph', 'niimath', 'dcm2niix']) assert.ok(!gpuUnet.includes(app), app);
  assert.ok(gpuUnet.length < registry.apps.length / 3, `${gpuUnet.length} apps`);
  const streamedOnnx = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/streamed-onnx/session.js`);
  for (const app of ['lst-ai', 'synthsr', 'openads']) assert.ok(streamedOnnx.includes(app), app);
  for (const app of ['dermoscope', 'cbct-ceph', 'dcm2niix']) assert.ok(!streamedOnnx.includes(app), app);
  const mindgrab = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/mindgrab/worker.js`);
  for (const app of ['brain2print', 'noddi', 'sdc', 'hmc', 'n4']) assert.ok(mindgrab.includes(app), app);
  for (const app of ['dermoscope', 'cbct-ceph', 'dcm2niix']) assert.ok(!mindgrab.includes(app), app);
  const dcm2niixClient = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/dcm2niix-client/index.ts`);
  for (const app of ['dcm2niix', 'cbct-ceph', 'degibbs', 'dicomview']) assert.ok(dcm2niixClient.includes(app), app);
  for (const app of ['dermoscope']) assert.ok(!dcm2niixClient.includes(app), app);
  assert.ok(dcm2niixClient.length < registry.apps.length, `${dcm2niixClient.length} apps`);
  // Explicit worker closure checks: esbuild's metafile omits new Worker(new URL(...)) targets.
  const mindgrabClosure = moduleClosure(repoRoot, [`${RUNTIME_SUPPORT_PACKAGE}/src/mindgrab/index.js`]);
  for (const dep of ['src/mindgrab/worker.js', 'src/mindgrab/backend.js']) {
    assert.ok(mindgrabClosure.includes(`${RUNTIME_SUPPORT_PACKAGE}/${dep}`), dep);
  }
  for (const entry of ['src/niimath/index.js', 'src/niimath/command.js']) {
    const closure = moduleClosure(repoRoot, [`${RUNTIME_SUPPORT_PACKAGE}/${entry}`]);
    for (const dep of ['src/niimath/worker.js', 'src/niimath/niimath.js', 'src/niimath/niimath.wasm']) {
      assert.ok(closure.includes(`${RUNTIME_SUPPORT_PACKAGE}/${dep}`), `${entry} -> ${dep}`);
    }
  }
  const niimathWorker = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/niimath/worker.js`);
  for (const app of ['deface', 'syncro']) assert.ok(niimathWorker.includes(app), app);
  // Module-scoped declarations narrow to the apps that load their entry points.
  const mindgrabDts = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/mindgrab/backend.d.ts`);
  for (const app of ['brain2print', 'noddi', 'sdc', 'hmc', 'n4']) assert.ok(mindgrabDts.includes(app), app);
  for (const app of ['dermoscope', 'cbct-ceph', 'dcm2niix']) assert.ok(!mindgrabDts.includes(app), app);
  const niimathDts = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/niimath/index.d.ts`);
  const niimathTypes = selected(`${RUNTIME_SUPPORT_PACKAGE}/src/niimath/types.d.ts`);
  for (const app of ['deface', 'syncro']) {
    assert.ok(niimathDts.includes(app), app);
    assert.ok(niimathTypes.includes(app), app);
  }
  for (const app of ['dermoscope', 'cbct-ceph', 'dcm2niix']) {
    assert.ok(!niimathDts.includes(app), app);
    assert.ok(!niimathTypes.includes(app), app);
  }
  // Deleted declarations, implicit config JSON, WASM, COI service worker and scripts outside src/ still select the catalogue.
  for (const path of [
    'src/mindgrab/deleted.d.ts',
    'src/mindgrab/package.json',
    'src/dcm2niix-client/tsconfig.json',
    'src/niimath/niimath.wasm',
    'src/coi-serviceworker.js',
    'scripts/build-freebrowse-viewer.mjs',
  ]) {
    assert.equal(selected(`${RUNTIME_SUPPORT_PACKAGE}/${path}`).length, registry.apps.length, path);
  }
});

test('a change to one component module selects the apps that load it', () => {
  const tiff = selected(`${SHARED_MODULE_PACKAGE}/src/file-io/tiff.js`);
  for (const app of ['stitching', 'deconvolution', 'omezarr-convert', 'calmar']) assert.ok(tiff.includes(app), app);
  for (const app of ['dcm2niix', 'niimath', 'lcmodel', 'synthsr']) assert.ok(!tiff.includes(app), app);
  assert.ok(tiff.length < registry.apps.length / 2, `${tiff.length} apps`);
  // Specialized elements stay on their own /elements/* subpaths so /ui does not
  // pull volume geometry, drawing or remote compute into every app.
  const geometry = selected(`${SHARED_MODULE_PACKAGE}/src/volume/geometry.js`);
  for (const app of ['calmar', 'musclemap', 'brain-extraction', 'synthseg', 'dcm2niix']) assert.ok(geometry.includes(app), app);
  for (const app of ['dicompare', 'dermoscope', 'niimath', 'brkraw', 'simcortex', 'reproin']) assert.ok(!geometry.includes(app), app);
  const drawing = selected(`${SHARED_MODULE_PACKAGE}/src/viewer/drawing.js`);
  for (const app of ['brain-extraction', 'synthseg', 'musclemap', 'seedseg', 'vesselboost', 'spinalcordtoolbox']) assert.ok(drawing.includes(app), app);
  for (const app of ['dicompare', 'dermoscope', 'niimath', 'dcm2niix']) assert.ok(!drawing.includes(app), app);
  const maskEditor = selected(`${SHARED_MODULE_PACKAGE}/src/elements/mask-editor.js`);
  for (const app of ['brain-extraction', 'synthseg', 'musclemap', 'seedseg', 'vesselboost', 'spinalcordtoolbox']) assert.ok(maskEditor.includes(app), app);
  for (const app of ['dicompare', 'dermoscope', 'niimath', 'dcm2niix']) assert.ok(!maskEditor.includes(app), app);
  const computeClient = selected(`${SHARED_MODULE_PACKAGE}/src/compute/client.js`);
  for (const app of ['cryo-em', 'nesvor', 'spinalcordtoolbox']) assert.ok(computeClient.includes(app), app);
  for (const app of ['zarro', 'dicompare', 'dermoscope', 'niimath', 'dcm2niix']) assert.ok(!computeClient.includes(app), app);
  // Zarro does not load compute/index.js; module-scoped declarations narrow to their users, while ambient declare-global declarations stay whole-catalogue.
  assert.ok(!selected(`${SHARED_MODULE_PACKAGE}/src/compute/index.js`).includes('zarro'));
  const computeDts = selected(`${SHARED_MODULE_PACKAGE}/src/compute/index.d.ts`);
  for (const app of ['cryo-em', 'nesvor', 'spinalcordtoolbox', 'easy-mp2rage']) assert.ok(computeDts.includes(app), app);
  for (const app of ['zarro', 'dermoscope', 'niimath', 'dcm2niix']) assert.ok(!computeDts.includes(app), app);
  const pacsDts = selected(`${SHARED_MODULE_PACKAGE}/src/pacs/index.d.ts`);
  const pacsPanelDts = selected(`${SHARED_MODULE_PACKAGE}/src/elements/pacs-panel.d.ts`);
  for (const app of ['easy-mp2rage', 'brain-extraction']) {
    assert.ok(pacsDts.includes(app), app);
    assert.ok(pacsPanelDts.includes(app), app);
  }
  for (const app of ['zarro', 'dermoscope', 'niimath', 'dcm2niix']) {
    assert.ok(!pacsDts.includes(app), app);
    assert.ok(!pacsPanelDts.includes(app), app);
  }
  const tiffDts = selected(`${SHARED_MODULE_PACKAGE}/src/file-io/tiff.d.ts`);
  for (const app of ['stitching', 'deconvolution', 'omezarr-convert', 'calmar']) assert.ok(tiffDts.includes(app), app);
  for (const app of ['dcm2niix', 'niimath', 'lcmodel', 'synthsr']) assert.ok(!tiffDts.includes(app), app);
  // Ambient `declare global` custom-element declarations still select the whole catalogue.
  for (const path of ['src/elements/console.d.ts', 'src/elements/example-selector.d.ts']) {
    assert.equal(isScopedDeclaration(join(repoRoot, SHARED_MODULE_PACKAGE, path)), false, path);
    assert.equal(selected(`${SHARED_MODULE_PACKAGE}/${path}`).length, registry.apps.length, path);
  }
  // End-to-end through the real workspace graph: removing an ambient declaration between base
  // and head (or an unreadable manifest) must fail closed and select every app.
  const tiffDtsPath = `${SHARED_MODULE_PACKAGE}/src/file-io/tiff.d.ts`;
  const computeDtsPath = `${SHARED_MODULE_PACKAGE}/src/compute/index.d.ts`;
  assert.equal(
    selected(tiffDtsPath, new Map([[tiffDtsPath, { before: 'export {};\ndeclare global { interface Window { nd?: boolean } }\n', after: 'export {};\n' }]])).length,
    registry.apps.length,
    'removing declare global between base and head must select the whole catalogue through the real graph',
  );
  assert.equal(
    selected(computeDtsPath, new Map([[computeDtsPath, { before: 'declare const GLOBAL_X: number;\n', after: 'export {};\n' }]])).length,
    registry.apps.length,
    'removing ambient script declaration between base and head must select the whole catalogue through the real graph',
  );
  assert.equal(
    selected(tiffDtsPath, new Map([[tiffDtsPath, { unreadable: true }]])).length,
    registry.apps.length,
    'unreadable declaration manifest must fail closed through the real graph',
  );
  assert.equal(
    selected(tiffDtsPath, new Map([[tiffDtsPath, { before: null, after: 'export const ok: number;\n' }]])).length,
    tiffDts.length,
    'newly added module-scoped declaration narrows through the real graph',
  );
  // Compute-server and PACS-gateway standalone instructions narrow to those apps (plus direct/WHOLE loaders) and the site build.
  const computeStandalonePlan = createAppPlan(registry, [`${SHARED_MODULE_PACKAGE}/src/ui/renderComputeServer.js`], graph);
  const computeStandaloneApps = computeStandalonePlan.selected.map((app) => app.id);
  for (const app of registry.apps.filter((entry) => entry.remote_compute)) {
    assert.ok(computeStandaloneApps.includes(app.id), `${app.id} declares remote_compute and must be selected`);
  }
  for (const app of ['brain-extraction', 'easy-mp2rage']) {
    assert.ok(computeStandaloneApps.includes(app), `${app} declares pacsGateway and must be selected`);
  }
  for (const app of ['zarro', 'dicompare', 'dermoscope', 'niimath', 'dcm2niix']) {
    assert.ok(!computeStandaloneApps.includes(app), `${app} has neither remote_compute nor pacsGateway and must not be selected`);
  }
  assert.equal(computeStandalonePlan.allApps, false);
  assert.equal(computeStandalonePlan.site, true);
  assert.equal(computeStandalonePlan.siteCode, true);
  assert.equal(createAppPlan(registry, [`${SHARED_MODULE_PACKAGE}/src/ui/renderComputeServer.js`], null).selected.length, registry.apps.length);
  // What the shell and every sidebar load still selects the catalogue.
  for (const path of ['src/ui/renderStandalone.js', 'src/ui/index.js', 'src/styles/base.css', 'scripts/build-showcase.mjs']) {
    assert.equal(selected(`${SHARED_MODULE_PACKAGE}/${path}`).length, registry.apps.length, path);
  }
});

test('changedManifests loads before/after/null/unreadable states for shared .d.ts declarations from git', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dts-manifests-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const modPath = 'packages/components/src/compute/index.d.ts';
  const delPath = 'packages/components/src/compute/old.d.ts';
  const addPath = 'packages/components/src/compute/new.d.ts';
  await mkdir(dirname(join(dir, modPath)), { recursive: true });
  await writeFile(join(dir, modPath), 'declare const GLOBAL_X: number;\n');
  await writeFile(join(dir, delPath), 'export const oldVal: number;\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  await writeFile(join(dir, modPath), 'export {};\n');
  await rm(join(dir, delPath));
  await writeFile(join(dir, addPath), 'export const newVal: number;\n');
  git('add', '-A');
  git('commit', '-m', 'head');
  const headSha = git('rev-parse', 'HEAD');
  const loaded = changedManifests({ base: baseSha, head: headSha, cwd: dir, changedPaths: [modPath, delPath, addPath] });
  assert.deepEqual(loaded.get(modPath), { before: 'declare const GLOBAL_X: number;\n', after: 'export {};\n' });
  assert.deepEqual(loaded.get(delPath), { before: 'export const oldVal: number;\n', after: null });
  assert.deepEqual(loaded.get(addPath), { before: null, after: 'export const newVal: number;\n' });
  // Missing merge base fails closed with unreadable: true.
  const unreadable = changedManifests({ base: '0000000000000000000000000000000000000001', head: headSha, cwd: dir, changedPaths: [modPath] });
  assert.deepEqual(unreadable.get(modPath), { unreadable: true });
});

// esbuild resolves and bundles each export on its own, so its list of inputs
// is a second opinion on what an import of that export loads.
async function modulesLoadedBy(pkgDir, target) {
  const result = await build({
    entryPoints: [join(repoRoot, pkgDir, target)],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'browser',
    packages: 'external',
    loader: { '.css': 'text' },
    absWorkingDir: repoRoot,
    logLevel: 'silent',
  });
  return Object.keys(result.metafile.inputs).filter((path) => path.startsWith(`${pkgDir}/src/`));
}

test('a change to one genomics-core module selects only the apps that load it', () => {
  const genomicsCore = 'packages/genomics-core';
  assert.ok(SHARED_MODULE_PACKAGES.includes(genomicsCore));
  assert.deepEqual(selected(`${genomicsCore}/src/newick.js`), ['tree-view']);
  assert.deepEqual(selected(`${genomicsCore}/src/fastq.js`), ['fastq-qc']);
  assert.deepEqual(selected(`${genomicsCore}/src/de.js`), ['expression-de']);
  assert.deepEqual(selected(`${genomicsCore}/src/cli-io.js`), []);
  const mapper = selected(`${genomicsCore}/src/mapper.js`);
  assert.deepEqual(mapper.sort(), ['plasmid-verify', 'read-mapper']);
  const wave4Plots = selected(`${genomicsCore}/src/plots-wave4.js`);
  assert.deepEqual(wave4Plots.sort(), ['expression-de', 'plasmid-verify', 'read-mapper']);
  // fixtures.js is imported by Wave 1 genomics apps and by test/image-upload.smoke.mjs (site job).
  const fixturesPlan = createAppPlan(registry, [`${genomicsCore}/src/fixtures.js`], graph);
  for (const app of ['fastq-qc', 'vcf-inspect', 'sanger-trace']) assert.ok(fixturesPlan.selected.some((entry) => entry.id === app), app);
  assert.equal(fixturesPlan.siteCode, true);
  assert.ok(!fixturesPlan.selected.some((entry) => entry.id === 'table-profile'));
});

test('a change to one microscopy-core module selects only the apps that load it', () => {
  const microscopyCore = 'packages/microscopy-core';
  assert.ok(SHARED_MODULE_PACKAGES.includes(microscopyCore));
  // Node-only TIFF codec selects only the two apps whose workspace packages import it.
  assert.deepEqual(selected(`${microscopyCore}/src/node-tiff.js`).sort(), ['flim-phasor', 'frap-kinetics']);
  // Image-IO selects only its consumers and skips NIfTI/canvas-only microscopy apps.
  const imageIo = selected(`${microscopyCore}/src/image-io.js`);
  for (const app of ['stardist', 'cellpose', 'instanseg', 'microsam', 'structure-tensor', 'frap-kinetics', 'flim-phasor']) {
    assert.ok(imageIo.includes(app), app);
  }
  for (const app of ['deconvolution', 'denoise', 'stitching', 'spot-detection', 'lightsheet-atlas', 'neuromorph', 'dcm2niix']) {
    assert.ok(!imageIo.includes(app), app);
  }
  // NiiVue display helpers skip non-NiiVue microscopy apps (FRAP, FLIM, NeuroMorph).
  const niivue = selected(`${microscopyCore}/src/niivue.js`);
  for (const app of ['stardist', 'cellpose', 'deconvolution', 'denoise', 'calcium-imaging', 'stitching', 'spot-detection', 'lightsheet-atlas', 'omezarr-convert']) {
    assert.ok(niivue.includes(app), app);
  }
  for (const app of ['frap-kinetics', 'flim-phasor', 'neuromorph', 'dcm2niix']) {
    assert.ok(!niivue.includes(app), app);
  }
});

test('every module behind a shared package import an app writes selects that app', async () => {
  const sources = async function* (dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist', 'vendor', 'public'].includes(entry.name)) yield* sources(join(dir, entry.name));
      } else if (/\.(?:[cm]?[jt]sx?|html)$/.test(entry.name)) {
        yield join(dir, entry.name);
      }
    }
  };
  for (const pkgDir of SHARED_MODULE_PACKAGES) {
    const manifest = JSON.parse(await readFile(join(repoRoot, pkgDir, 'package.json'), 'utf8'));
    const escapedName = manifest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const specifierPattern = new RegExp(`['"]${escapedName}(/[\\w./-]+)?['"]`, 'g');
    const loaded = new Map();
    const selections = new Map();
    let checked = 0;
    for (const app of registry.apps) {
      for await (const file of sources(join(repoRoot, 'apps', app.id))) {
        for (const [, subpath] of (await readFile(file, 'utf8')).matchAll(specifierPattern)) {
          const entry = manifest.exports[`.${subpath ?? ''}`];
          const target = typeof entry === 'string' ? entry : entry?.default;
          if (!target || !/\.[cm]?[jt]s$/.test(target) || /\.d\.[cm]?ts$/.test(target)) continue;
          if (!loaded.has(target)) loaded.set(target, await modulesLoadedBy(pkgDir, target));
          for (const path of loaded.get(target)) {
            if (!selections.has(path)) selections.set(path, selected(path));
            assert.ok(selections.get(path).includes(app.id), `${file} imports ${target}, which loads ${path}`);
            checked += 1;
          }
          // Independent TypeScript AST walk (without calling declarationClosure) over every
          // declaration reached from the export's `types` field and loaded runtime siblings.
          const typesTarget = typeof entry === 'object' && entry !== null && typeof entry.types === 'string'
            ? `${pkgDir}/${entry.types.replace(/^\.\//, '')}`
            : null;
          const declKey = `${target}::${typesTarget ?? ''}`;
          if (!loaded.has(declKey)) {
            const isLocalFile = (abs) => existsSync(abs) && statSync(abs).isFile();
            const resolveRelDecl = (fromAbs, spec) => {
              const base = resolve(dirname(fromAbs), spec);
              const out = [];
              const add = (p) => { if (isLocalFile(p) && !out.includes(p)) out.push(p); };
              if (/\.d\.[cm]?ts$/.test(base) || /\.[cm]?tsx?$/.test(base)) add(base);
              const stem = /\.[cm]?[jt]sx?$/.test(base) ? base.slice(0, base.lastIndexOf('.')) : null;
              if (stem) for (const ext of ['.ts', '.tsx', '.d.ts', '.d.mts', '.d.cts']) add(stem + ext);
              for (const s of [base, join(base, 'index')]) {
                for (const ext of ['.ts', '.tsx', '.d.ts', '.d.mts', '.d.cts']) add(s + ext);
              }
              return out;
            };
            const visited = new Set();
            const queue = [];
            if (typesTarget) queue.push(join(repoRoot, typesTarget));
            for (const runtimePath of loaded.get(target)) {
              const abs = join(repoRoot, runtimePath);
              const sib = abs.replace(/\.[cm]?[jt]sx?$/, '.d.ts');
              if (isLocalFile(sib)) queue.push(sib);
            }
            while (queue.length) {
              const abs = queue.pop();
              if (visited.has(abs) || !isLocalFile(abs)) continue;
              visited.add(abs);
              const ast = sourceParser.parse(await readFile(abs, 'utf8'), { filePath: abs, sourceType: 'module' });
              const specs = [];
              const walkAst = (node) => {
                if (!node || typeof node !== 'object') return;
                if (Array.isArray(node)) { for (const child of node) walkAst(child); return; }
                if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && typeof node.source?.value === 'string') {
                  specs.push(node.source.value);
                }
                if (node.type === 'TSImportType') {
                  const spec = node.source?.value ?? node.argument?.literal?.value ?? node.parameter?.literal?.value;
                  if (typeof spec === 'string') specs.push(spec);
                }
                if (node.type === 'TSImportEqualsDeclaration' && node.moduleReference?.type === 'TSExternalModuleReference' && typeof node.moduleReference.expression?.value === 'string') {
                  specs.push(node.moduleReference.expression.value);
                }
                for (const [k, v] of Object.entries(node)) {
                  if (k !== 'parent' && k !== 'loc' && k !== 'range') walkAst(v);
                }
              };
              walkAst(ast.body);
              for (const spec of specs) {
                if (!spec.startsWith('.')) continue;
                for (const next of resolveRelDecl(abs, spec)) {
                  if (!visited.has(next)) queue.push(next);
                }
              }
            }
            const decls = [...visited]
              .map((abs) => relative(repoRoot, abs).split('\\').join('/'))
              .filter((p) => /\.d\.[cm]?ts$/.test(p) && p.startsWith(`${pkgDir}/src/`));
            loaded.set(declKey, decls);
          }
          for (const dtsPath of loaded.get(declKey)) {
            if (!selections.has(dtsPath)) selections.set(dtsPath, selected(dtsPath));
            assert.ok(selections.get(dtsPath).includes(app.id), `${file} imports ${subpath ?? '.'}, whose types reach ${dtsPath}`);
            checked += 1;
          }
        }
      }
    }
    assert.ok(checked > (pkgDir === SHARED_MODULE_PACKAGE ? 1000 : 20), `${pkgDir}: ${checked} loaded modules checked`);
  }
});

test('a package manifest that only gains exports selects nothing', () => {
  const path = `${SHARED_MODULE_PACKAGE}/package.json`;
  const before = { name: '@neurodesk/webapp-components', exports: { './ui': './src/ui/index.js' }, dependencies: { geotiff: '3.0.0' } };
  const pair = (after) => new Map([[path, { before: JSON.stringify(before), after: JSON.stringify(after) }]]);
  assert.deepEqual(selected(path, pair({ ...before, exports: { ...before.exports, './file-io/new': './src/file-io/new.js' } })), []);
  assert.equal(selected(path, pair({ ...before, dependencies: { geotiff: '3.1.0' } })).length, registry.apps.length);
  assert.equal(selected(path, pair({ ...before, exports: { './ui': './src/ui/other.js' } })).length, registry.apps.length);
  assert.equal(selected(path).length, registry.apps.length);
});
