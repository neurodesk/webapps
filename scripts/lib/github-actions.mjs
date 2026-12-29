import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { catalogueSelected, LARGE_RUN_JOBS, PLAN_JOBS } from './ci-usage.mjs';

// Read-only GitHub Actions queries through the authenticated `gh` CLI.

const execFileAsync = promisify(execFile);
export const REPOSITORY = process.env.GITHUB_REPOSITORY || 'neurodesk/webapps';

// One `gh` process. Aborting `signal` kills it.
async function execGh(args, { signal } = {}) {
  const { stdout } = await execFileAsync('gh', args, { maxBuffer: 512 * 1024 * 1024, signal, killSignal: 'SIGKILL' });
  return stdout;
}

// GitHub answers large job listings with an occasional 502 or drops the
// connection, which `gh` words in several ways; retry those.
// Each attempt is one call of `send`.
const RETRYABLE = /HTTP 5\d\d|timed out|timeout|ECONNRESET|connection reset|stream error|\bEOF\b|broken pipe|TLS handshake/i;
async function retried(send, args, attempts = 4) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send(args);
    } catch (error) {
      if (attempt >= attempts || !RETRYABLE.test(error.stderr ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

const gh = (args) => retried(execGh, args);

// Every item `jq` selects across all pages, one JSON value per line.
async function paginated(path, jq) {
  const out = await gh(['api', '--paginate', path, '--jq', jq]);
  return out.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// A time as the API's `created` filter takes it, to the second.
const stamp = (time) => new Date(time).toISOString().replace(/\.\d+Z$/, 'Z');

// Workflow runs of `workflow` (file name), newest first, created on or after `since` (YYYY-MM-DD).
function listRuns({ workflow = 'ci.yml', since, event, branch, limit = 1000 }) {
  const query = new URLSearchParams({ per_page: '100', created: `>=${since}` });
  if (event) query.set('event', event);
  if (branch) query.set('branch', branch);
  return paginated(`repos/${REPOSITORY}/actions/workflows/${workflow}/runs?${query}`, '.workflow_runs[] | @json')
    .then((runs) => runs.slice(0, limit));
}

// Nightlies, PRs, dispatches and older pushes use ci.yml. New pushes
// appear only on the reusable workflow's caller, main-ci.yml.
export async function listCiRuns(options) {
  const requests = [listRuns(options)];
  if (!options.event || options.event === 'push') {
    requests.push(listRuns({ ...options, workflow: 'main-ci.yml', event: 'push' }));
  }
  return (await Promise.all(requests)).flat();
}

// Completed and running runs of every workflow created in [since, until), as
// the fields a usage report reads. The API returns at most 1,000 runs per
// query, so the range is read in two-hour windows.
// A run as the usage report reads it: pull requests as numbers, the head
// repository as its full name (scripts/lib/ci-usage.mjs, pullRequestOf).
const RUN_FIELDS = '{id, name, path, event, status, conclusion, run_attempt, head_branch, head_sha, created_at, run_started_at, updated_at, pull_requests: [.pull_requests[].number], head_repository: .head_repository.full_name}';

export async function listAllRuns({ since, until, windowHours = 2 }) {
  const fields = RUN_FIELDS;
  const runs = new Map();
  async function readWindow(from, to) {
    const query = new URLSearchParams({ per_page: '100', created: `${stamp(from)}..${stamp(to)}` });
    const listed = await paginated(`repos/${REPOSITORY}/actions/runs?${query}`, `.workflow_runs[] | ${fields} | @json`);
    if (listed.length >= 1000) {
      if (to - from < 1000) throw new Error(`Workflow search saturated at ${stamp(from)}`);
      const mid = from + Math.floor((to - from) / 2000) * 1000;
      await readWindow(from, mid);
      await readWindow(mid + 1000, to);
      return;
    }
    for (const run of listed) runs.set(run.id, run);
  }
  for (let from = since.getTime(); from < until.getTime(); from += windowHours * 3600e3) {
    await readWindow(from, Math.min(from + windowHours * 3600e3, until.getTime()) - 1000);
  }
  return [...runs.values()];
}

// Pull request runs of one branch, restricted to a time window or exact head,
// in the usage report's shape. Forks share branch names; pullRequestOf tells
// their runs apart.
export function listPullRequestRuns({ branch, since, workflow = 'ci.yml', head }) {
  const query = new URLSearchParams({ per_page: '100', event: 'pull_request', branch });
  if (since) query.set('created', `>=${stamp(since)}`);
  if (head) query.set('head_sha', head);
  return paginated(`repos/${REPOSITORY}/actions/workflows/${workflow}/runs?${query}`, `.workflow_runs[] | ${RUN_FIELDS} | @json`);
}

// The names of a pull request's labels as they are now, not as the event that
// started the run saw them, so a re-run sees a label added since.
export async function pullRequestLabels(number) {
  return JSON.parse(await gh(['api', `repos/${REPOSITORY}/pulls/${number}`, '--jq', '[.labels[].name]']));
}

// Usually one request. The planner may be on a later page of a partial rerun.
export async function jobScope(runId) {
  let metadata = 0;
  for (let page = 1; ; page++) {
    const path = `${jobsPath(runId)}&page=${page}`;
    const { count, plans, names } = JSON.parse(await gh(['api', path, '--jq', '{count: .total_count, plans: [.jobs[] | select(.name == "app-plan")], names: [.jobs[].name]}']));
    if (!Number.isSafeInteger(count)) throw new Error('Missing job count');
    metadata += names.filter((name) => PLAN_JOBS.includes(name)).length;
    const whole = catalogueSelected(plans);
    if (whole !== undefined || page * 30 >= count) {
      return { count, whole: whole ?? count - metadata >= LARGE_RUN_JOBS, pages: page };
    }
  }
}

// Stop once the caller has positive evidence. A full plan can have
// hundreds of jobs, and a partial re-run may put the marker on a later page.
export async function jobOutcomes(runId, enough) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const fields = '.jobs[] | {name, conclusion, steps: (if .name == "app-plan" or .name == "workspace-contracts" then .steps else null end)} | @json';
    const out = await gh(['api', `${jobsPath(runId)}&page=${page}`, '--jq', fields]);
    const batch = out.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    jobs.push(...batch);
    if (batch.length < 30 || enough(jobs)) return jobs;
  }
}

// The jobs of a run's latest attempt. Pages of 100 jobs can fail with a steady
// HTTP 502 for some full-catalog runs; pages of 30 do not.
const jobsPath = (runId, perPage = 30, filter = 'latest') => `repos/${REPOSITORY}/actions/runs/${runId}/jobs?per_page=${perPage}&filter=${filter}`;
const MEASURE_JOB_FIELDS = '{id, name, status, conclusion, run_attempt, created_at, started_at, completed_at, runner_name, steps: (if .name == "app-plan" or .name == "checks / app-plan" then .steps else null end)}';

// Unlike filtered workflow searches, a run's jobs are not limited to 1,000.
// The same ID can straddle pages. Never certify a partial or changing snapshot.
class UnstableListing extends Error {}

export async function readJobPages(size, fetchPage, attempts = 1) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await jobSnapshot(size, fetchPage);
    } catch (error) {
      if (!(error instanceof UnstableListing) || attempt >= attempts) throw error;
    }
  }
}

async function jobSnapshot(size, fetchPage) {
  const jobs = new Map();
  let expected;
  for (let page = 1; ; page++) {
    const { total, items } = await fetchPage(page);
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(items)) throw new Error('Invalid jobs listing');
    expected ??= total;
    if (expected !== total) throw new UnstableListing(`Job count changed from ${expected} to ${total}`);
    const before = jobs.size;
    for (const job of items) {
      if (!Number.isSafeInteger(job?.id)) throw new Error('Missing job id');
      jobs.set(job.id, job);
    }
    if (jobs.size === total) return [...jobs.values()];
    if (items.length < size || jobs.size <= before || jobs.size > total) {
      throw new UnstableListing(`Received ${jobs.size} distinct jobs of ${total} on page ${page}`);
    }
  }
}
// Keep matrix names stable across the two workflows for both history reports.
export async function listCiJobs(runId) {
  const jobs = await paginated(jobsPath(runId), '.jobs[] | @json');
  return jobs.map((job) => ({ ...job, name: job.name.replace(/^checks \/ /, '') }));
}

// A job's plain-text log, or '' once GitHub has expired it.
export async function jobLog(jobId) {
  try {
    return await gh(['api', '--allow-escape-sequences', `repos/${REPOSITORY}/actions/jobs/${jobId}/logs`]);
  } catch {
    return '';
  }
}

// Merged pull requests, newest first.
export async function mergedPullRequests({ limit, numbers }) {
  const fields = 'number,title,mergedAt,mergeCommit,baseRefName';
  if (numbers) {
    return Promise.all(numbers.map(async (number) => JSON.parse(await gh(['pr', 'view', String(number), '--repo', REPOSITORY, '--json', fields]))));
  }
  return JSON.parse(await gh(['pr', 'list', '--repo', REPOSITORY, '--state', 'merged', '--base', 'main', '--limit', String(limit), '--json', fields]));
}

// Runs `task` over `items`, at most `width` at a time, keeping order.
export async function mapLimited(items, width, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return results;
}

// The search of merged pull requests, one page of 100 per request.
const MERGED_PULL_REQUESTS = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number createdAt mergedAt mergeCommit { oid } headRefName headRepository { nameWithOwner } } }
  }
}`;

// The reads of report-only measures, through one runner that charges every
// request before it sends it. Each page and each retry is one `gh` process and
// one request; listings are read a page at a time for that. Once `cap`
// requests were sent, `deadline` (a time in milliseconds) passed or a request
// failed, every further read rejects without sending, with the reason. The
// deadline also kills the `gh` processes still running. `requests()` counts
// the requests sent.
export function limitedReads({ cap, deadline, timeLimitMinutes, reserve = 0 }) {
  let sent = 0;
  let stop = null;
  const controller = new AbortController();
  setTimeout(() => {
    stop ??= `the time limit of ${timeLimitMinutes} minutes was reached`;
    controller.abort();
  }, Math.max(0, deadline - Date.now())).unref();

  async function charge(args) {
    if (!stop && Date.now() >= deadline) stop = `the time limit of ${timeLimitMinutes} minutes was reached`;
    if (!stop && sent >= cap) stop = `the request cap of ${cap} was reached`;
    if (stop) throw new Error(stop);
    sent += 1;
    try {
      return await execGh(args, { signal: controller.signal });
    } catch (error) {
      throw controller.signal.aborted ? new Error(stop) : error;
    }
  }
  // Background collection shares the repository token with production and
  // PRs. Check the live allowance every 50 calls, once across all readers.
  let allowance = 0;
  let checking;
  async function refreshAllowance() {
    const left = Number(await charge(['api', 'rate_limit', '--jq', '.resources.core.remaining']));
    if (!Number.isSafeInteger(left) || left <= reserve) {
      stop = `preserving ${reserve} API requests for other workflows`;
      throw new Error(stop);
    }
    allowance = Math.min(left - reserve, 50);
  }
  async function send(args) {
    if (reserve) {
      while (!allowance) {
        checking ??= refreshAllowance().finally(() => { checking = null; });
        await checking;
      }
      allowance--;
    }
    return charge(args);
  }
  // A refused request is likely to be followed by more: after the first, send none.
  async function request(args) {
    try {
      return await retried(send, args);
    } catch (error) {
      stop ??= (error.stderr || error.message || String(error)).trim().split('\n')[0];
      throw error;
    }
  }

  // Every item of a listing, `map` applied, one page per request.
  async function pages(path, key, map, sendPage = request) {
    const size = Number(new URLSearchParams(path.split('?')[1]).get('per_page'));
    const getPage = async (page) => JSON.parse(await sendPage(['api', `${path}&page=${page}`, '--jq', `{total: .total_count, items: [.${key}[] | ${map}]} | @json`]));
    if (key === 'jobs') return readJobPages(size, getPage, 3);
    const items = [];
    for (let page = 1; ; page += 1) {
      const { total, items: more } = await getPage(page);
      if (!Number.isSafeInteger(total) || !Array.isArray(more)) throw new Error(`the API answered ${path} without a listing`);
      items.push(...more);
      if (items.length >= total) return items;
      if (more.length < size || items.length >= 1000) throw new Error(`Incomplete workflow search: ${items.length} of ${total} runs`);
    }
  }

  return {
    requests: () => sent,
    // Runs of `workflow` (file name) created at or after `since`, in the usage report's shape.
    listRuns({ workflow, since }) {
      const query = new URLSearchParams({ per_page: '100', created: `>=${stamp(since)}` });
      return pages(`repos/${REPOSITORY}/actions/workflows/${workflow}/runs?${query}`, 'workflow_runs', RUN_FIELDS);
    },
    // The runs of every workflow on one head branch created in [since, until),
    // in the usage report's shape. Forks share branch names; ofPullRequest
    // tells their runs apart.
    listBranchRuns({ branch, since, until }) {
      const query = new URLSearchParams({ per_page: '100', branch, created: `${stamp(since)}..${stamp(new Date(until).getTime() - 1000)}` });
      return pages(`repos/${REPOSITORY}/actions/runs?${query}`, 'workflow_runs', RUN_FIELDS);
    },
    // Try pages of 100 jobs first to stay under the daily request cap on large
    // whole-catalogue runs; fall back to pages of 30 on a gateway/transport error.
    async listJobs(runId) {
      try {
        return await pages(jobsPath(runId, 100, 'all'), 'jobs', MEASURE_JOB_FIELDS, send);
      } catch (error) {
        // An in-flight release can add jobs between pages. Don't suppress
        // independent listings when that one snapshot remains unstable.
        if (error instanceof UnstableListing) throw error;
        if (stop || !RETRYABLE.test(error.stderr ?? '')) {
          stop ??= (error.stderr || error.message || String(error)).trim().split('\n')[0];
          throw error;
        }
        return pages(jobsPath(runId, 30, 'all'), 'jobs', MEASURE_JOB_FIELDS);
      }
    },
    // Pull requests merged into main in [since, until), as { number,
    // repository, branch, createdAt, mergedAt, mergeCommit }.
    async mergedPullRequests({ since, until }) {
      const q = `repo:${REPOSITORY} is:pr is:merged base:main merged:${stamp(since)}..${stamp(new Date(until).getTime() - 1000)}`;
      const found = [];
      for (let after = null; ;) {
        const args = ['api', 'graphql', '-f', `query=${MERGED_PULL_REQUESTS}`, '-f', `q=${q}`, '--jq', '.data.search | {hasNextPage: .pageInfo.hasNextPage, next: .pageInfo.endCursor, items: .nodes} | @json'];
        if (after) args.push('-f', `after=${after}`);
        const { hasNextPage, next, items } = JSON.parse(await request(args));
        if (!Array.isArray(items) || typeof hasNextPage !== 'boolean') throw new Error('the API answered the pull request search without a listing');
        if (hasNextPage && (typeof next !== 'string' || !next)) throw new Error('the API announced another page of the pull request search without a cursor');
        found.push(...items);
        // The search finds at most 1,000 results.
        if (!hasNextPage) break;
        if (found.length >= 1000) throw new Error('Incomplete merged pull request search at 1,000 results');
        after = next;
      }
      return found.map((pullRequest) => ({
        number: pullRequest?.number,
        repository: pullRequest?.headRepository?.nameWithOwner ?? null,
        branch: pullRequest?.headRefName,
        createdAt: pullRequest?.createdAt,
        mergedAt: pullRequest?.mergedAt,
        mergeCommit: pullRequest?.mergeCommit?.oid,
      }));
    },
  };
}
