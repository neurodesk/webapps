import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { readyPlan, verifyReadyCi } from '../scripts/lib/ready-ci.mjs';

// The ci.yml jobs the CI policy in AGENTS.md needs: the plan, the contract and
// package tests, the per-app jobs, the composite site build, the five checks of
// that build and the agentic jobs that wait for all of them, and the homepage
// easter egg. example-cache-retention keeps a cache and may fail without
// failing the run, so it is not one of them (test/ci-policy.test.mjs pins what
// it waits for).
//
// This file runs twice in every ci run: in app-plan (`pnpm check:integration`,
// before the plan) and in workspace-contracts (`pnpm test:contracts`, which
// runs every test file). Each copy checks both jobs and both steps, so a
// change that removes one guard, or the job around it, fails the other. A
// change that removes both is caught only by review and by the full plan it
// triggers: the planner selects every app for a change to app-plan or to a
// root script ci.yml runs.
//
// What each job waits for and when it runs. A change to either can skip a
// check, so it changes this table too.
const REQUIRED = {
  'app-plan': { needs: [], if: "github.event.action != 'converted_to_draft'" },
  'workspace-contracts': { needs: [], if: "github.event.action != 'converted_to_draft' && inputs.scope != 'gpu' && inputs.scope != 'site'" },
  'package-tests': { needs: ['app-plan'], if: "${{ !cancelled() && github.event.action != 'converted_to_draft' && inputs.scope != 'gpu' && inputs.scope != 'site' && (github.event_name != 'pull_request' || !github.event.pull_request.draft || needs.app-plan.result != 'success' || needs.app-plan.outputs.package_tests != 'skip') }}" },
  'app-tests': { needs: ['app-plan'], if: "needs.app-plan.outputs.has_apps == 'true'" },
  'app-tests-batch': { needs: ['app-plan'], if: "needs.app-plan.outputs.has_app_batches == 'true'" },
  // A draft pull request starts no browser job; it runs the two unit jobs only.
  'browser-e2e': { needs: ['app-plan'], if: "needs.app-plan.outputs.has_browser_apps == 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft)" },
  'browser-e2e-batch': { needs: ['app-plan'], if: "needs.app-plan.outputs.has_browser_batches == 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft)" },
  'browser-e2e-gpu': { needs: ['app-plan'], if: "needs.app-plan.outputs.has_gpu_apps == 'true' && (github.event_name != 'pull_request' || (!github.event.pull_request.draft && needs.app-plan.outputs.all_apps != 'true'))" },
  'composite-site': { needs: ['app-plan'], if: "inputs.site_failed != true && (github.event_name != 'pull_request' || !github.event.pull_request.draft) && (github.event_name == 'push' || github.event_name == 'schedule' || needs.app-plan.outputs.has_site == 'true')" },
  'site-runtime': { needs: ['composite-site'], if: "needs.composite-site.result == 'success'" },
  'site-audit': { needs: ['composite-site'], if: "needs.composite-site.result == 'success'" },
  'site-e2e': { needs: ['composite-site'], if: "needs.composite-site.result == 'success'" },
  'site-mobile': { needs: ['composite-site'], if: "needs.composite-site.result == 'success'" },
  'site-webmcp-interaction': { needs: ['composite-site'], if: "needs.composite-site.result == 'success'" },
  'site-catalog': { needs: ['composite-site'], if: "needs.composite-site.result == 'success'" },
  'agent-interactions': { needs: ['composite-site', 'site-runtime', 'site-audit', 'site-e2e', 'site-mobile', 'site-webmcp-interaction', 'site-catalog'], if: "needs.composite-site.outputs.agent_site_ready == 'true'" },
  'processing-workflows': { needs: ['composite-site', 'site-runtime', 'site-audit', 'site-e2e', 'site-mobile', 'site-webmcp-interaction', 'site-catalog'], if: "github.event_name == 'workflow_dispatch' && inputs.agentic_mode == 'pipeline' && needs.composite-site.result == 'success'" },
  'homepage-easter-egg': { needs: ['app-plan'], if: "${{ !cancelled() && github.event.action != 'converted_to_draft' && inputs.scope != 'gpu' && (github.event_name != 'pull_request' || needs.app-plan.result != 'success' || needs.app-plan.outputs.easter_egg != 'skip') }}" },
};
const REQUIRED_JOBS = Object.keys(REQUIRED);
const GUARDS = { 'app-plan': ['check:integration', 'pnpm check:integration'], 'workspace-contracts': ['test:contracts', 'pnpm test:contracts'] };
const GUARD_FILE = 'test/ci-required-jobs.test.mjs';
// The run steps of required jobs that may be skipped, by job and step name, with their condition.
const STEP_CONDITIONS = {
  'package-tests': { 'Test the shared packages every app is built from': "steps.draft.outputs.reuse != 'true'", 'Check native tract conversion': "matrix.shard == 'general'" },
  'app-plan': { 'Whole catalogue selected': "steps.plan.outputs.all_apps == 'true'" },
  'workspace-contracts': {
    'Recheck required jobs on promotion': "steps.draft.outputs.reuse == 'true'",
    'Run every repository contract test': "steps.draft.outputs.reuse != 'true'",
    'Lint every workspace package': "steps.draft.outputs.reuse != 'true'",
    'Check correctness on full CI runs': "${{ !cancelled() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}" },
  'app-tests': { 'Install pinned nightly toolchain': 'matrix.rust_wasm', 'Compute WASM outputs cache key': 'matrix.rust_wasm', 'Install Python reference dependencies': 'matrix.python_reference', 'Test qsmbly against its built WASM': "matrix.app == 'qsmbly'" },
  'browser-e2e': { 'Run the desktop check of ${{ matrix.app }}': "matrix.heavy_tests && github.event_name != 'push' && github.event_name != 'schedule' && (matrix.shard == '' || startsWith(matrix.shard, '1/'))", 'Install Greedy WebAssembly toolchain': 'matrix.rust_wasm', 'Compute WASM outputs cache key': 'matrix.rust_wasm', 'Install Python reference dependencies': 'matrix.python_reference' },
  'browser-e2e-gpu': { 'Install Greedy WebAssembly toolchain': 'matrix.rust_wasm', 'Install Python reference dependencies': 'matrix.python_reference' },
  'composite-site': {
    'Check that agent interactions can run': "github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.agentic_mode == 'interactions')",
  },
};

const needsOf = (job) => [job?.needs ?? []].flat();

// What keeps the guard from holding: a missing or soft required job, one that
// waits for or runs under anything but its row, a run step that can be skipped
// other than as listed, a dependency that can be skipped where the job is due,
// or a guard step that is missing, conditional, soft or no longer runs this file.
function guardProblems(ci, scripts, contractFiles) {
  const problems = [];
  for (const id of REQUIRED_JOBS) {
    const job = ci?.jobs?.[id];
    if (!Array.isArray(job?.steps) || job.steps.length === 0) {
      problems.push(`ci.yml has no ${id} job with steps`);
      continue;
    }
    if (job['continue-on-error'] !== undefined && job['continue-on-error'] !== false) problems.push(`${id} may fail without failing the run (continue-on-error)`);
    if (job.if !== REQUIRED[id].if) problems.push(`${id} runs when ${JSON.stringify(job.if)}, not as the policy says`);
    if (JSON.stringify(needsOf(job)) !== JSON.stringify(REQUIRED[id].needs)) problems.push(`${id} needs ${JSON.stringify(needsOf(job))}, not ${JSON.stringify(REQUIRED[id].needs)}`);
    for (const name of Object.keys(STEP_CONDITIONS[id] ?? {})) {
      if (!job.steps.some((step) => step.name === name)) problems.push(`${id} has no step ${name}`);
    }
    for (const step of job.steps) {
      if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) problems.push(`a step of ${id} may fail without failing it (continue-on-error)`);
      if (step.run && step.if !== undefined && STEP_CONDITIONS[id.replace(/-extra$/, '')]?.[step.name] !== step.if) problems.push(`${id} step ${step.name ?? step.run} can be skipped (if: ${step.if})`);
    }
  }
  if (REQUIRED_JOBS.every((id) => ci?.jobs?.[id])) problems.push(...skippableNeeds(ci));
  for (const [id, [script, command]] of Object.entries(GUARDS)) {
    const step = ci?.jobs?.[id]?.steps?.find((each) => each.run === command);
    if (!step) problems.push(`${id} does not run ${command}, which runs this guard`);
    else if (id === 'workspace-contracts') {
      const guard = ci.jobs[id].steps.find((each) => each.run === 'node --test test/ci-required-jobs.test.mjs');
      if (step.if !== "steps.draft.outputs.reuse != 'true'" || guard?.if !== "steps.draft.outputs.reuse == 'true'") {
        problems.push('workspace-contracts must run the guard both with and without a verified draft');
      }
    } else if (step.if !== undefined) problems.push('app-plan can skip its guard');
    if (!scripts?.[script]) problems.push(`package.json has no ${script} script`);
  }
  if (!/(?:^| )test\/ci-required-jobs\.test\.mjs(?: |$)/.test(scripts?.['check:integration'] ?? '')) problems.push(`check:integration does not run ${GUARD_FILE}`);
  if (!contractFiles.includes(GUARD_FILE)) problems.push(`test:contracts does not run ${GUARD_FILE}`);
  return problems;
}

// A required job is skipped when a job it needs is skipped, unless its own `if`
// calls a status function (always(), !cancelled()) that admits that. For each
// required job this simulates every run ci.yml triggers on, with every value of
// the outputs read by the job and the jobs it waits for: the job is due when its
// own condition holds, with the outputs its skipped dependencies leave empty,
// and it must then run.
function skippableNeeds(ci) {
  const jobs = ci.jobs;
  const compiled = new Map();
  const condition = (id) => {
    if (!jobs[id]) fail(`a required job waits for ${id}, which ci.yml does not have`);
    if (!compiled.has(id)) compiled.set(id, jobs[id].if === undefined ? null : compile(String(jobs[id].if)));
    return compiled.get(id);
  };
  const found = new Map();
  const runs = runContexts(ci);
  for (const required of REQUIRED_JOBS) {
    // The job and every job it waits for, directly or not.
    const closure = new Set();
    const visit = (id) => {
      if (closure.has(id)) return;
      condition(id);
      closure.add(id);
      needsOf(jobs[id]).forEach(visit);
    };
    visit(required);
    const outputs = [...new Set([...closure].flatMap((id) => [...String(jobs[id].if ?? '').matchAll(/\bneeds\.([\w-]+)\.outputs\.(\w+)/g)].map(([, need, name]) => `${need}.${name}`)))];
    for (const run of runs) {
      for (let bits = 0; bits < 2 ** outputs.length; bits++) {
        const values = Object.fromEntries(outputs.map((output, index) => [output, bits & (1 << index) ? 'true' : 'false']));
        const ran = new Map();
        const context = (id, success) => ({
          call: (name) => ({ always: true, cancelled: false, failure: false, success })[name] ?? fail(`${id} calls ${name}(), which the guard does not model`),
          read: (path) => read(path, { run, ran, values, id }),
        });
        const simulate = (id) => {
          if (!ran.has(id)) {
            const succeeded = needsOf(jobs[id]).map(simulate).every(Boolean);
            const own = condition(id);
            ran.set(id, own ? own(context(id, succeeded)) && (own.status || succeeded) : succeeded);
          }
          return ran.get(id);
        };
        if (simulate(required) || (condition(required) && !condition(required)(context(required, true)))) continue;
        for (const need of needsOf(jobs[required]).filter((each) => !ran.get(each))) {
          const key = `${required} needs ${need}`;
          if (!found.has(key)) found.set(key, `${key}, which is skipped on a ${describe(run)} run where ${required} is due; drop the need or let ${required} admit it with a status function`);
        }
      }
    }
  }
  return [...found.values()];
}

// The runs ci.yml triggers on, with each value a job condition can tell apart.
function runContexts(ci) {
  const inputs = ci.on?.workflow_dispatch?.inputs ?? {};
  const options = (name) => inputs[name]?.options ?? [inputs[name]?.default ?? null];
  const runs = [];
  for (const event of ['push', 'schedule']) runs.push({ event_name: event, ref: 'refs/heads/main', event: {}, inputs: {} });
  for (const ref of ['refs/heads/main', 'refs/heads/feature']) {
    for (const scope of options('scope')) {
      for (const agentic of options('agentic_mode')) runs.push({ event_name: 'workflow_dispatch', ref, event: {}, inputs: { scope, agentic_mode: agentic } });
    }
  }
  for (const action of ci.on?.pull_request?.types ?? ['opened', 'synchronize', 'reopened']) {
    const drafts = action === 'converted_to_draft' ? [true] : action === 'ready_for_review' ? [false] : [true, false];
    for (const draft of drafts) runs.push({ event_name: 'pull_request', ref: 'refs/pull/1/merge', event: { action, pull_request: { draft } }, inputs: {} });
  }
  return runs;
}

function describe(run) {
  if (run.event_name === 'pull_request') return `pull_request ${run.event.action}${run.event.pull_request.draft ? ' draft' : ''}`;
  if (run.event_name === 'workflow_dispatch') return `workflow_dispatch (scope ${run.inputs.scope}, agentic ${run.inputs.agentic_mode}, ${run.ref})`;
  return run.event_name;
}

// The context paths job conditions read. Any other path fails, so a condition
// that reads a new one extends the simulation before it can pass.
function read(path, { run, ran, values, id }) {
  const need = path.match(/^needs\.([\w-]+)\.(?:outputs\.(\w+)|(result))$/);
  if (need) {
    if (!ran.has(need[1])) fail(`${id} reads ${path} but does not need ${need[1]}`);
    if (need[3]) return ran.get(need[1]) ? 'success' : 'skipped';
    return ran.get(need[1]) ? values[`${need[1]}.${need[2]}`] : '';
  }
  const known = {
    'github.event_name': run.event_name,
    'github.base_ref': run.base_ref ?? null,
    'github.ref': run.ref,
    'github.event.action': run.event.action ?? null,
    'github.event.pull_request.draft': run.event.pull_request?.draft ?? null,
  };
  if (Object.hasOwn(known, path)) return known[path];
  const input = path.match(/^inputs\.(\w+)$/)?.[1];
  if (input) return run.inputs[input] ?? null;
  return fail(`${id} reads ${path}, which the guard does not model`);
}

function fail(message) {
  throw new Error(message);
}

// A GitHub Actions expression, evaluated as GitHub does for what job conditions
// use: ! == != && || and parentheses over strings, booleans, null, context paths
// and status functions. Anything else fails to compile.
function compile(expression) {
  const source = expression.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim();
  const tokens = [];
  const pattern = /\s*(?:'((?:[^']|'')*)'|(==|!=|&&|\|\||[!()])|([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*)(\(\))?)/y;
  while (pattern.lastIndex < source.length) {
    const at = pattern.lastIndex;
    const match = pattern.exec(source);
    if (!match) fail(`the guard cannot read ${JSON.stringify(source.slice(at))} in ${expression}`);
    if (match[1] !== undefined) tokens.push({ literal: match[1].replace(/''/g, "'") });
    else if (match[2]) tokens.push({ op: match[2] });
    else if (match[4]) tokens.push({ call: match[3] });
    else tokens.push(['true', 'false', 'null'].includes(match[3]) ? { literal: JSON.parse(match[3]) } : { path: match[3] });
  }
  const evaluate = (context) => {
    let at = 0;
    const or = () => {
      let left = and();
      while (tokens[at]?.op === '||') {
        at++;
        const right = and();
        left = truthy(left) ? left : right;
      }
      return left;
    };
    const and = () => {
      let left = compare();
      while (tokens[at]?.op === '&&') {
        at++;
        const right = compare();
        left = truthy(left) ? right : left;
      }
      return left;
    };
    const compare = () => {
      let left = unary();
      while (tokens[at]?.op === '==' || tokens[at]?.op === '!=') {
        const op = tokens[at++].op;
        const right = unary();
        left = op === '==' ? equal(left, right) : !equal(left, right);
      }
      return left;
    };
    const unary = () => {
      if (tokens[at]?.op !== '!') return primary();
      at++;
      return !truthy(unary());
    };
    const primary = () => {
      const token = tokens[at++];
      if (token?.op === '(') {
        const inner = or();
        if (tokens[at++]?.op !== ')') fail(`unbalanced parentheses in ${expression}`);
        return inner;
      }
      if (token && 'literal' in token) return token.literal;
      if (token?.call) return context.call(token.call);
      if (token?.path) return context.read(token.path);
      return fail(`unexpected ${JSON.stringify(token)} in ${expression}`);
    };
    const result = or();
    if (at !== tokens.length) fail(`the guard cannot read ${expression}`);
    return truthy(result);
  };
  evaluate.status = tokens.some((token) => ['always', 'cancelled', 'failure', 'success'].includes(token.call));
  return evaluate;
}

const truthy = (value) => !(value === false || value === null || value === undefined || value === '' || value === 0 || Number.isNaN(value));
const number = (value) => (value === null || value === undefined ? 0 : typeof value === 'boolean' ? Number(value) : typeof value === 'string' ? (value.trim() === '' ? 0 : Number(value)) : value);
// Strings compare without case; values of different types compare as numbers.
function equal(left, right) {
  if (typeof left === 'string' && typeof right === 'string') return left.toLowerCase() === right.toLowerCase();
  if (typeof left === typeof right) return left === right;
  return number(left) === number(right);
}

// The files `pnpm test:contracts` passes to node --test: its listing, run without the final runner.
const listings = new Map();
function contractFiles(script, cwd) {
  const listing = script.match(/^(.*)\|\s*xargs node --test$/)?.[1];
  if (!listing) return [];
  if (!listings.has(listing)) listings.set(listing, execFileSync('bash', ['-o', 'pipefail', '-c', listing], { cwd, encoding: 'utf8' }).split(/\s+/).filter(Boolean));
  return listings.get(listing);
}

const loadCi = async () => parse(await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));

test('ci.yml keeps every job the CI policy needs, unskippable, with the guard in two places', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const ci = await loadCi();
  const scripts = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).scripts;
  const files = contractFiles(scripts['test:contracts'], root);
  assert.ok(files.includes(GUARD_FILE), 'test:contracts runs this file');
  assert.deepEqual(guardProblems(ci, scripts, files), [], 'restore what the CI policy needs, or change the policy in AGENTS.md and here');
  // The guard catches its own removal from either place, and a softened job or step.
  const edited = (edit) => {
    const copy = structuredClone(ci);
    const scriptsCopy = structuredClone(scripts);
    edit(copy, scriptsCopy);
    return guardProblems(copy, scriptsCopy, contractFiles(scriptsCopy['test:contracts'], root));
  };
  const cases = {
    'workspace-contracts deleted': (copy) => { delete copy.jobs['workspace-contracts']; },
    'app-plan guard step removed': (copy) => { copy.jobs['app-plan'].steps = copy.jobs['app-plan'].steps.filter((step) => step.run !== 'pnpm check:integration'); },
    'workspace-contracts guard step removed': (copy) => { copy.jobs['workspace-contracts'].steps = copy.jobs['workspace-contracts'].steps.filter((step) => step.run !== 'pnpm test:contracts'); },
    'guard missing on promotion': (copy) => { copy.jobs['workspace-contracts'].steps = copy.jobs['workspace-contracts'].steps.filter((step) => step.name !== 'Recheck required jobs on promotion'); },
    'guard step made soft': (copy) => { copy.jobs['app-plan'].steps.find((step) => step.run === 'pnpm check:integration')['continue-on-error'] = true; },
    'guard step made conditional': (copy) => { copy.jobs['workspace-contracts'].steps.find((step) => step.run === 'pnpm test:contracts').if = "github.event_name == 'schedule'"; },
    'required job made soft': (copy) => { copy.jobs['app-tests']['continue-on-error'] = true; },
    'required job condition changed': (copy) => { copy.jobs['composite-site'].if = "github.event_name == 'schedule'"; },
    // S4: the reviewer's case, a need on a job the plan skips on most runs.
    'composite-site needs full-plan-withheld': (copy) => { copy.jobs['composite-site'].needs = ['app-plan', 'full-plan-withheld']; },
    'workspace-contracts waits for the plan': (copy) => { copy.jobs['workspace-contracts'].needs = 'app-plan'; },
    'check step made skippable': (copy) => { copy.jobs['app-tests'].steps.find((step) => step.run).if = 'false'; },
    'guard left out of check:integration': (copy, scriptsCopy) => { scriptsCopy['check:integration'] = scriptsCopy['check:integration'].replace(`${GUARD_FILE} `, ''); },
    'guard left out of test:contracts': (copy, scriptsCopy) => { scriptsCopy['test:contracts'] = scriptsCopy['test:contracts'].replace('-e /easter-egg.test.mjs', '-e /easter-egg.test.mjs -e /ci-required-jobs.test.mjs'); },
  };
  for (const [label, edit] of Object.entries(cases)) assert.ok(edited(edit).length > 0, label);
  assert.ok(edited(cases['composite-site needs full-plan-withheld']).includes('composite-site needs ["app-plan","full-plan-withheld"], not ["app-plan"]'));
});

test('no required job needs a job that can be skipped on a run where it is due', async () => {
  const ci = await loadCi();
  assert.deepEqual(skippableNeeds(ci), []);
  const withEdit = (edit) => {
    const copy = structuredClone(ci);
    edit(copy);
    return skippableNeeds(copy);
  };
  // S4, found apart from the needs pin: full-plan-withheld runs only when the budget withholds the plan.
  assert.deepEqual(withEdit((copy) => { copy.jobs['composite-site'].needs = ['app-plan', 'full-plan-withheld']; }), [
    'composite-site needs full-plan-withheld, which is skipped on a push run where composite-site is due; drop the need or let composite-site admit it with a status function',
  ]);
  // A job that runs only on main, and a per-app job, are skipped where the job needing them is due.
  assert.match(withEdit((copy) => { copy.jobs['app-tests'].needs = ['app-plan', 'example-cache-retention']; }).join('\n'), /^app-tests needs example-cache-retention, which is skipped on a /);
  assert.match(withEdit((copy) => { copy.jobs['workspace-contracts'].needs = ['browser-e2e']; }).join('\n'), /^workspace-contracts needs browser-e2e, which is skipped on a push run/);
  // Without its own converted_to_draft check the easter egg would be due where app-plan is skipped, were it not for !cancelled().
  assert.deepEqual(withEdit((copy) => { copy.jobs['homepage-easter-egg'].if = "${{ !cancelled() && inputs.scope != 'gpu' }}"; }), []);
  assert.deepEqual(withEdit((copy) => { copy.jobs['homepage-easter-egg'].if = "inputs.scope != 'gpu'"; }), [
    'homepage-easter-egg needs app-plan, which is skipped on a pull_request converted_to_draft draft run where homepage-easter-egg is due; drop the need or let homepage-easter-egg admit it with a status function',
  ]);
  // A status function that admits a skipped need lets the job run without it.
  assert.deepEqual(withEdit((copy) => {
    copy.jobs['composite-site'].needs = ['app-plan', 'full-plan-withheld'];
    copy.jobs['composite-site'].if = `\${{ !cancelled() && ${copy.jobs['composite-site'].if} }}`;
  }), []);
  // A condition the simulation cannot evaluate fails instead of passing.
  assert.throws(() => withEdit((copy) => { copy.jobs['app-tests'].if = "contains(github.event.pull_request.labels.*.name, 'x')"; }), /cannot read/);
  assert.throws(() => withEdit((copy) => { copy.jobs['app-tests'].if = "github.actor != 'bot'"; }), /reads github\.actor, which the guard does not model/);
});

// S10: running is the default. Only a plan that succeeded and wrote `skip` skips the easter egg on a pull request.
test('a pull request skips the easter egg only when the plan succeeded and wrote skip', async () => {
  const condition = compile((await loadCi()).jobs['homepage-easter-egg'].if);
  const starts = ({ action = 'synchronize', draft = false, result = 'success', output }) => {
    const values = {
      'github.event_name': 'pull_request',
      'github.event.action': action,
      'github.event.pull_request.draft': draft,
      'inputs.scope': null,
      'needs.app-plan.result': result,
      'needs.app-plan.outputs.easter_egg': output ?? '',
    };
    return condition({
      call: (name) => ({ always: true, cancelled: false, failure: result === 'failure', success: result === 'success' })[name],
      read: (path) => (Object.hasOwn(values, path) ? values[path] : fail(`the case does not set ${path}`)),
    });
  };
  for (const [action, draft] of [['opened', true], ['opened', false], ['synchronize', true], ['synchronize', false], ['reopened', false], ['ready_for_review', false]]) {
    const label = `${action}${draft ? ' draft' : ''}`;
    assert.equal(starts({ action, draft, output: 'skip' }), false, label);
    // GitHub compares strings without case; the planner writes only `run` or `skip`.
    assert.equal(starts({ action, draft, output: 'SKIP' }), false, label);
    for (const output of ['run', '', undefined, 'true', 'false', 'skipped', ' skip']) assert.equal(starts({ action, draft, output }), true, `${label}: ${JSON.stringify(output)}`);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      for (const output of ['skip', '']) assert.equal(starts({ action, draft, result, output }), true, `${label}: app-plan ${result}, ${JSON.stringify(output)}`);
    }
  }
  // Converting a pull request to draft starts nothing.
  assert.equal(starts({ action: 'converted_to_draft', draft: true, result: 'skipped' }), false);
});

test('the guard evaluates conditions as GitHub does', () => {
  const run = (expression, values = {}) => compile(expression)({ call: (name) => name !== 'cancelled' && name !== 'failure', read: (path) => values[path] ?? null });
  // A missing input is null, which equals '' but no other string; strings compare without case.
  assert.equal(run("inputs.scope != 'gpu'"), true);
  assert.equal(run("inputs.scope == ''"), true);
  assert.equal(run("inputs.scope == 'GPU'", { 'inputs.scope': 'gpu' }), true);
  assert.equal(run('!github.event.pull_request.draft'), true);
  assert.equal(run('!github.event.pull_request.draft', { 'github.event.pull_request.draft': true }), false);
  // ! binds tighter than ==, which binds tighter than &&, which binds tighter than ||.
  assert.equal(run("a == 'x' || b == 'y' && c == 'z'", { b: 'y', c: 'z' }), true);
  assert.equal(run("(a == 'x' || b == 'y') && c == 'z'", { b: 'y' }), false);
  assert.equal(run("!a == 'x'", { a: 'x' }), false);
  assert.equal(run('${{ !cancelled() && success() }}'), true);
  assert.equal(compile('${{ !cancelled() }}').status, true);
  assert.equal(compile("needs.a.outputs.b == 'true'").status, false);
});

// The jobs a run starts, given the outputs its jobs write: a job starts when its
// own condition holds and, unless that condition calls a status function, every
// job it needs started. Every started job is taken to succeed.
function startedJobs(ci, run, values) {
  const ran = new Map();
  const simulate = (id) => {
    if (!ran.has(id)) {
      const succeeded = needsOf(ci.jobs[id]).map(simulate).every(Boolean);
      const own = ci.jobs[id].if === undefined ? null : compile(String(ci.jobs[id].if));
      const context = {
        call: (name) => ({ always: true, cancelled: false, failure: false, success: succeeded })[name] ?? fail(`${id} calls ${name}()`),
        read: (path) => read(path, { run, ran, values, id }),
      };
      ran.set(id, own ? own(context) && (own.status || succeeded) : succeeded);
    }
    return ran.get(id);
  };
  return Object.keys(ci.jobs).filter(simulate);
}

// The outputs a one-app plan of a hardware-GPU app writes, with overrides.
const planOutputs = (overrides = {}) => ({
  'app-plan.has_apps': 'true',
  'app-plan.has_app_batches': 'false',
  'app-plan.has_browser_apps': 'true',
  'app-plan.has_browser_batches': 'false',
  'app-plan.has_gpu_apps': 'true',
  'app-plan.all_apps': 'false',
  'app-plan.has_site': 'true',
  'app-plan.withheld': 'false',
  'app-plan.full_plan': 'false',
  'app-plan.easter_egg': 'run',
  'app-plan.package_tests': 'run',
  'composite-site.agent_site_ready': '',
  ...Object.fromEntries(Object.entries(overrides).map(([key, value]) => [key.includes('.') ? key : `app-plan.${key}`, value])),
});
const pullRequest = (action, draft) => ({ event_name: 'pull_request', base_ref: 'main', ref: 'refs/pull/1/merge', event: { action, pull_request: { draft } }, inputs: {} });
const onMain = (event_name) => ({ event_name, ref: 'refs/heads/main', event: {}, inputs: {} });
const dispatch = (scope, agentic_mode = 'none', ref = 'refs/heads/feature') => ({ event_name: 'workflow_dispatch', ref, event: {}, inputs: { scope, agentic_mode } });
const noApps = { has_apps: 'false', has_browser_apps: 'false', has_gpu_apps: 'false', has_site: 'false' };
// Each event, with the outputs the planner writes for it (scripts/app-plan.mjs).
const JOB_GRAPH_SCENARIOS = {
  'draft pull request, one GPU app': [pullRequest('synchronize', true), planOutputs()],
  'draft pull request opened, docs only': [pullRequest('opened', true), planOutputs({ ...noApps, package_tests: 'skip' })],
  'ready pull request, one GPU app': [pullRequest('synchronize', false), planOutputs()],
  'ready pull request, whole catalogue': [pullRequest('ready_for_review', false), planOutputs({ all_apps: 'true', full_plan: 'true' })],
  'ready pull request over its budget': [pullRequest('synchronize', false), planOutputs({ withheld: 'true', has_site: 'false', has_browser_apps: 'false', has_gpu_apps: 'false' })],
  'ready pull request, docs only': [pullRequest('synchronize', false), planOutputs(noApps)],
  'pull request reopened, one GPU app': [pullRequest('reopened', false), planOutputs()],
  'pull request converted to draft': [pullRequest('converted_to_draft', true), planOutputs()],
  'push, one GPU app': [onMain('push'), planOutputs()],
  'push, docs only': [onMain('push'), planOutputs(noApps)],
  'push, build failed': [{ ...onMain('push'), inputs: { site_failed: true } }, planOutputs()],
  nightly: [onMain('schedule'), planOutputs({ all_apps: 'true', has_app_batches: 'true', has_browser_batches: 'true', 'composite-site.agent_site_ready': 'true' })],
  'dispatch, scope affected': [dispatch('affected'), planOutputs()],
  'dispatch on main, scope affected': [dispatch('affected', 'none', 'refs/heads/main'), planOutputs()],
  'dispatch, scope all': [dispatch('all'), planOutputs({ all_apps: 'true' })],
  'dispatch, scope gpu': [dispatch('gpu'), planOutputs({ ...noApps, has_gpu_apps: 'true', all_apps: 'true' })],
  'dispatch, scope site, interactions': [dispatch('site', 'interactions'), planOutputs({ ...noApps, has_site: 'true', 'composite-site.agent_site_ready': 'true' })],
  'dispatch, scope site, pipeline': [dispatch('site', 'pipeline'), planOutputs({ ...noApps, has_site: 'true' })],
};
const SITE_RUN = ['composite-site', 'site-runtime', 'site-audit', 'site-e2e', 'site-mobile', 'site-webmcp-interaction', 'site-catalog'];
const MAIN_RETENTION = ['turbo-cache-retention', 'example-cache-retention'];
const PLAN_RUN = ['app-plan', 'workspace-contracts', 'package-tests'];
const DRAFT_PLAN_RUN = ['app-plan', 'workspace-contracts'];
const APP_RUN = ['app-tests', 'browser-e2e', 'browser-e2e-gpu'];
const BATCH_RUN = ['app-tests-batch', 'browser-e2e-batch'];
// What each scenario starts, read off ci.yml by startedJobs. A change to a job
// condition that moves a job in or out of a row changes this table.
const EXPECTED_JOB_GRAPH = {
  // A draft runs unit and build tests; its browser tests run on a dispatch, and package-tests skips doc/changeset/easter-egg-only drafts.
  'draft pull request, one GPU app': [...PLAN_RUN, 'app-tests', 'homepage-easter-egg'],
  'draft pull request opened, docs only': [...DRAFT_PLAN_RUN, 'homepage-easter-egg'],
  'ready pull request, one GPU app': [...PLAN_RUN, ...APP_RUN, ...SITE_RUN, 'homepage-easter-egg', 'ready-ci'],
  'ready pull request, whole catalogue': [...PLAN_RUN, 'full-plan', 'app-tests', ...SITE_RUN, 'browser-e2e', 'homepage-easter-egg', 'ready-ci'],
  'ready pull request over its budget': ['app-plan', 'full-plan-withheld', 'workspace-contracts', 'package-tests', 'app-tests', 'homepage-easter-egg', 'ready-ci'],
  'ready pull request, docs only': [...PLAN_RUN, 'homepage-easter-egg', 'ready-ci'],
  'pull request reopened, one GPU app': [...PLAN_RUN, ...APP_RUN, ...SITE_RUN, 'homepage-easter-egg', 'ready-ci'],
  'pull request converted to draft': [],
  'push, one GPU app': [...PLAN_RUN, ...APP_RUN, ...SITE_RUN, ...MAIN_RETENTION, 'homepage-easter-egg'],
  'push, docs only': [...PLAN_RUN, ...SITE_RUN, ...MAIN_RETENTION, 'homepage-easter-egg'],
  'push, build failed': [...PLAN_RUN, ...APP_RUN, 'homepage-easter-egg'],
  nightly: [...PLAN_RUN, ...APP_RUN, ...BATCH_RUN, ...SITE_RUN, ...MAIN_RETENTION, 'agent-interactions', 'homepage-easter-egg'],
  'dispatch, scope affected': [...PLAN_RUN, ...APP_RUN, ...SITE_RUN, 'homepage-easter-egg'],
  'dispatch on main, scope affected': [...PLAN_RUN, ...APP_RUN, ...SITE_RUN, ...MAIN_RETENTION, 'homepage-easter-egg'],
  'dispatch, scope all': [...PLAN_RUN, ...APP_RUN, ...SITE_RUN, 'homepage-easter-egg'],
  'dispatch, scope gpu': ['app-plan', 'browser-e2e-gpu'],
  'dispatch, scope site, interactions': ['app-plan', ...SITE_RUN, 'agent-interactions', 'homepage-easter-egg'],
  'dispatch, scope site, pipeline': ['app-plan', ...SITE_RUN, 'processing-workflows', 'homepage-easter-egg'],
};

test('every event starts the jobs the job-graph table says, read off ci.yml', async () => {
  const ci = await loadCi();
  const order = Object.keys(ci.jobs);
  const sorted = (ids) => [...ids].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const graph = Object.fromEntries(Object.entries(JOB_GRAPH_SCENARIOS).map(([name, [run, values]]) => [name, startedJobs(ci, run, values)]));
  if (process.env.PRINT_JOB_GRAPH) {
    const short = (id) => id.replace(/^site-/, 's-');
    console.log(`| Run | ${order.map(short).join(' | ')} |\n| --- |${order.map(() => ' :-: |').join('')}`);
    for (const [name, started] of Object.entries(graph)) console.log(`| ${name} | ${order.map((id) => (started.includes(id) ? 'x' : '')).join(' | ')} |`);
  }
  for (const [name, expected] of Object.entries(EXPECTED_JOB_GRAPH)) assert.deepEqual(graph[name], sorted(expected), name);
  assert.deepEqual(Object.keys(graph), Object.keys(EXPECTED_JOB_GRAPH));
});

test('the full planner and actual workflow matrix sizes agree with the ready verifier', async () => {
  const ci = await loadCi();
  const outputs = JSON.parse(execFileSync(process.execPath, ['scripts/app-plan.mjs', '--all', '--batch'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', CI_DRAFT: 'false', GITHUB_EVENT_PATH: '', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' },
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  }));
  const env = {};
  const check = ci.jobs['ready-ci'].steps.find((step) => step.run === 'node scripts/verify-ready-ci.mjs');
  for (const [name, expression] of Object.entries(check.env)) {
    if (!name.startsWith('PLAN_')) continue;
    const key = name.slice(5).toLowerCase();
    assert.equal(expression, '${{ needs.app-plan.outputs.' + key + ' }}');
    assert.equal(ci.jobs['app-plan'].outputs[key], '${{ steps.plan.outputs.' + key + ' }}');
    assert.equal(typeof outputs[key], 'string');
    assert.ok(Buffer.byteLength(name + '=' + outputs[key]) < 128 * 1024, name);
    env[name] = outputs[key];
  }
  const plan = readyPlan(env);
  assert.equal(plan.all_apps, 'true');
  const active = startedJobs(ci, pullRequest('ready_for_review', false), planOutputs(outputs));
  const shards = { include: [{ shard: 1 }, { shard: 2 }] };
  const jobs = [];
  for (const [id, job] of Object.entries(ci.jobs)) {
    if (id === 'ready-ci') continue;
    if (!active.includes(id)) {
      jobs.push({ name: id, conclusion: 'skipped' });
      continue;
    }
    const matrix = job.strategy?.matrix;
    if (!matrix) jobs.push({ name: id, conclusion: 'success' });
    else {
      const rows = matrix.shard ?? (id === 'site-webmcp-interaction' ? shards : JSON.parse(outputs[/outputs\.(\w+)/.exec(matrix)[1]])).include;
      for (const row of rows) jobs.push({ name: `${id} (${row.app ?? row.batch ?? row.shard ?? row})`, conclusion: 'success' });
    }
  }
  verifyReadyCi(plan, JSON.stringify(shards), jobs);
  assert.throws(() => verifyReadyCi(plan, JSON.stringify(shards), jobs.filter(({ name }) => !name.startsWith('browser-e2e ('))), /browser-e2e/);
});

test('the ready gates publish required names only for ready PRs and wait for each possible check', async () => {
  const ci = await loadCi();
  const quality = parse(await readFile(new URL('../.github/workflows/quality.yml', import.meta.url), 'utf8'));
  const policy = JSON.parse(await readFile(new URL('../docs/quality/ready-checks.ruleset.json', import.meta.url), 'utf8'));
  assert.deepEqual(policy.conditions.ref_name, { include: ['refs/heads/main'], exclude: [] });
  assert.deepEqual(policy.bypass_actors, []);
  assert.equal(policy.rules[0].type, 'required_status_checks');
  assert.deepEqual(policy.rules[0].parameters.required_status_checks,
    ['webapps-ci', 'webapps-quality'].map((context) => ({ context, integration_id: 15368 })));
  const ready = "github.event_name == 'pull_request' && github.base_ref == 'main' && !github.event.pull_request.draft && github.event.action != 'converted_to_draft'";
  for (const [name, workflow, excluded] of [
    ['ci', ci, ['turbo-cache-retention', 'example-cache-retention', 'processing-workflows', 'agent-interactions']],
    ['quality', quality, ['maintainability', 'mutation-full']],
  ]) {
    const id = `ready-${name}`;
    const gate = workflow.jobs[id];
    assert.equal(workflow.on.pull_request.paths, undefined);
    assert.equal(workflow.on.pull_request['paths-ignore'], undefined);
    assert.equal(gate.name, `\${{ ${ready} && 'webapps-${name}' || '${name}-inactive' }}`);
    assert.equal(gate.if, `always() && ${ready}`);
    assert.deepEqual([...gate.needs].sort(), Object.keys(workflow.jobs).filter((job) => job !== id && !excluded.includes(job)).sort());
    assert.equal(gate['continue-on-error'], undefined);
    assert.ok(gate.steps.every((step) => !step['continue-on-error']));
    assert.equal(gate.steps.at(-1).if, 'cancelled()');
    assert.equal(gate.steps.at(-1).run, 'exit 1');
    assert.ok(Object.values(workflow.jobs).every((job) => !needsOf(job).includes(id)));
  }
  const check = ci.jobs['ready-ci'].steps.find((step) => step.run === 'node scripts/verify-ready-ci.mjs');
  assert.equal(check.if, undefined);
  const main = parse(await readFile(new URL('../.github/workflows/main-ci.yml', import.meta.url), 'utf8'));
  assert.equal(main.jobs.checks.uses, './.github/workflows/ci.yml');
  for (const permission of ['actions', 'contents']) {
    assert.equal(ci.jobs['ready-ci'].permissions[permission], 'read');
    assert.ok(['read', 'write'].includes(main.jobs.checks.permissions[permission]));
  }
  assert.ok(!startedJobs(ci, { ...pullRequest('synchronize', false), base_ref: 'stack' }, planOutputs()).includes('ready-ci'));
  assert.equal(check.env.WEBMCP_SHARDS, '${{ needs.composite-site.outputs.webmcp_shards }}');
  const qualityGate = quality.jobs['ready-quality'];
  for (const name of qualityGate.needs) {
    assert.equal(quality.jobs[name].strategy, undefined);
    assert.ok(!quality.jobs[name]['continue-on-error']);
  }
  assert.deepEqual(qualityGate.permissions, {});
  const step = qualityGate.steps[0];
  const run = (results) => execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
    env: { RESULTS: JSON.stringify(results) }, stdio: 'pipe',
  });
  const passed = Object.fromEntries(qualityGate.needs.map((job) => [job, { result: 'success' }]));
  assert.equal(run(passed).toString().trim(), 'true');
  for (const name of qualityGate.needs) {
    for (const result of ['failure', 'skipped', 'cancelled', undefined]) {
      assert.throws(() => run({ ...passed, [name]: result && { result } }));
    }
  }
});
