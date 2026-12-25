#!/usr/bin/env node
// A successful run and its actual test steps are authoritative. The log
// only supplies the input fingerprint that GitHub's jobs listing lacks.
// No previous job's files, caches, outputs or scripts are loaded.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Job -> its workflow and the steps that must have passed in the draft.
const suites = new Map([
  ['workspace-contracts', ['ci.yml', 'Run every repository contract test', 'Lint every workspace package']],
  ['package-tests (general)', ['ci.yml', 'Check native tract conversion', 'Test the shared packages every app is built from']],
  ['package-tests (numerical)', ['ci.yml', 'Test the shared packages every app is built from']],
  ['correctness', ['quality.yml', 'Run pnpm lint:correctness', 'Run pnpm check:test-quality']],
  ['unused-code', ['quality.yml', 'Run pnpm quality:unused']],
  ['dependencies', ['quality.yml', 'Run pnpm check:dependencies']],
]);

export async function identity(event, env, tools, get, onSkip) {
  const skip = (reason) => {
    onSkip?.(reason);
    return null;
  };
  const pr = event.pull_request;
  if (env.GITHUB_EVENT_NAME !== 'pull_request' || !pr) return skip('missing pull request');
  if (env.GITHUB_RUN_ATTEMPT !== '1') return skip('rerun');
  if (!pr.draft && event.action !== 'ready_for_review') return skip('already ready');
  if (pr.labels?.some(({ name }) => name === 'full-ci')) return skip('full-ci requested');
  if (pr.head.repo?.full_name !== env.GITHUB_REPOSITORY || pr.base.repo?.full_name !== env.GITHUB_REPOSITORY) return skip('different repository');
  if (pr.base.ref !== 'main' || env.GITHUB_REF !== `refs/pull/${pr.number}/merge`) return skip('unexpected base or merge ref');
  if (!Number.isSafeInteger(pr.user?.id) || !pr.user.login) return skip('missing PR author');
  const commits = { head: pr.head.sha, base: pr.base.sha, merge: env.GITHUB_SHA, workflow: env.GITHUB_WORKFLOW_SHA };
  for (const [name, sha] of Object.entries(commits)) {
    if (!/^[a-f0-9]{40}$/.test(sha)) return skip(`invalid ${name} SHA`);
  }
  const job = env.GITHUB_JOB === 'package-tests' ? `package-tests (${env.CI_PACKAGE_SHARD})` : env.GITHUB_JOB;
  if (!suites.has(job)) return skip('unknown job or shard');
  const runner = ['ImageOS', 'ImageVersion', 'RUNNER_OS', 'RUNNER_ARCH'];
  const missing = runner.find((name) => !env[name]);
  if (missing) return skip(`missing ${missing}`);
  const fields = [env.GITHUB_REPOSITORY, pr.number, pr.user.id, ...Object.values(commits), job, ...runner.map((name) => env[name]), ...tools];
  if (!fields.every(Boolean)) return skip('incomplete PR or tool versions');
  // The event's author_association can be absent even for a repository
  // admin. Verify the author's current access on both draft and promotion.
  let access;
  try {
    access = await get(`collaborators/${encodeURIComponent(pr.user.login)}/permission`);
  } catch {
    return skip('author permission lookup failed');
  }
  if (access?.user?.id !== pr.user.id || !['write', 'admin'].includes(access.permission)) {
    return skip('author write access unverified');
  }
  return {
    job, number: pr.number, merge: env.GITHUB_SHA, repository: env.GITHUB_REPOSITORY, head: pr.head.sha, base: pr.base.sha,
    key: createHash('sha256').update(JSON.stringify(fields)).digest('hex'),
  };
}

export async function passingDraft(input, get, now = Date.now()) {
  const { head, base, repository, number, job, key } = input;
  const [workflow, ...steps] = suites.get(job);
  const { workflow_runs: runs } = await get(`workflows/${workflow}/runs?event=pull_request&status=success&head_sha=${head}&per_page=20`);
  const run = runs.find((candidate) => candidate.event === 'pull_request' && candidate.conclusion === 'success'
    && candidate.status === 'completed' && candidate.run_attempt === 1 && candidate.path === `.github/workflows/${workflow}`
    && candidate.head_sha === head && candidate.head_repository?.full_name === repository
    && candidate.repository?.full_name === repository && candidate.pull_requests?.length === 1
    && candidate.pull_requests[0].number === number && candidate.pull_requests[0].base.sha === base
    && candidate.pull_requests[0].head.sha === head && Number.isSafeInteger(candidate.id)
    && Date.parse(candidate.created_at) > now - 86400_000 && Date.parse(candidate.updated_at) <= now);
  if (!run) return null;
  // Drafts normally fit in one page. Missing or ambiguous evidence reruns the suite.
  const { jobs } = await get(`runs/${run.id}/attempts/1/jobs?per_page=30`);
  const matches = jobs.filter((entry) => entry.name === job);
  if (matches.length !== 1) return null;
  const [entry] = matches;
  if (!entry.runner_name || entry.conclusion !== 'success' || entry.run_id !== run.id || !Number.isSafeInteger(entry.id)) return null;
  for (const name of [`Check draft validation (draft, ${input.merge})`, ...steps]) {
    if (!entry.steps.some((step) => step.name === name && step.conclusion === 'success')) return null;
  }
  const log = await get(`jobs/${entry.id}/logs`, true);
  const keys = [...log.matchAll(/^(?:[\dT:.-]+Z )?Validated draft inputs ([a-f0-9]{64})\r?$/gm)];
  return keys.length === 1 && keys[0][1] === key ? run.id : null;
}

async function main(env) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') return;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const explain = (reason) => console.log(`Draft reuse unavailable (${reason}). Running the suite.`);
  const version = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).trim();
  if (version('git', 'rev-parse', 'HEAD') !== env.GITHUB_SHA) return explain('checkout differs from merge SHA');
  const tools = [process.version, version('pnpm', '--version'), version('git', '--version'),
    version('cc', '--version'), version('make', '--version'), version('dpkg-query', '-W', 'zlib1g-dev')];
  const signal = AbortSignal.timeout(20_000);
  const get = async (path, log) => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' }, signal,
    });
    if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
    return log ? response.text() : response.json();
  };
  const input = await identity(event, env, tools, get, explain);
  if (!input) return;
  if (event.pull_request.draft) {
    console.log(`Validated draft inputs ${input.key}`);
    return;
  }
  const run = await passingDraft(input, (path, log) => get(`actions/${path}`, log));
  const reuse = Boolean(run) && env.DRAFT_REUSE !== 'observe';
  const detail = run ? `Matched successful draft run ${run}.${reuse ? ' Reusing its result.' : ' Observation only.'}` : 'No identical successful draft. Running the suite.';
  console.log(detail);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${input.job} — ${detail}\n`);
  if (reuse) appendFileSync(env.GITHUB_OUTPUT, 'reuse=true\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env).catch(() => console.log('Could not verify draft inputs. Running the suite.'));
}
