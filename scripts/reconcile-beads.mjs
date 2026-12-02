#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULT_BEADS_REF } from './lib/beads.mjs';
import { DEFAULT_RECONCILE_ACTOR, reconcileRemoteBeads } from './lib/beads-reconcile.mjs';

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      actor: { type: 'string', default: DEFAULT_RECONCILE_ACTOR },
      remote: { type: 'string', default: 'origin' },
      ref: { type: 'string', default: DEFAULT_BEADS_REF },
      'default-branch': { type: 'string', default: process.env.DEFAULT_BRANCH || 'main' },
      'dry-run': { type: 'boolean', default: process.env.DRY_RUN === 'true' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
    strict: true,
  });
  return values;
}

function writeStepSummary(result) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [
    '## Beads Reconcile',
    '',
    `- **Mode:** ${result.dryRun ? 'dry-run (preview only)' : 'live'}`,
    `- **Changed:** ${result.changed ? 'yes' : 'no'}`,
    `- **Pushed:** ${result.pushed ? 'yes' : 'no'}`,
    `- **Closed (merged PR):** ${result.actions.closed.length}`,
    `- **Unlinked (closed unmerged PR):** ${result.actions.unlinked.length}`,
    `- **Released (expired lease):** ${result.actions.released.length}`,
    `- **Skipped:** ${result.skipped.length}`,
  ];
  if (result.commitSha) {
    lines.push(`- **Tip SHA:** \`${result.commitSha.slice(0, 12)}\``);
  }
  if (result.actions.closed.length > 0) {
    lines.push('', '### Auto-closed beads');
    for (const item of result.actions.closed) {
      lines.push(`- \`${item.beadId}\` (PR #${item.prNumber} merged)`);
    }
  }
  if (result.actions.unlinked.length > 0) {
    lines.push('', '### Unlinked closed PRs');
    for (const item of result.actions.unlinked) {
      lines.push(`- \`${item.beadId}\` (PR #${item.prNumber} closed without merge)`);
    }
  }
  if (result.actions.released.length > 0) {
    lines.push('', '### Released expired leases');
    for (const item of result.actions.released) {
      lines.push(`- \`${item.beadId}\` (expired ${item.expiredAt})`);
    }
  }
  if (result.skipped.length > 0) {
    lines.push('', '### Skipped');
    for (const item of result.skipped) {
      lines.push(`- \`${item.beadId}\` (PR #${item.prNumber}: ${item.reason})`);
    }
  }
  lines.push('');
  appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const values = parseCliArgs(process.argv.slice(2));
  const defaultBranch = values['default-branch'];
  const dryRun = Boolean(values['dry-run']);

  if (!dryRun && process.env.GITHUB_REF && process.env.GITHUB_REF !== `refs/heads/${defaultBranch}`) {
    throw new Error(
      `Refusing to reconcile memory/beads outside exact default branch refs/heads/${defaultBranch} (got ${process.env.GITHUB_REF})`,
    );
  }

  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';

  const result = await reconcileRemoteBeads({
    cwd: process.cwd(),
    repository,
    token,
    apiUrl,
    ref: values.ref,
    remote: values.remote,
    actor: values.actor,
    dryRun,
  });

  writeStepSummary(result);

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `beads-reconcile: changed=${result.changed} pushed=${result.pushed} closed=${result.actions.closed.length} unlinked=${result.actions.unlinked.length} released=${result.actions.released.length} skipped=${result.skipped.length}`,
    );
  }
}

main().catch((error) => {
  console.error(`reconcile-beads error: ${error.message}`);
  process.exit(1);
});
