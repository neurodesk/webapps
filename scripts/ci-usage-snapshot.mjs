#!/usr/bin/env node
// Move completed work out of the daily report's request window. An incomplete
// snapshot only leaves more to fetch at the next checkpoint or final report.
import { jobEvidence } from './lib/ci-snapshot.mjs';
import { limitedReads, listAllRuns } from './lib/github-actions.mjs';

const until = new Date();
const since = new Date(until);
since.setUTCHours(0, 0, 0, 0);
const reads = limitedReads({ cap: 550, reserve: 500, deadline: Date.now() + 10 * 60e3, timeLimitMinutes: 10 });
const runs = (await listAllRuns({ since, until })).filter((run) => run.status === 'completed');
const snapshot = await jobEvidence(runs, reads, process.env.CI_USAGE_DIRECTORY);
try {
  await snapshot.readJobs(runs);
} catch (error) {
  console.warn(`Partial snapshot: ${error.message.split('\n')[0]}`);
}
await snapshot.save();
const { expected, missing, restored } = snapshot.coverage();
console.log(`Saved job listings for ${expected - missing.length} of ${expected} completed runs, including ${restored} restored listings. Used ${reads.requests()} job and quota requests.`);
