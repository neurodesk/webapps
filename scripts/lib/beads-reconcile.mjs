import {
  BeadsConflictError,
  DEFAULT_BEADS_REF,
  applyRemoteBeadsRef,
  hasActiveLease,
  readRemoteBeadsRef,
} from './beads.mjs';

export const DEFAULT_RECONCILE_ACTOR = 'gh-actions/beads-reconcile';

export async function fetchPullRequestState({
  repository,
  apiUrl = 'https://api.github.com',
  token,
  prNumber,
  fetchImpl = fetch,
}) {
  if (!repository || !token) {
    throw new Error('repository and token are required to query GitHub pull requests');
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid pull request number: ${prNumber}`);
  }
  const base = apiUrl.replace(/\/+$/, '');
  const url = `${base}/repos/${repository}/pulls/${prNumber}`;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (response.status === 404) {
    return { found: false, status: 404, pr: null };
  }
  if (!response.ok) {
    throw new Error(`GitHub API GET ${url} returned ${response.status}: ${await response.text()}`);
  }
  return { found: true, status: response.status, pr: await response.json() };
}

export function planBeadReconciliation({ beadsMap, pullRequestsByNumber = new Map(), now = new Date() }) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid timestamp for reconciliation: ${now}`);
  }

  const operations = [];
  const actions = {
    closed: [],
    unlinked: [],
    released: [],
  };
  const skipped = [];

  const sortedBeads = [...beadsMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const bead of sortedBeads) {
    if (bead.status === 'closed') continue;

    const prNumber = Number.isSafeInteger(bead.links?.pr) && bead.links.pr > 0 ? bead.links.pr : null;
    if (prNumber !== null) {
      const lookup = pullRequestsByNumber.get(prNumber);
      if (!lookup || !lookup.found || !lookup.pr) {
        skipped.push({ beadId: bead.id, prNumber, reason: 'missing_pr' });
      } else {
        const pr = lookup.pr;
        const merged = Boolean(pr.merged || pr.merged_at || pr.mergedAt);
        const state = String(pr.state ?? '').toLowerCase();

        if (merged) {
          operations.push({
            op: 'close',
            id: bead.id,
            expectedRevision: bead.revision,
            reason: `Auto-closed: linked PR #${prNumber} merged`,
            pr: prNumber,
          });
          actions.closed.push({ beadId: bead.id, prNumber });
          continue;
        }

        if (state === 'closed') {
          if (hasActiveLease(bead, nowMs)) {
            skipped.push({ beadId: bead.id, prNumber, reason: 'active_lease' });
            continue;
          }
          let nextRevision = bead.revision;
          if (bead.lease !== null) {
            operations.push({
              op: 'release',
              id: bead.id,
              expectedRevision: nextRevision,
              note: 'Auto-released expired claim lease',
            });
            actions.released.push({
              beadId: bead.id,
              owner: bead.lease.owner,
              expiredAt: bead.lease.expiresAt,
            });
            nextRevision += 1;
          }
          operations.push({
            op: 'update',
            id: bead.id,
            expectedRevision: nextRevision,
            links: { pr: null },
            note: `Linked PR #${prNumber} closed without merge; cleared links.pr`,
          });
          actions.unlinked.push({ beadId: bead.id, prNumber });
          continue;
        }
      }
    }

    if (bead.lease !== null && !hasActiveLease(bead, nowMs)) {
      operations.push({
        op: 'release',
        id: bead.id,
        expectedRevision: bead.revision,
        note: 'Auto-released expired claim lease',
      });
      actions.released.push({
        beadId: bead.id,
        owner: bead.lease.owner,
        expiredAt: bead.lease.expiresAt,
      });
    }
  }

  return { operations, actions, skipped };
}

function buildReconcileCommitMessage(actions) {
  const parts = [];
  if (actions.closed.length > 0) parts.push(`closed ${actions.closed.length}`);
  if (actions.unlinked.length > 0) parts.push(`unlinked ${actions.unlinked.length}`);
  if (actions.released.length > 0) parts.push(`released ${actions.released.length}`);
  return parts.length > 0 ? `beads: reconcile (${parts.join(', ')})` : 'beads: reconcile';
}

export async function reconcileRemoteBeads({
  cwd,
  repository,
  token,
  apiUrl = 'https://api.github.com',
  ref = DEFAULT_BEADS_REF,
  remote = 'origin',
  actor = DEFAULT_RECONCILE_ACTOR,
  dryRun = false,
  now = new Date(),
  maxRetries = 3,
  fetchImpl = fetch,
  beforePush = null,
}) {
  const prCache = new Map();
  const attempts = dryRun ? 1 : Math.max(1, maxRetries);

  for (let attempt = 0; attempt < attempts; attempt++) {
    const remoteState = readRemoteBeadsRef(cwd, { ref, remote });
    const prNumbers = new Set();
    for (const bead of remoteState.beads.values()) {
      if (bead.status === 'closed') continue;
      if (Number.isSafeInteger(bead.links?.pr) && bead.links.pr > 0) {
        prNumbers.add(bead.links.pr);
      }
    }

    for (const prNumber of [...prNumbers].sort((a, b) => a - b)) {
      if (prCache.has(prNumber)) continue;
      const lookup = await fetchPullRequestState({
        repository,
        apiUrl,
        token,
        prNumber,
        fetchImpl,
      });
      prCache.set(prNumber, lookup);
    }

    const plan = planBeadReconciliation({
      beadsMap: remoteState.beads,
      pullRequestsByNumber: prCache,
      now,
    });

    if (plan.operations.length === 0) {
      return {
        ref,
        remote,
        dryRun: Boolean(dryRun),
        changed: false,
        pushed: false,
        commitSha: remoteState.sha,
        count: remoteState.beads.size,
        operations: [],
        actions: plan.actions,
        skipped: plan.skipped,
      };
    }

    try {
      const applied = applyRemoteBeadsRef(cwd, plan.operations, {
        ref,
        remote,
        message: buildReconcileCommitMessage(plan.actions),
        dryRun: Boolean(dryRun),
        actor,
        now,
        maxCreates: 0,
        maxUpdates: plan.operations.length,
        requireExpectedRevision: true,
        singleAppOnly: false,
        lockActor: false,
        maxRetries: 1,
        beforePush,
      });
      return {
        ...applied,
        operations: plan.operations,
        actions: plan.actions,
        skipped: plan.skipped,
      };
    } catch (error) {
      if (error instanceof BeadsConflictError && attempt + 1 < attempts) {
        continue;
      }
      throw error;
    }
  }

  throw new BeadsConflictError(`Failed to reconcile ${remote}/${ref} after ${attempts} attempt(s)`);
}
