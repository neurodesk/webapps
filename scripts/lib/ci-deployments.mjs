// GitHub's jobs API lists carried jobs again on a partial retry. A release
// needs a complete passing attempt. Runner minutes use distinct executions.
import { percentile } from './ci-minutes.mjs';

const publication = /^(?:publish \/ )?(?:release \/ )?(deploy|(?:deploy|verify)-workers \(([^, )]+).*|check-main)$/;
const publicationFailure = /^(?:publish \/ )?(?:release \/ )?(deploy|(?:deploy|verify)-workers \(([^, )]+).*|check-main|record-publication|require-fresh-check)$/;
const app = /^(?:checks \/ )?((?:app-tests|browser-e2e)(?:-batch)?) \(/;
const seconds = (start, end) => (Date.parse(end) - Date.parse(start)) / 1000;
const stats = (values) => ({ count: values.length, median: percentile(values, 0.5), p90: percentile(values, 0.9) });

function probes(jobs, nested, pattern = publication) {
  const found = [];
  for (const job of jobs) {
    if (nested !== job.name.startsWith('publish / ')) continue;
    const match = pattern.exec(job.name);
    if (match) found.push({ ...job, kind: match[1].split(' ')[0], site: match[2] });
  }
  return found;
}

export function verifiedAt(jobs, nested) {
  const times = [];
  for (const [attempt, checks] of Map.groupBy(probes(jobs, nested), (job) => job.run_attempt)) {
    if (!checks.every((job) => job.conclusion === 'success' && job.completed_at)) continue;
    if (!checks.some((job) => job.kind === 'deploy')) continue;
    if (attempt && checks.some((job) => job.name.includes('release / ')) && !checks.some((job) => job.kind === 'check-main')) continue;
    const deployed = checks.filter((job) => job.kind === 'deploy-workers').map((job) => job.site);
    const verified = checks.filter((job) => job.kind === 'verify-workers').map((job) => job.site);
    if (nested && !verified.length) continue;
    // A current run must include the hub and one browser probe per worker
    // catalogue. Older compact reports kept only the Pages and probe jobs.
    if (attempt || deployed.length) {
      if (!deployed.includes('hub') || !verified.length || verified.includes('hub')) continue;
      if (deployed.length !== verified.length + 1 || verified.some((id) => !deployed.includes(id))) continue;
      if (new Set(verified).size !== verified.length || new Set(deployed).size !== deployed.length) continue;
    }
    times.push(checks.map((job) => job.completed_at).sort().at(-1));
  }
  return times.sort()[0];
}

// Half-open intervals: a job ending as another starts adds no concurrency.
function activity(jobs) {
  const edges = jobs.filter((job) => job.started_at !== job.completed_at)
    .flatMap((job) => [[Date.parse(job.started_at), 1], [Date.parse(job.completed_at), -1]]);
  if (!edges.length) return { peak: 0, idle: 0 };
  edges.sort(([a, left], [b, right]) => a - b || left - right);
  let active = 0;
  let peak = 0;
  let idle = 0;
  let previous = edges[0][0];
  for (const [time, delta] of edges) {
    if (!active) idle += time - previous;
    active += delta;
    peak = Math.max(peak, active);
    previous = time;
  }
  return { peak, idle: idle / 1000 };
}

export function deploymentTimings(runs, jobs) {
  const waits = new Map();
  const record = (key, from, to) => {
    const value = seconds(from, to);
    if (!Number.isFinite(value) || value < 0) return;
    if (!waits.has(key)) waits.set(key, []);
    waits.get(key).push(value);
  };
  const large = [];
  const failed = [];
  let incomplete = 0;
  for (const run of runs) {
    const push = run.event === 'push' && ['ci', 'main-ci'].includes(run.name);
    if (run.head_branch !== 'main' || (!push && run.name !== 'deploy-github-pages')) continue;
    const list = jobs.get(run.id) ?? [];
    const latest = list.filter((job) => !run.run_attempt || job.run_attempt === run.run_attempt);
    if (probes(latest, push, publicationFailure).some((job) => ['failure', 'timed_out', 'cancelled'].includes(job.conclusion))) failed.push(run.id);
    if (!push) continue;
    // Use the original attempt to keep a retry delay out of the queue data.
    const first = list.filter((job) => (job.run_attempt ?? 1) === 1);
    const guard = first.find((job) => job.name === 'publish / release / check-main');
    const prep = first.find((job) => job.name === 'publish / build');
    if (guard?.runner_name && prep?.conclusion === 'success') {
      record('After preparation to guard creation', prep.completed_at, guard.created_at);
      record('check-main queue', guard.created_at, guard.started_at);
    }
    const linux = first.filter((job) => app.test(job.name));
    if (linux.length <= 40) continue;
    if (linux.some((job) => !job.runner_name || !['success', 'failure', 'timed_out'].includes(job.conclusion)
      || !(seconds(job.started_at, job.completed_at) >= 0))) {
      incomplete++;
      continue;
    }
    large.push(activity(linux));
    for (const job of linux) record(`${app.exec(job.name)[1]} queue`, job.created_at, job.started_at);
    for (const job of first) {
      if (job.runner_name && /^(?:checks \/ )?site-/.test(job.name)) record('Site checks queue', job.created_at, job.started_at);
    }
  }
  return {
    waits: Object.fromEntries([...waits].map(([name, values]) => [name, stats(values)])),
    incomplete, peak: large.length ? Math.max(...large.map((row) => row.peak)) : null,
    idle: stats(large.map((row) => row.idle)), failed,
  };
}
