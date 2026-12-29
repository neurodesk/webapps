#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { readJobPages } from './lib/github-actions.mjs';
import { readyPlan, verifyReadyCi } from './lib/ready-ci.mjs';

const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_API_URL, GH_TOKEN, WEBMCP_SHARDS } = process.env;
const plan = readyPlan(process.env);
const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs`;
// The API may briefly lag the final dependency. Retry a complete snapshot,
// never combine pages from different attempts or accept incomplete evidence.
const size = 30;
for (let attempt = 1; ; attempt++) {
  let delay = 3000 * attempt;
  try {
    const jobs = await readJobPages(size, async (page) => {
      const response = await fetch(`${url}?per_page=${size}&page=${page}`, {
        headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        const after = Number(response.headers.get('retry-after'));
        if (Number.isFinite(after)) delay = Math.max(delay, 1000 * after);
        if (response.headers.get('x-ratelimit-remaining') === '0') {
          const reset = Number(response.headers.get('x-ratelimit-reset'));
          if (reset > 0) delay = Math.max(delay, reset * 1000 - Date.now() + 1000);
        }
        throw new Error(`GitHub jobs page ${page}: HTTP ${response.status}`);
      }
      const { total_count, jobs } = await response.json();
      return { total: total_count, items: jobs };
    });
    verifyReadyCi(plan, WEBMCP_SHARDS, jobs);
    console.log(`Checked ${jobs.length} job records for run ${GITHUB_RUN_ID}, attempt ${GITHUB_RUN_ATTEMPT}.`);
    break;
  } catch (error) {
    if (attempt === 3 || delay > 120_000) throw error;
    console.log(`Rechecking job evidence: ${error.message}`);
    await sleep(delay);
  }
}
