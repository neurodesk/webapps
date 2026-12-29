// A checkpoint is only an optimisation for report-only job measures. Always
// list the runs afresh, and read the budgets and merge gates independently.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkRecords, uniqueJobExecutions } from './ci-measures.mjs';
import { mapLimited } from './github-actions.mjs';

const needsListing = (run) => !['skipped', 'action_required'].includes(run.conclusion);
function key(run) {
  if (run.status !== 'completed' || !Number.isSafeInteger(run.run_attempt)) return null;
  return [run.id, run.head_sha, run.run_attempt, run.updated_at, run.conclusion].join('/');
}

export async function jobEvidence(runs, reads, directory) {
  const jobs = new Map();
  const copies = new Map();
  const wanted = runs.filter(needsListing);
  const file = directory && join(directory, 'jobs.json');
  if (file) {
    try {
      const cached = JSON.parse(await readFile(file, 'utf8'));
      for (const run of wanted) {
        const id = key(run);
        const entry = id && cached[id];
        if (!entry || !Array.isArray(entry.jobs) || entry.jobs.length !== entry.count || !Number.isSafeInteger(entry.copies)) continue;
        jobs.set(run.id, checkRecords('job', entry.jobs));
        copies.set(run.id, entry.copies);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Ignoring unreadable CI usage checkpoint.');
    }
  }
  const restored = jobs.size;
  async function readJobs(list) {
    const missing = list.filter((run) => needsListing(run) && !jobs.has(run.id));
    // Retain completed reads even when another listing runs out of budget.
    const errors = await mapLimited(missing, 6, async (run) => {
      try {
        const rows = checkRecords('job', await reads.listJobs(run.id));
        const executions = uniqueJobExecutions(rows);
        jobs.set(run.id, rows);
        copies.set(run.id, rows.length - executions.length);
      } catch (error) {
        return error;
      }
    });
    const failed = errors.find(Boolean);
    if (failed) throw failed;
  }
  const coverage = () => ({
    expected: wanted.length,
    missing: wanted.filter((run) => !jobs.has(run.id)).map((run) => run.id),
    restored,
    copied: wanted.reduce((sum, run) => sum + (copies.get(run.id) ?? 0), 0),
  });
  async function save() {
    if (!file) return;
    const completed = {};
    for (const run of wanted) {
      const id = key(run);
      const rows = jobs.get(run.id);
      if (id && rows) completed[id] = { jobs: rows, count: rows.length, copies: copies.get(run.id) };
    }
    await mkdir(directory, { recursive: true });
    await writeFile(file, JSON.stringify(completed));
  }
  return { jobs, readJobs, save, coverage };
}
