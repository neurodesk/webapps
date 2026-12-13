#!/usr/bin/env node
// A successful run and its actual test steps are authoritative. The log
// only supplies the input fingerprint that GitHub's jobs listing lacks.
// No previous job's files, caches, outputs or scripts are loaded.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const suites = new Map([
  ['workspace-contracts', ['Run every repository contract test', 'Lint every workspace package']],
  ['package-tests (general)', ['Check native tract conversion', 'Test the shared packages every app is built from']],
  ['package-tests (numerical)', ['Test the shared packages every app is built from']],
]);

export function identity(event, env, tools) {
  const pr = event.pull_request;
  if (env.GITHUB_EVENT_NAME !== 'pull_request' || env.GITHUB_RUN_ATTEMPT !== '1' || !pr
    || !['MEMBER', 'OWNER', 'COLLABORATOR'].includes(pr.author_association)
    || pr.head.repo?.full_name !== env.GITHUB_REPOSITORY || pr.base.repo?.full_name !== env.GITHUB_REPOSITORY
    || pr.base.ref !== 'main' || env.GITHUB_REF !== `refs/pull/${pr.number}/merge`
    || (!pr.draft && event.action !== 'ready_for_review') || pr.labels?.some(({ name }) => name === 'full-ci')
    || ![pr.head.sha, pr.base.sha, env.GITHUB_SHA, env.GITHUB_WORKFLOW_SHA].every((sha) => /^[a-f0-9]{40}$/.test(sha))) return null;
  const job = env.GITHUB_JOB === 'package-tests' ? `package-tests (${env.CI_PACKAGE_SHARD})` : env.GITHUB_JOB;
  const fields = [env.GITHUB_REPOSITORY, pr.number, pr.head.sha, pr.base.sha, env.GITHUB_SHA,
    env.GITHUB_WORKFLOW_SHA, job, env.ImageOS, env.ImageVersion, env.RUNNER_OS, env.RUNNER_ARCH, ...tools];
  if (!suites.has(job) || !fields.every(Boolean)) return null;
  return {
    job, number: pr.number, merge: env.GITHUB_SHA, repository: env.GITHUB_REPOSITORY, head: pr.head.sha, base: pr.base.sha,
    key: createHash('sha256').update(JSON.stringify(fields)).digest('hex'),
  };
}

export async function passingDraft(input, get, now = Date.now()) {
  const { head, base, repository, number, job, key } = input;
  const { workflow_runs: runs } = await get(`workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${head}&per_page=20`);
  const run = runs.find((candidate) => candidate.event === 'pull_request' && candidate.conclusion === 'success'
    && candidate.status === 'completed' && candidate.run_attempt === 1 && candidate.path === '.github/workflows/ci.yml'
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
  for (const name of [`Check draft validation (draft, ${input.merge})`, ...suites.get(job)]) {
    if (!entry.steps.some((step) => step.name === name && step.conclusion === 'success')) return null;
  }
  const log = await get(`jobs/${entry.id}/logs`, true);
  const keys = [...log.matchAll(/^(?:[\dT:.-]+Z )?Validated draft inputs ([a-f0-9]{64})\r?$/gm)];
  return keys.length === 1 && keys[0][1] === key ? run.id : null;
}

async function main(env) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') return;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  if (!identity(event, env, [])) return;
  const version = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).trim();
  if (version('git', 'rev-parse', 'HEAD') !== env.GITHUB_SHA) return;
  const tools = [process.version, version('pnpm', '--version'), version('git', '--version'),
    version('cc', '--version'), version('make', '--version'), version('dpkg-query', '-W', 'zlib1g-dev')];
  const input = identity(event, env, tools);
  if (!input) return;
  if (event.pull_request.draft) {
    console.log(`Validated draft inputs ${input.key}`);
    return;
  }
  const signal = AbortSignal.timeout(20_000);
  const run = await passingDraft(input, async (path, log) => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${input.repository}/actions/${path}`, {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' }, signal,
    });
    if (!response.ok) throw new Error(`Actions returned ${response.status}`);
    return log ? response.text() : response.json();
  });
  const reuse = Boolean(run) && env.DRAFT_REUSE !== 'observe';
  const detail = run ? `Matched successful draft run ${run}.${reuse ? ' Reusing its result.' : ' Observation only.'}` : 'No identical successful draft. Running the suite.';
  console.log(detail);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${input.job} — ${detail}\n`);
  if (reuse) appendFileSync(env.GITHUB_OUTPUT, 'reuse=true\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env).catch(() => console.log('Could not verify draft inputs. Running the suite.'));
}
