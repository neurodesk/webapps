import { execFileSync } from 'node:child_process';
import { htmlEntries, publishedSourceEntries, sourceCoverage, validateLiteralEntries, validateProjectExclusions } from '../scripts/lib/unused-code-config.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { getPackages } from '@manypkg/get-packages';
import config from '../knip.config.mjs';
import { compareUnusedBaseline, findingKey, ratchetedFindings, runReport, summarize } from '../scripts/report-unused-code.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'unused-code-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'canary', private: true, type: 'module' }));
  writeFileSync(join(directory, 'knip.json'), JSON.stringify({ entry: ['index.js'], project: ['*.js'], include: ['files', 'exports', 'types', 'duplicates', 'dependencies', 'devDependencies'], includeEntryExports: true }));
  writeFileSync(join(directory, 'index.js'), "import { live } from './helper.js'; console.log(live);\n");
  writeFileSync(join(directory, 'helper.js'), 'export const live = 1; export const deadExport = 2;\n');
  writeFileSync(join(directory, 'dead.js'), 'console.log("unused file canary");\n');
  return { cwd: directory, config: 'knip.json', output: join(directory, 'artifacts'), summary: join(directory, 'summary.md'), baseline: null };
}

test('every pnpm workspace receives a source project without treating all sources as entries', async () => {
  const { packages } = await getPackages(process.cwd());
  for (const pkg of packages) {
    const name = relative(process.cwd(), pkg.dir).replaceAll('\\', '/');
    assert.ok(config.workspaces[name], name);
    assert.ok(config.workspaces[name].project.includes('**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'), name);
    assert.ok(!config.workspaces[name].entry.some((entry) => entry === '**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}' || entry === 'src/**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'), name);
  }
});

test('documented runtime roots stay registered as Knip entries', () => {
  // Each file is loaded by filename, string URL or release tooling; without its entry the report would list live code.
  const roots = {
    'apps/topofit': ['src/config.js'],
    'apps/zarro': ['src/config.js'],
    'apps/qsmbly': ['js/qsm-worker-pure.js'],
    'apps/seedseg': ['web/js/inference-worker.js'],
    'apps/musclemap': ['web/js/inference-worker.js'],
    'apps/vesselboost': ['web/js/inference-worker.js'],
    'apps/spinalcordtoolbox': ['web/js/inference-worker.js'],
    'apps/dicompare': ['electron/main.ts'],
    'apps/surfannotate': ['icon/render.mjs'],
    'packages/runtime-support': ['src/niimath/worker.js', 'src/freebrowse-viewer/static.js'],
    'packages/components': ['web/js/showcase.js', 'src/handoff/index.js', 'src/handoff/receive.js'],
    'packages/greedy': ['src/worker.js'],
    'packages/desktop': ['src/main.js', 'neuroflow/runtime/neurodesk.mjs'],
    'site/easter-eggs/vessel-surfer-leaderboard': ['src/worker.js'],
    '.': ['site/app-shell.js', 'site/landing.js', 'site/theme.js', 'exes/nii2tvx/wasm_demo.mjs', 'docs/architecture/dwi-reverse-pe-options/mindgrab-mask.mjs', 'docs/architecture/dwi-reverse-pe-options/drbuddi-wasm/browser-schedule.mjs', 'docs/architecture/dwi-synb0-disco/ort_web_check.mjs', 'docs/architecture/dwi-synb0-disco/fast/node_run.mjs', 'exes/fastprep/core/src/assets/sdc.js', 'test-utils/lint-coverage-suite.mjs'],
  };
  for (const [workspace, entries] of Object.entries(roots)) {
    for (const entry of entries) assert.ok(config.workspaces[workspace].entry.includes(entry), `${workspace}/${entry}`);
  }
  const runtimeManifest = JSON.parse(readFileSync('runtime-assets/manifest.json', 'utf8'));
  for (const file of runtimeManifest.families.flatMap((family) => family.files)) {
    if (!file.source_package || !/\.(?:js|mjs)$/.test(file.source)) continue;
    assert.ok(config.workspaces[`packages/${file.source_package}`].entry.includes(file.source), file.source);
  }
});

test('real Knip detects a dead file and export while report-only findings succeed', (t) => {
  const options = fixture(t);
  runReport(options);
  const report = JSON.parse(readFileSync(join(options.output, 'knip.json'), 'utf8'));
  assert.ok(report.issues.some((issue) => issue.file === 'dead.js' && issue.files.length));
  assert.ok(report.issues.some((issue) => issue.exports.some((item) => item.name === 'deadExport')));
  assert.match(readFileSync(options.summary, 'utf8'), /deadExport/);
  assert.doesNotMatch(readFileSync(options.summary, 'utf8'), /\| live \|/);
});

test('invalid configuration fails rather than becoming a successful report', (t) => {
  const options = fixture(t);
  writeFileSync(join(options.cwd, 'knip.json'), '{ invalid JSON');
  assert.throws(() => runReport(options), /Knip failed/);
  assert.match(readFileSync(join(options.output, 'diagnostics.log'), 'utf8'), /ERROR/);
});

test('runtime configuration load errors fail even when Knip emits findings', (t) => {
  const options = fixture(t);
  writeFileSync(join(options.cwd, 'vite.config.js'), "throw new Error('config load canary');\n");
  writeFileSync(join(options.cwd, 'knip.json'), JSON.stringify({ entry: ['index.js'], project: ['*.js'], vite: true }));
  assert.throws(() => runReport(options), /Knip failed/);
  assert.match(readFileSync(join(options.output, 'diagnostics.log'), 'utf8'), /config load canary/);
});

test('crashes fail even if stdout contains valid findings', (t) => {
  const options = fixture(t);
  assert.throws(() => runReport({ ...options, prefix: ['-e', 'console.log(JSON.stringify({issues: []})); process.exit(2);', '--'] }), /Knip failed with exit 2/);
});

test('missing executables and malformed successful output fail', (t) => {
  const options = fixture(t);
  assert.throws(() => runReport({ ...options, executable: join(options.cwd, 'missing') }), /ENOENT/);
  assert.throws(() => runReport({ ...options, prefix: ['-e', 'console.log("not json")', '--'] }), /JSON/);
  assert.throws(() => summarize({}), /expected JSON report/);
});

test('all tracked JavaScript and TypeScript files are covered or explicitly excluded', () => {
  const files = execFileSync('git', ['ls-files', '-z', '*.js', '*.mjs', '*.cjs', '*.jsx', '*.ts', '*.tsx', '*.mts', '*.cts'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.deepEqual(files.filter((file) => !sourceCoverage(file, config.workspaces)), []);
  assert.equal(sourceCoverage('new-tools/unregistered-helper.js', config.workspaces), undefined);
  assert.equal(sourceCoverage('docs/new-live-helper.js', config.workspaces), undefined);
  assert.equal(sourceCoverage('config/dependency-quality.mjs', config.workspaces), 'covered');
  assert.equal(sourceCoverage('config/nested/policy.cts', config.workspaces), 'covered');
  assert.equal(sourceCoverage('new-config/policy.mjs', config.workspaces), undefined);
  assert.ok(!config.workspaces['.'].entry.some((entry) => entry.startsWith('config/')));
  assert.equal(sourceCoverage('apps/dicompare/src/new-module.mts', config.workspaces), 'covered');
  assert.equal(sourceCoverage('apps/dicompare/src/new-module.cts', config.workspaces), 'covered');
});

test('HTML roots handle static web roots, unquoted attributes and query strings', (t) => {
  const options = fixture(t);
  mkdirSync(join(options.cwd, 'web/js'), { recursive: true });
  writeFileSync(join(options.cwd, 'web/js/main.js'), 'console.log("main");');
  writeFileSync(join(options.cwd, 'web/index.html'), '<script type=module src=/js/main.js?v=1></script>');
  assert.deepEqual(htmlEntries(options.cwd), ['web/js/main.js']);
  writeFileSync(join(options.cwd, 'web/index.html'), '<script src=missing.js></script>');
  assert.throws(() => htmlEntries(options.cwd), /Missing local HTML script/);
  assert.deepEqual(htmlEntries(options.cwd, ['missing.js']), []);
  writeFileSync(join(options.cwd, 'web/missing.js'), 'console.log("staged runtime");');
  assert.deepEqual(htmlEntries(options.cwd, ['missing.js']), []);
});

test('public dist JavaScript exports map to TypeScript sources or fail loudly', (t) => {
  const options = fixture(t);
  mkdirSync(join(options.cwd, 'src'), { recursive: true });
  writeFileSync(join(options.cwd, 'src/index.ts'), 'export const publicApi = 1;');
  assert.deepEqual(publishedSourceEntries(options.cwd, { '.': { import: './dist/index.js' } }), ['src/index.ts']);
  assert.throws(() => publishedSourceEntries(options.cwd, './dist/missing.js'), /Missing source mapping/);
});

test('missing explicit runtime entries fail configuration validation', (t) => {
  const options = fixture(t);
  validateLiteralEntries(options.cwd, { '.': { entry: ['index.js', 'optional/**/*.js'] } });
  assert.throws(() => validateLiteralEntries(options.cwd, { '.': { entry: ['missing-worker.js'] } }), /Missing explicit entry/);
});

test('duplicate symbol groups and scan warnings appear in summaries', () => {
  const report = { issues: [{ file: 'module.js', files: [], exports: [], types: [], dependencies: [], devDependencies: [], duplicates: [[{ name: 'named', line: 1 }, { name: 'default', line: 2 }]] }] };
  const markdown = summarize(report, 'Warning: could not parse source.js\n');
  assert.match(markdown, /named, default/);
  assert.match(markdown, /Scan diagnostics \(1 lines/);
  assert.match(markdown, /could not parse source.js/);
});

test('relative report output resolves against the requested working directory', (t) => {
  const options = fixture(t);
  runReport({ ...options, output: 'relative-artifacts' });
  assert.match(readFileSync(join(options.cwd, 'relative-artifacts/summary.md'), 'utf8'), /deadExport/);
});

test('only documented project exclusions can satisfy source coverage', () => {
  validateProjectExclusions(config.workspaces);
  assert.throws(() => validateProjectExclusions({ 'apps/dicompare': { project: ['**/*.js', '!src/**'] } }), /Undocumented source exclusion/);
  assert.throws(() => validateProjectExclusions({ 'apps/dicompare': { project: ['**/*.js', '!niivue/**'] } }), /Undocumented source exclusion/);
});

test('malformed finding names and duplicate groups fail even after a successful scan', (t) => {
  const options = fixture(t);
  const kinds = ['files', 'exports', 'types', 'duplicates', 'dependencies', 'devDependencies'];
  const report = (kind, item) => ({ issues: [{ file: 'module.js', ...Object.fromEntries(kinds.map((key) => [key, key === kind ? [item] : []])) }] });
  for (const kind of kinds) {
    for (const symbol of [{}, { name: null }, { name: 7 }, null, 'invalid']) {
      const item = kind === 'duplicates' ? [{ name: 'valid' }, symbol] : symbol;
      assert.throws(() => summarize(report(kind, item)), /Invalid Knip .* issue item/, `${kind}: ${JSON.stringify(symbol)}`);
    }
  }
  for (const item of [[], {}, [[{ name: 'nested' }]]]) {
    assert.throws(() => summarize(report('duplicates', item)), /Invalid Knip duplicates issue item/);
  }
  const malformed = report('exports', {});
  const code = `console.log(${JSON.stringify(JSON.stringify(malformed))});`;
  assert.throws(() => runReport({ ...options, prefix: ['-e', code, '--'] }), /Invalid Knip exports issue item/);
});

test('string export names may be empty or whitespace', () => {
  const report = { issues: [{ file: 'module.js', files: [], exports: [{ name: '' }, { name: '  ' }], types: [], dependencies: [], devDependencies: [], duplicates: [[{ name: '' }, { name: '  ' }]] }] };
  assert.match(summarize(report), /Knip found 3 candidates/);
});

test('unused-file baseline ratchet catches equal-count replacements, ignores line moves and requires reasons', () => {
  const baseline = [{ file: 'apps/a/old.js', kind: 'files', name: 'apps/a/old.js', reason: 'Legacy shim' }];
  // Moving lines does not change identity.
  assert.equal(
    findingKey({ file: 'apps/a/old.js', kind: 'files', name: 'apps/a/old.js', line: 1 }),
    findingKey({ file: 'apps/a/old.js', kind: 'files', name: 'apps/a/old.js', line: 99 }),
  );
  // Mixed path separators normalize identically for unused-file entries.
  assert.deepEqual(
    compareUnusedBaseline(
      [{ file: 'apps/a/old.js', kind: 'files', name: 'apps/a/old.js' }],
      [{ file: 'apps\\a\\old.js', kind: 'files', name: 'apps\\a\\old.js', reason: 'Legacy shim' }],
    ),
    { added: [], stale: [] },
  );
  // Exact match passes.
  assert.deepEqual(compareUnusedBaseline([{ file: 'apps/a/old.js', kind: 'files', name: 'apps/a/old.js', line: 42 }], baseline), { added: [], stale: [] });
  // Equal-count replacement fails on both added and stale.
  const replaced = compareUnusedBaseline([{ file: 'apps/a/new.js', kind: 'files', name: 'apps/a/new.js' }], baseline);
  assert.equal(replaced.added.length, 1);
  assert.equal(replaced.added[0].file, 'apps/a/new.js');
  assert.equal(replaced.stale.length, 1);
  assert.equal(replaced.stale[0].file, 'apps/a/old.js');
  // Resolved entry fails as stale.
  const resolved = compareUnusedBaseline([], baseline);
  assert.equal(resolved.stale.length, 1);
  // Missing reason fails.
  assert.throws(() => compareUnusedBaseline([], [{ file: 'apps/a/old.js', kind: 'files', name: 'apps/a/old.js', reason: '   ' }]), /specific reason/);
  // Out-of-scope baseline entries fail up front rather than as confusing stale findings.
  assert.throws(() => compareUnusedBaseline([], [{ file: 'apps/a/old.js', kind: 'exports', name: 'unusedFn', reason: 'Out of scope' }]), /only ratchets kind "files"/);
});

test('unused-file ratchet excludes exports, dependencies and upstream-tracked apps while gating first-party dead files', (t) => {
  const options = fixture(t);
  mkdirSync(join(options.cwd, 'apps/upstream-app'), { recursive: true });
  writeFileSync(join(options.cwd, 'apps/upstream-app/upstream.json'), '{"repository":"https://example.test"}');
  const scoped = ratchetedFindings([
    { file: 'dead.js', kind: 'files', name: 'dead.js' },
    { file: 'helper.js', kind: 'exports', name: 'deadExport', line: 1 },
    { file: 'apps/upstream-app/orphan.js', kind: 'files', name: 'apps/upstream-app/orphan.js' },
    { file: 'apps\\upstream-app\\win-orphan.js', kind: 'files', name: 'apps\\upstream-app\\win-orphan.js' },
  ], { cwd: options.cwd });
  assert.deepEqual(scoped, [{ file: 'dead.js', kind: 'files', name: 'dead.js' }]);

  // Upstream-tracked app paths cannot be entered in the unused-file baseline.
  assert.throws(
    () => compareUnusedBaseline([], [{ file: 'apps/upstream-app/orphan.js', kind: 'files', name: 'apps/upstream-app/orphan.js', reason: 'Upstream file' }], { cwd: options.cwd }),
    /Upstream-tracked app paths are outside/,
  );

  const baselineFile = join(options.cwd, 'baseline.json');
  writeFileSync(baselineFile, JSON.stringify([{ file: 'dead.js', kind: 'files', name: 'dead.js', reason: 'Tracked dead canary' }]));
  // Matching baseline succeeds even while deadExport remains advisory.
  runReport({ ...options, baseline: 'baseline.json' });
  assert.match(readFileSync(options.summary, 'utf8'), /First-party unused files are ratcheted/);
  // Adding a second dead file fails.
  writeFileSync(join(options.cwd, 'extra-dead.js'), 'console.log("new dead file");\n');
  assert.throws(() => runReport({ ...options, baseline: 'baseline.json' }), /New unused first-party files.*extra-dead\.js/);
  // Equal-count replacement (importing dead.js while leaving extra-dead.js) fails on both added and stale.
  writeFileSync(join(options.cwd, 'index.js'), "import { live } from './helper.js'; import './dead.js'; console.log(live);\n");
  assert.throws(() => runReport({ ...options, baseline: 'baseline.json' }), /New unused first-party files.*extra-dead\.js[\s\S]*Resolved unused-code baseline entries.*dead\.js/);
  // Resolving both leaves dead.js stale until removed from baseline.
  rmSync(join(options.cwd, 'extra-dead.js'));
  assert.throws(() => runReport({ ...options, baseline: 'baseline.json' }), /Resolved unused-code baseline entries.*dead\.js/);
});
