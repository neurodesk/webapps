import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { createAppPlan } from '../scripts/lib/app-plan.mjs';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import {
  DEFAULT_BEADS_REF,
  mutateBeadsRef,
  readBeadsFromRef,
  syncBeadsRef,
} from '../scripts/lib/beads.mjs';
import {
  DEFAULT_RECONCILE_ACTOR,
  planBeadReconciliation,
  reconcileRemoteBeads,
} from '../scripts/lib/beads-reconcile.mjs';
import { loadConservativeWorkspaceGraph } from '../scripts/lib/workspace-graph.mjs';

function makeTempDir(prefix) {
  const base = process.env.TMPDIR || tmpdir();
  return mkdtempSync(join(base, prefix));
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

test('planBeadReconciliation handles merged PRs, closed unmerged PRs, expired leases, and missing PRs deterministically', () => {
  const now = new Date('2026-12-02T12:00:00.000Z');
  const beadsMap = new Map([
    ['bd-00000001', {
      id: 'bd-00000001',
      revision: 2,
      status: 'in_progress',
      links: { pr: 101 },
      // Active lease on a bead whose PR is already merged -> close anyway
      lease: { owner: 'dev-a', claimedAt: '2026-12-02T10:00:00.000Z', expiresAt: '2026-12-03T10:00:00.000Z' },
    }],
    ['bd-00000002', {
      id: 'bd-00000002',
      revision: 3,
      status: 'open',
      links: { pr: 102 },
      lease: null,
    }],
    ['bd-00000003', {
      id: 'bd-00000003',
      revision: 4,
      status: 'in_progress',
      links: { pr: 103 },
      // Active lease on closed unmerged PR -> skip safely
      lease: { owner: 'dev-b', claimedAt: '2026-12-02T10:00:00.000Z', expiresAt: '2026-12-03T10:00:00.000Z' },
    }],
    ['bd-00000004', {
      id: 'bd-00000004',
      revision: 5,
      status: 'in_progress',
      links: { pr: 104 },
      // Expired lease + closed unmerged PR -> release then unlink with sequential expectedRevision
      lease: { owner: 'dev-c', claimedAt: '2026-11-30T10:00:00.000Z', expiresAt: '2026-12-01T10:00:00.000Z' },
    }],
    ['bd-00000005', {
      id: 'bd-00000005',
      revision: 2,
      status: 'in_progress',
      links: { pr: 105 },
      // Open PR + expired lease -> release lease, keep links.pr
      lease: { owner: 'dev-d', claimedAt: '2026-11-30T10:00:00.000Z', expiresAt: '2026-12-01T10:00:00.000Z' },
    }],
    ['bd-00000006', {
      id: 'bd-00000006',
      revision: 1,
      status: 'open',
      links: { pr: 404 },
      lease: null,
    }],
    ['bd-00000007', {
      id: 'bd-00000007',
      revision: 2,
      status: 'closed',
      links: { pr: 102 },
      lease: null,
    }],
  ]);

  const prs = new Map([
    [101, { found: true, status: 200, pr: { number: 101, state: 'closed', merged: true, merged_at: '2026-12-02T11:00:00Z' } }],
    [102, { found: true, status: 200, pr: { number: 102, state: 'closed', merged: false, merged_at: null } }],
    [103, { found: true, status: 200, pr: { number: 103, state: 'closed', merged: false, merged_at: null } }],
    [104, { found: true, status: 200, pr: { number: 104, state: 'closed', merged: false, merged_at: null } }],
    [105, { found: true, status: 200, pr: { number: 105, state: 'open', merged: false, merged_at: null } }],
    [404, { found: false, status: 404, pr: null }],
  ]);

  const plan = planBeadReconciliation({ beadsMap, pullRequestsByNumber: prs, now });

  assert.deepEqual(plan.actions.closed, [{ beadId: 'bd-00000001', prNumber: 101 }]);
  assert.deepEqual(plan.actions.unlinked, [
    { beadId: 'bd-00000002', prNumber: 102 },
    { beadId: 'bd-00000004', prNumber: 104 },
  ]);
  assert.deepEqual(plan.actions.released, [
    { beadId: 'bd-00000004', owner: 'dev-c', expiredAt: '2026-12-01T10:00:00.000Z' },
    { beadId: 'bd-00000005', owner: 'dev-d', expiredAt: '2026-12-01T10:00:00.000Z' },
  ]);
  assert.deepEqual(plan.skipped, [
    { beadId: 'bd-00000003', prNumber: 103, reason: 'active_lease' },
    { beadId: 'bd-00000006', prNumber: 404, reason: 'missing_pr' },
  ]);

  assert.deepEqual(plan.operations, [
    {
      op: 'close',
      id: 'bd-00000001',
      expectedRevision: 2,
      reason: 'Auto-closed: linked PR #101 merged',
      pr: 101,
    },
    {
      op: 'update',
      id: 'bd-00000002',
      expectedRevision: 3,
      links: { pr: null },
      note: 'Linked PR #102 closed without merge; cleared links.pr',
    },
    {
      op: 'release',
      id: 'bd-00000004',
      expectedRevision: 5,
      note: 'Auto-released expired claim lease',
    },
    {
      op: 'update',
      id: 'bd-00000004',
      expectedRevision: 6,
      links: { pr: null },
      note: 'Linked PR #104 closed without merge; cleared links.pr',
    },
    {
      op: 'release',
      id: 'bd-00000005',
      expectedRevision: 2,
      note: 'Auto-released expired claim lease',
    },
  ]);
});

test('reconcileRemoteBeads applies changes, is idempotent on re-run, supports dry-run, fails closed on API error, and retries push races', async () => {
  const scratch = makeTempDir('beads-reconcile-');
  try {
    const bare = join(scratch, 'origin.git');
    const work = join(scratch, 'work');
    const racer = join(scratch, 'racer');
    mkdirSync(bare, { recursive: true });
    git(['init', '--bare'], bare);
    git(['clone', bare, work], scratch);

    const t0 = new Date('2026-12-01T00:00:00.000Z');
    const seeded = mutateBeadsRef(work, [
      {
        op: 'create',
        dedupeKey: 'knip:apps/deconvolution/package.json:jsdom',
        title: 'Merged PR bead',
        kind: 'maintenance',
        scope: { type: 'app', targets: ['deconvolution'] },
        links: { pr: 982 },
      },
      {
        op: 'create',
        dedupeKey: 'knip:apps/stardist/package.json:clipper-lib',
        title: 'Closed unmerged PR bead',
        kind: 'maintenance',
        scope: { type: 'app', targets: ['stardist'] },
        links: { pr: 997 },
      },
      {
        op: 'create',
        dedupeKey: 'knip:apps/bison/package.json:niimath',
        title: 'Expired lease bead',
        kind: 'maintenance',
        scope: { type: 'app', targets: ['bison'] },
      },
    ], { ref: DEFAULT_BEADS_REF, actor: 'seed', now: t0, message: 'seed' });
    const [mergedId, unlinkedId, leasedId] = seeded.createdIds;

    // Claim leasedId with 24h TTL at t0 (expires 2026-12-02T00:00:00.000Z)
    mutateBeadsRef(work, [
      { op: 'claim', id: leasedId, owner: 'local-agent', branch: 't3/bison', ttlHours: 24 },
    ], { ref: DEFAULT_BEADS_REF, actor: 'local-agent', now: t0, message: 'claim' });
    syncBeadsRef(work, { ref: DEFAULT_BEADS_REF, remote: 'origin', push: true });

    const initialRemoteSha = git(['rev-parse', DEFAULT_BEADS_REF], bare);
    const tNow = new Date('2026-12-02T12:00:00.000Z');
    const fetchedUrls = [];
    const mockFetch = async (url) => {
      fetchedUrls.push(url);
      if (url.endsWith('/pulls/982')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ number: 982, state: 'closed', merged: true, merged_at: '2026-12-01T15:00:00Z' }),
        };
      }
      if (url.endsWith('/pulls/997')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ number: 997, state: 'closed', merged: false, merged_at: null }),
        };
      }
      return { ok: false, status: 404, text: async () => 'Not Found' };
    };

    // Dry-run previews without modifying remote ref
    const preview = await reconcileRemoteBeads({
      cwd: work,
      repository: 'neurodesk/webapps',
      token: 'tok',
      dryRun: true,
      now: tNow,
      fetchImpl: mockFetch,
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.changed, true);
    assert.equal(preview.pushed, false);
    assert.equal(preview.actions.closed.length, 1);
    assert.equal(preview.actions.unlinked.length, 1);
    assert.equal(preview.actions.released.length, 1);
    assert.equal(git(['rev-parse', DEFAULT_BEADS_REF], bare), initialRemoteSha);

    // Fail closed on 500 API error
    await assert.rejects(
      () => reconcileRemoteBeads({
        cwd: work,
        repository: 'neurodesk/webapps',
        token: 'tok',
        now: tNow,
        fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
      }),
      /returned 500/,
    );
    assert.equal(git(['rev-parse', DEFAULT_BEADS_REF], bare), initialRemoteSha);

    // Simulate concurrent remote push race during first reconcile attempt; retry must succeed and reuse cached PRs
    git(['clone', bare, racer], scratch);
    syncBeadsRef(racer, { ref: DEFAULT_BEADS_REF, remote: 'origin', push: false });
    fetchedUrls.length = 0;
    let racedOnce = false;
    const live = await reconcileRemoteBeads({
      cwd: work,
      repository: 'neurodesk/webapps',
      token: 'tok',
      dryRun: false,
      now: tNow,
      fetchImpl: mockFetch,
      beforePush: () => {
        if (racedOnce) return;
        racedOnce = true;
        mutateBeadsRef(racer, [{
          op: 'create',
          title: 'Concurrent bead',
          scope: { type: 'repo', targets: [] },
        }], { ref: DEFAULT_BEADS_REF, actor: 'racer', now: tNow, message: 'concurrent' });
        syncBeadsRef(racer, { ref: DEFAULT_BEADS_REF, remote: 'origin', push: true });
      },
    });
    assert.equal(racedOnce, true);
    assert.equal(live.changed, true);
    assert.equal(live.pushed, true);
    assert.equal(fetchedUrls.length, 2, 'cached PR lookups should not re-fetch on conflict retry');

    const afterSha = git(['rev-parse', DEFAULT_BEADS_REF], bare);
    assert.notEqual(afterSha, initialRemoteSha);

    // Verify reconciled state on remote
    syncBeadsRef(work, { ref: DEFAULT_BEADS_REF, remote: 'origin', push: false });
    const { beads } = readBeadsFromRef(work, DEFAULT_BEADS_REF);
    assert.equal(beads.get(mergedId).status, 'closed');
    assert.equal(beads.get(mergedId).links.pr, 982);
    assert.equal(beads.get(mergedId).closeReason, 'Auto-closed: linked PR #982 merged');
    assert.equal(beads.get(mergedId).journal.at(-1).actor, DEFAULT_RECONCILE_ACTOR);

    assert.equal(beads.get(unlinkedId).status, 'open');
    assert.equal(beads.get(unlinkedId).links.pr, undefined);
    assert.match(beads.get(unlinkedId).journal.at(-1).note, /PR #997 closed without merge/);

    assert.equal(beads.get(leasedId).status, 'open');
    assert.equal(beads.get(leasedId).lease, null);
    assert.equal(beads.get(leasedId).releasedLeases.length, 1);

    // Second run is a clean idempotent no-op (0 commits, 0 pushes)
    const second = await reconcileRemoteBeads({
      cwd: work,
      repository: 'neurodesk/webapps',
      token: 'tok',
      dryRun: false,
      now: tNow,
      fetchImpl: mockFetch,
    });
    assert.equal(second.changed, false);
    assert.equal(second.pushed, false);
    assert.equal(second.operations.length, 0);
    assert.equal(git(['rev-parse', DEFAULT_BEADS_REF], bare), afterSha);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('beads-reconcile workflow enforces deterministic least-privilege policy and selects zero apps in app-plan', async () => {
  const workflowText = readFileSync(join(repoRoot, '.github', 'workflows', 'beads-reconcile.yml'), 'utf8');
  const workflow = YAML.parse(workflowText);

  assert.equal(workflow.name, 'beads-reconcile');
  assert.equal(workflow.concurrency?.group, 'beads-reconcile');
  assert.equal(workflow.concurrency?.['cancel-in-progress'], false);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs?.reconcile?.permissions, { contents: 'write', 'pull-requests': 'read' });
  assert.equal(workflow.jobs?.reconcile?.if, "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
  assert.equal(workflow.on?.push, undefined, 'beads-reconcile must never trigger on push');
  assert.ok(Array.isArray(workflow.on?.schedule) && workflow.on.schedule.length === 1);
  assert.equal(workflow.on?.workflow_dispatch?.inputs?.dry_run?.default, false);
  assert.ok(Number.isInteger(workflow.jobs?.reconcile?.['timeout-minutes']));
  assert.doesNotMatch(workflowText, /pnpm install/, 'beads-reconcile should run on Node built-ins without pnpm install');

  const registry = await loadAppsRegistry();
  const graph = await loadConservativeWorkspaceGraph(repoRoot);
  const plan = createAppPlan(registry, [
    '.github/workflows/beads-reconcile.yml',
    'scripts/reconcile-beads.mjs',
    'scripts/lib/beads-reconcile.mjs',
    'test/beads-reconcile.test.mjs',
  ], graph);
  assert.deepEqual(plan.selected, []);
  assert.equal(plan.site, false);
  assert.equal(plan.reasons.fallback, null);
});
