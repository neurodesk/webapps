import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { matchesGlob } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';
import { fileURLToPath } from 'node:url';
import { loadConservativeWorkspaceGraph, reachableFrom } from '../scripts/lib/workspace-graph.mjs';
import { selectNeuroflowTemplates } from '../scripts/lib/neuroflow-select.mjs';

const root = new URL('../', import.meta.url);
const flow = parse(await readFile(new URL('.github/workflows/neuroflow.yml', root), 'utf8'));
const matrixFor = (event, diagnostic, selectedMatrix = '') => runInNewContext(flow.jobs['exported-template'].strategy.matrix.slice(3, -2),
  { github: { event_name: event }, inputs: { diagnostic_models: diagnostic }, needs: { select: { outputs: { matrix: selectedMatrix } } }, fromJSON: JSON.parse });
const template = JSON.parse(await readFile(new URL('apps/pipeline-builder/src/workflows/t1-segmentation.workflow.json', root)));
const dwi = JSON.parse(await readFile(new URL('apps/pipeline-builder/src/workflows/dwi-preprocessing.workflow.json', root)));

test('the NeuroFlow scientific run covers builder, runtime and every template application change', () => {
  // A pull request starts the run on what NeuroFlow owns; the nightly run covers main and what it builds on.
  const own = [
    'apps/pipeline-builder/src/model.js',
    'apps/pipeline-builder/src/workflows/t1-segmentation.workflow.json',
    'packages/desktop/neuroflow/runtime/neurodesk.mjs',
    'scripts/desktop/neuroflow-smoke.mjs',
    'scripts/desktop/neuroflow-template-smoke.mjs',
    'scripts/desktop/artifact-completion-smoke.mjs',
    'scripts/lib/neuroflow-bundle.mjs',
    ...Object.values(template.steps).map(step => `apps/${step.tool.split('/')[1]}/automation.json`),
    ...Object.values(dwi.steps).map(step => `apps/${step.tool.split('/')[1]}/automation.json`),
  ];
  for (const file of own) assert.ok(flow.on.pull_request.paths.some(pattern => matchesGlob(file, pattern)), `${file} must run the exported workflow`);
  assert.ok(Object.hasOwn(flow.on, 'workflow_dispatch'));
});

test('the workflow builds a fixed real upstream runtime and executes both templates on hardware', () => {
  const job = flow.jobs['exported-template'];
  assert.equal(job['runs-on'], 'macos-15');
  assert.equal(job.env.NEURODESK_HARDWARE_GPU, '1');
  const upstream = job.steps.find(step => step.with?.repository === 'cdrake/neuroflow');
  assert.equal(upstream.with.ref, 'fe6550c85d1e1f3548417d6bd0af69de37d2d256');
  assert.equal(upstream.with.ref, job.env.NEUROFLOW_COMMIT);
  assert.ok(job.steps.some(step => step.run?.includes('cargo build --release --locked -p neuroflow-mcp')));
  assert.ok(job.steps.some(step => step.run?.includes('cargo test --locked -p neuroflow-mcp orders_steps_by_dependency')));
  assert.ok(job.steps.some(step => step.uses?.startsWith('actions/cache@') && step.with.path.includes('.audit/neuroflow-runtime/target')));
  for (const [name, workflow] of [['t1', template], ['dwi', dwi]]) {
    const build = matrixFor('schedule', false).include.find(entry => entry.template === name);
    assert.ok(build, `${name} needs an actual CI run`);
    for (const app of new Set(Object.values(workflow.steps).map(step => step.tool.split('/')[1]))) {
      assert.ok(build.apps.includes(`--filter ${app}`), `${app} needs current production bytes`);
    }
  }
  assert.ok(job.steps.some(step => (step.run ?? '').includes('node scripts/desktop/neuroflow-smoke.mjs --${{ matrix.template }}')));
  for (const step of job.steps.filter(step => step.uses)) {
    if (step.uses === './.github/actions/setup-wasm-pack' || step.uses === './.github/actions/setup-pnpm-node') continue;
    assert.match(step.uses, /^[\w-]+\/[\w-]+(?:\/[\w-]+)?@[0-9a-f]{40}$/);
    if (step.uses.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
  }
  const cargoCache = job.steps.find(step => step.uses?.startsWith('actions/cache@') && step.with.path.includes('.audit/neuroflow-runtime/target'));
  assert.ok(cargoCache.with['restore-keys'], 'neuroflow runtime cargo cache has restore-keys');
  const wasmKey = job.steps.find(step => step.run?.includes('scripts/wasm-cache-key.mjs --only shoreline') && !step.run.includes('--check-complete'));
  const wasmRestore = job.steps.find(step => step.uses?.startsWith('actions/cache/restore@') && step.with?.key?.includes('wasm-outputs-shoreline-'));
  const wasmSave = job.steps.find(step => step.uses?.startsWith('actions/cache/save@') && step.if?.includes("github.ref == 'refs/heads/main'"));
  assert.ok(wasmKey && wasmRestore && wasmSave, 'DWI caches Shoreline WASM outputs and saves only on main');
});

test('the nightly run covers what the scientific workflows build on', () => {
  // A merge starts no run: its pull request ran one on NeuroFlow's own paths. The packages, executables
  // and scripts its apps reach change with most merges, so one unfiltered run a night tests them.
  assert.equal(flow.on.push, undefined);
  assert.equal(flow.on.schedule.length, 1);
  assert.match(flow.on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
});

test('the DWI job verifies rapid desktop exports before starting expensive scientific processing', () => {
  const steps = flow.jobs['exported-template'].steps;
  const install = steps.findIndex(step => step.run?.includes('electron/install.js'));
  const transport = steps.findIndex(step => step.run === 'node scripts/desktop/artifact-completion-smoke.mjs');
  const scientific = steps.findIndex(step => step.run?.includes('node scripts/desktop/neuroflow-smoke.mjs'));
  assert.ok(install >= 0 && transport > install && scientific > transport);
  assert.equal(steps[transport].if, "matrix.template == 'dwi'");
  assert.match(steps[transport].env.NEURODESK_TEST_REPORT, /neuroflow-evidence\/artifact-completion$/);
  const upload = steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(upload.with.path.includes('artifact-completion-smoke.json'));
});


test('the DWI job installs the toolchain that the real shoreline build requires', async () => {
  const specs = JSON.parse(await readFile(new URL('scripts/lib/wasm-specs.json', root), 'utf8'));
  const build = await readFile(new URL('packages/shoreline/scripts/build-wasm.mjs', root), 'utf8');
  const toolchain = specs.shoreline.toolchain;
  assert.ok(toolchain, 'shoreline spec declares a pinned Rust toolchain');
  assert.match(build, /loadWasmSpec\(\s*['"]shoreline['"]\s*\)/);
  assert.match(build, new RegExp(`toolchain\\s*:\\s*['"]${toolchain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`));
  const steps = flow.jobs['exported-template'].steps;
  const install = steps.findIndex(step => step.run?.includes(`rustup toolchain install ${toolchain}`));
  const wasmPack = steps.findIndex(step => step.uses === './.github/actions/setup-wasm-pack');
  const compile = steps.findIndex(step => step.name === "Build the exported workflow's applications");
  assert.ok(install >= 0 && install < compile, 'Install the pinned toolchain before building DWI Correct');
  assert.ok(wasmPack >= 0 && wasmPack < compile, 'Set up the pinned cached wasm-pack before building DWI Correct');
  assert.equal(steps[wasmPack].if, "matrix.template == 'dwi'");
  assert.match(steps[install].run, /--component rust-src/);
  assert.match(steps[install].run, /--target wasm32-unknown-unknown/);
  const wasmPackAction = await readFile(new URL('.github/actions/setup-wasm-pack/action.yml', root), 'utf8');
  assert.match(wasmPackAction, /cargo install wasm-pack --version 0\.13\.1 --locked/);
});


test('only explicit manual diagnostics or template-exclusive PR diffs narrow the T1/DWI matrix', () => {
  assert.equal(flow.on.workflow_dispatch.inputs.diagnostic_models.default, false);
  for (const event of ['pull_request', 'schedule', 'workflow_dispatch']) {
    for (const diagnostic of [false, true]) {
      const selected = matrixFor(event, diagnostic).include;
      assert.deepEqual(Array.from(selected, entry => entry.template), event === 'workflow_dispatch' && diagnostic ? ['dwi'] : ['t1', 'dwi']);
    }
  }
  const t1Apps = new Set(Object.values(template.steps).map(step => step.tool.split('/')[1]));
  const dwiApps = new Set(Object.values(dwi.steps).map(step => step.tool.split('/')[1]));
  const prPaths = flow.on.pull_request.paths;
  // T1-only app edit (even alongside docs, changesets, or unrelated non-template app edits) runs only t1; DWI-only runs only dwi.
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/synthseg/src/main.js', '.changeset/x.md'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/n4/src/main.js', 'apps/denoise/src/main.js', 'docs/guide.md'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/noddi/src/main.js', 'apps/dwi2trx/src/main.ts'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['dwi']);
  // Shared packages (even outside pull_request.paths!), workspace manifests, automation.json catalog contracts, shared apps, builder, calmar, runtime, mixed edits, or empty diff fail open to both.
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/n4/src/main.js', 'packages/shoreline/src/index.js'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/n4/src/main.js', 'apps/denoise/automation.json'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/n4/src/main.js', 'apps/denoise/package.json'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/n4/src/main.js', 'apps/calmar/src/main.js'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/brain-extraction/src/main.js'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/synthseg/src/main.js', 'apps/noddi/src/main.js'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['apps/pipeline-builder/src/model.js'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: ['packages/desktop/neuroflow/runtime/stdio.mjs'], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  assert.deepEqual(selectNeuroflowTemplates({ changedPaths: [], t1Apps, dwiApps, pullRequestPaths: prPaths }), ['t1', 'dwi']);
  // select runs only on pull requests; exported-template fails open if select is skipped or fails.
  assert.equal(flow.jobs.select.if, "github.event_name == 'pull_request' && needs.gate.outputs.run == 'true'");
  assert.deepEqual(flow.jobs['exported-template'].needs, ['gate', 'select']);
  assert.equal(flow.jobs['exported-template'].if, "${{ !cancelled() && needs.gate.result == 'success' && needs.gate.outputs.run == 'true' }}");
});
