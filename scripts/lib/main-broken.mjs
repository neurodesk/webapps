import { numeric, plain, sanitize } from './nightly-failures.mjs';

// One open issue while main's build is broken. main-ci runs this right after its build job: a
// failed build opens the issue, further failures leave it alone, and the next good build closes it.

export const MARKER = '<!-- main-broken -->';
const LOG_LINES = 15;
// A whole build log is over 2.5 MB, and the error is near its end.
const LOG_LIMIT = 32 * 1024 * 1024;

// The lines before the last error annotation, which is where the failed step stopped. What follows
// is the clean-up of the other steps.
export function failureLines({ text }) {
  const lines = text.split('\n').map(line => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '').trimEnd()).filter(Boolean);
  const error = lines.findLastIndex(line => line.startsWith('##[error]'));
  const end = error < 0 ? lines.length : error + 1;
  return sanitize(lines.slice(Math.max(0, end - LOG_LINES), end).join('\n'), 4000);
}

async function describeFailure({ client, repository, sha, runId, attempt }) {
  const runUrl = `https://github.com/${repository}/actions/runs/${runId}/attempts/${attempt}`;
  const lines = [`The \`main-ci\` build failed on ${sha}, so new pushes to \`main\` are not deployed.`, '', `- [Failed run](${runUrl})`];
  // The issue is the alert. Missing details must not stop it.
  try {
    const { commit } = await client.request(`/commits/${sha}`);
    const title = commit.message.split('\n')[0];
    const pull = title.match(/ \(#(\d+)\)$/);
    lines.push(`- Commit: ${plain(pull ? title.slice(0, pull.index) : title)}${pull ? ` (#${pull[1]})` : ''}`);
    const jobs = await client.list(`/actions/runs/${runId}/attempts/${attempt}/jobs`, 'jobs');
    const job = jobs.find(({ name }) => name === 'build');
    const step = job.steps.find(({ conclusion }) => conclusion === 'failure');
    if (step) lines.push(`- Failed step: ${plain(step.name)}`);
    const log = await client.request(`/actions/jobs/${numeric(job.id)}/logs`, { logs: true, logLimit: LOG_LIMIT });
    lines.push('', '<pre>', failureLines(log), '</pre>');
    if (log.truncated) lines.push('', 'The log was too long to read to its end, so these lines may not show the error.');
  } catch (error) {
    lines.push('', `Some details are unavailable: ${plain(error.message)}.`);
  }
  lines.push('', 'The commit that broke it may be an earlier one, or two pull requests that only fail together. This issue closes when the build passes again.');
  return lines.join('\n');
}

export async function reportMainBuild({ client, repository, result, sha, runId, attempt }) {
  if (!['success', 'failure'].includes(result)) throw new Error(`Unexpected build result: ${result}`);
  // A retry of an older commit says nothing about main now.
  if (Number(attempt) > 1 && (await client.request('/commits/main')).sha !== sha) return { skipped: 'Retry of an older commit' };
  const issues = await client.list('/issues?state=open&creator=github-actions%5Bbot%5D');
  const open = issues.find(issue => !issue.pull_request && issue.user?.login === 'github-actions[bot]' && issue.body?.startsWith(MARKER));
  if (result === 'failure') {
    if (open) return { issue: open.number, alreadyOpen: true };
    const body = `${MARKER}\n${await describeFailure({ client, repository, sha, runId: numeric(runId), attempt: numeric(attempt) })}`;
    const created = await client.request('/issues', { method: 'POST', body: { title: 'main is broken: the main-ci build fails', body } });
    return { issue: created.number, opened: true };
  }
  if (!open) return { healthy: true };
  await client.request(`/issues/${numeric(open.number)}/comments`, { method: 'POST', body: { body: `The build passes again on ${sha}.` } });
  await client.request(`/issues/${numeric(open.number)}`, { method: 'PATCH', body: { state: 'closed', state_reason: 'completed' } });
  return { issue: open.number, closed: true };
}
