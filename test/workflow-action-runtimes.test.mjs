import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import YAML from 'yaml';

const workflowsDirectory = new URL('../.github/workflows/', import.meta.url);
const actionsDirectory = new URL('../.github/actions/', import.meta.url);
const actionsLockPath = new URL('../.github/aw/actions-lock.json', import.meta.url);
const FULL_SHA = /^[0-9a-f]{40}$/i;

const node24Actions = new Map([
  ['actions/cache', 'v6'],
  ['actions/checkout', 'v7'],
  ['actions/configure-pages', 'v6'],
  ['actions/deploy-pages', 'v5'],
  ['actions/setup-node', 'v7'],
  ['actions/setup-python', 'v7'],
  ['actions/upload-artifact', 'v7'],
  ['actions/download-artifact', 'v8'],
  ['actions/upload-pages-artifact', 'v5'],
  ['pnpm/action-setup', 'v6'],
]);

// Reviewed Node 24 action SHAs built into gh-aw v1.2.2 (which are not emitted into .github/aw/actions-lock.json).
const REVIEWED_GH_AW_BUILTIN_SHAS = new Map([
  ['actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', 'v7'],
  ['actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1', 'v7'],
  ['actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9', 'v7'],
  ['actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333', 'v8'],
]);

// Known pre-Node-24 action commits so even a misleading `# v6` comment cannot slip one past the check.
const KNOWN_LEGACY_ACTION_SHAS = new Map([
  ['actions/cache@caa296126883cff596d87d8935842f9db880ef25', 'v5'],
]);

async function loadReviewedActionShaVersions() {
  const versions = new Map([...REVIEWED_GH_AW_BUILTIN_SHAS, ...KNOWN_LEGACY_ACTION_SHAS]);
  let lock;
  try {
    lock = JSON.parse(await readFile(actionsLockPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return versions;
    throw error;
  }
  for (const entry of Object.values(lock?.entries ?? {})) {
    if (!entry || typeof entry.repo !== 'string' || typeof entry.sha !== 'string' || typeof entry.version !== 'string') continue;
    const major = entry.version.match(/^(v\d+)(?:\.|$)/)?.[1];
    if (!major || !FULL_SHA.test(entry.sha)) continue;
    const key = `${entry.repo}@${entry.sha.toLowerCase()}`;
    const existing = versions.get(key);
    assert.ok(!existing || existing === major, `conflicting reviewed majors for ${key}: ${existing} vs ${major}`);
    versions.set(key, major);
  }
  return versions;
}

function collectExecutableUses(workflowName, workflowText) {
  const doc = YAML.parseDocument(workflowText);
  const flow = doc.toJS();
  const usesEntries = [];

  if (doc.get('jobs', true) && typeof flow?.jobs === 'object') {
    for (const [jobId, job] of Object.entries(flow.jobs ?? {})) {
      if (typeof job?.uses === 'string') {
        const node = doc.getIn(['jobs', jobId, 'uses'], true);
        usesEntries.push({ uses: job.uses, comment: node?.comment ?? '' });
      }
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (typeof step?.uses === 'string') {
          const node = doc.getIn(['jobs', jobId, 'steps', i, 'uses'], true);
          usesEntries.push({ uses: step.uses, comment: node?.comment ?? '' });
        }
      }
    }
  }

  const runSteps = Array.isArray(flow?.runs?.steps) ? flow.runs.steps : [];
  for (let i = 0; i < runSteps.length; i++) {
    const step = runSteps[i];
    if (typeof step?.uses === 'string') {
      const node = doc.getIn(['runs', 'steps', i, 'uses'], true);
      usesEntries.push({ uses: step.uses, comment: node?.comment ?? '' });
    }
  }

  return usesEntries;
}

function findUnpinnedActionReferences(entries) {
  const unpinned = [];
  for (const { workflowName, workflowText } of entries) {
    for (const { uses } of collectExecutableUses(workflowName, workflowText)) {
      // Local in-repo composite actions and reusable workflows are resolved from the same commit.
      if (uses.startsWith('./')) continue;
      const atIndex = uses.lastIndexOf('@');
      const ref = atIndex > 0 ? uses.slice(atIndex + 1) : '';
      if (!FULL_SHA.test(ref)) {
        unpinned.push(`${workflowName}: ${uses}`);
      }
    }
  }
  return unpinned;
}

async function loadCompositeActionEntries(dir = actionsDirectory, prefix = '.github/actions/') {
  const dirents = await readdir(dir, { withFileTypes: true });
  const entries = [];
  for (const dirent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
    const childUrl = new URL(dirent.isDirectory() ? `${dirent.name}/` : dirent.name, dir);
    if (dirent.isDirectory()) {
      entries.push(...await loadCompositeActionEntries(childUrl, `${prefix}${dirent.name}/`));
    } else if (dirent.name.endsWith('.yml') || dirent.name.endsWith('.yaml')) {
      entries.push({
        workflowName: `${prefix}${dirent.name}`,
        workflowText: await readFile(childUrl, 'utf8'),
      });
    }
  }
  return entries;
}

function validateWorkflowRuntimes(workflowEntries, reviewedShaVersions) {
  const seen = new Set();
  for (const { workflowName, workflowText } of workflowEntries) {
    const isGhAwLock = workflowName.endsWith('.lock.yml') && workflowText.startsWith('# gh-aw-metadata:');
    for (const { uses, comment } of collectExecutableUses(workflowName, workflowText)) {
      const atIndex = uses.lastIndexOf('@');
      if (atIndex <= 0) continue;
      const action = uses.slice(0, atIndex);
      const ref = uses.slice(atIndex + 1);
      const actionRepo = action.split('/').slice(0, 2).join('/');
      const matchedAction = node24Actions.has(action) ? action : (node24Actions.has(actionRepo) ? actionRepo : null);
      if (!matchedAction) continue;
      const expectedVersion = node24Actions.get(matchedAction);
      seen.add(matchedAction);

      const inlineMajor = comment.trim().match(/^(v\d+)(?:\.\d+)*\b/)?.[1];
      let resolvedVersion;

      if (FULL_SHA.test(ref)) {
        const refLower = ref.toLowerCase();
        const key = `${action}@${refLower}`;
        const reviewedMajor = reviewedShaVersions.get(key) ?? reviewedShaVersions.get(`${actionRepo}@${refLower}`);
        if (isGhAwLock) {
          assert.ok(
            reviewedMajor,
            `${workflowName} uses unreviewed SHA pin ${key} (must be recorded in .github/aw/actions-lock.json or REVIEWED_GH_AW_BUILTIN_SHAS)`,
          );
          if (inlineMajor) {
            assert.equal(
              inlineMajor,
              reviewedMajor,
              `${workflowName} inline comment # ${inlineMajor} disagrees with reviewed metadata ${reviewedMajor} for ${key}`,
            );
          }
          resolvedVersion = reviewedMajor;
        } else {
          if (reviewedMajor && inlineMajor) {
            assert.equal(
              inlineMajor,
              reviewedMajor,
              `${workflowName} inline comment # ${inlineMajor} disagrees with reviewed metadata ${reviewedMajor} for ${key}`,
            );
          }
          resolvedVersion = reviewedMajor || inlineMajor || ref;
        }
      } else {
        resolvedVersion = ref;
      }

      assert.equal(
        resolvedVersion,
        expectedVersion,
        `${workflowName} must use ${action}@${expectedVersion}`,
      );
    }
  }
  return seen;
}

test('active workflows and composite actions use Node 24 action runtimes', async () => {
  const workflowNames = (await readdir(workflowsDirectory))
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  const reviewedShaVersions = await loadReviewedActionShaVersions();
  const workflowEntries = await Promise.all(
    workflowNames.map(async (workflowName) => ({
      workflowName,
      workflowText: await readFile(new URL(workflowName, workflowsDirectory), 'utf8'),
    })),
  );
  const compositeEntries = await loadCompositeActionEntries();

  const seen = validateWorkflowRuntimes([...workflowEntries, ...compositeEntries], reviewedShaVersions);
  assert.deepEqual(seen, new Set(node24Actions.keys()));
});

test('runtime validator catches quoted YAML uses keys, unreviewed lockfile SHAs, conflicting comments, and legacy cache sub-actions in workflows and composite actions', () => {
  const reviewed = new Map([
    ['pnpm/action-setup@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'v5'],
    ['pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115', 'v6'],
    ['actions/cache@caa296126883cff596d87d8935842f9db880ef25', 'v5'],
  ]);

  // Quoted YAML `uses` key with outdated runtime is caught.
  assert.throws(
    () => validateWorkflowRuntimes([{
      workflowName: 'quoted.yml',
      workflowText: 'jobs:\n  build:\n    steps:\n      - "uses": actions/checkout@v4\n',
    }], reviewed),
    /quoted\.yml must use actions\/checkout@v7/,
  );

  // Real v5 actions/cache sub-action commit fails in a workflow (both with # v5 and with a misleading # v6 comment).
  assert.throws(
    () => validateWorkflowRuntimes([{
      workflowName: 'cache-v5.yml',
      workflowText: 'jobs:\n  build:\n    steps:\n      - uses: actions/cache/restore@caa296126883cff596d87d8935842f9db880ef25 # v5\n',
    }], reviewed),
    /cache-v5\.yml must use actions\/cache\/restore@v6/,
  );
  assert.throws(
    () => validateWorkflowRuntimes([{
      workflowName: 'cache-v5-mislabelled.yml',
      workflowText: 'jobs:\n  build:\n    steps:\n      - uses: actions/cache/save@caa296126883cff596d87d8935842f9db880ef25 # v6\n',
    }], reviewed),
    /disagrees with reviewed metadata v5/,
  );

  // Real v5 actions/cache sub-action commit also fails inside a composite action.
  assert.throws(
    () => validateWorkflowRuntimes([{
      workflowName: '.github/actions/demo/action.yml',
      workflowText: [
        'runs:',
        '  using: composite',
        '  steps:',
        '    - uses: actions/cache/save@caa296126883cff596d87d8935842f9db880ef25 # v5',
      ].join('\n'),
    }], reviewed),
    /\.github\/actions\/demo\/action\.yml must use actions\/cache\/save@v6/,
  );

  // Same-file comment cannot certify an unreviewed bare SHA in a .lock.yml.
  assert.throws(
    () => validateWorkflowRuntimes([{
      workflowName: 'fake.lock.yml',
      workflowText: [
        '# gh-aw-metadata: {"strict":true}',
        'jobs:',
        '  a:',
        '    steps:',
        '      - uses: pnpm/action-setup@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # v6',
        '      - uses: pnpm/action-setup@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      ].join('\n'),
    }], reviewed),
    /unreviewed SHA pin pnpm\/action-setup@b{40}/,
  );

  // Comment claiming v6 cannot override reviewed lock metadata saying v5.
  assert.throws(
    () => validateWorkflowRuntimes([{
      workflowName: 'conflict.lock.yml',
      workflowText: [
        '# gh-aw-metadata: {"strict":true}',
        'jobs:',
        '  a:',
        '    steps:',
        '      - uses: pnpm/action-setup@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v6',
      ].join('\n'),
    }], reviewed),
    /disagrees with reviewed metadata v5/,
  );
});

test('every workflow and composite action pins external action references to full commit SHAs', async () => {
  const workflowNames = (await readdir(workflowsDirectory))
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  const workflowEntries = await Promise.all(
    workflowNames.map(async (workflowName) => ({
      workflowName: `.github/workflows/${workflowName}`,
      workflowText: await readFile(new URL(workflowName, workflowsDirectory), 'utf8'),
    })),
  );
  const compositeEntries = await loadCompositeActionEntries();
  assert.ok(compositeEntries.length > 0, 'expected composite actions under .github/actions/');
  assert.deepEqual(
    findUnpinnedActionReferences([...workflowEntries, ...compositeEntries]),
    [],
  );
});

test('unpinned action detector catches tags, branches, short SHAs, and unpinned composite steps while allowing full SHAs and local paths', () => {
  const violations = findUnpinnedActionReferences([
    {
      workflowName: '.github/workflows/sample.yml',
      workflowText: [
        'jobs:',
        '  call:',
        '    uses: ./.github/workflows/pr-gate.yml',
        '  remote-call:',
        '    uses: org/repo/.github/workflows/reusable.yml@v2',
        '  build:',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7',
        '      - uses: ./.github/actions/setup-apt',
        '      - uses: actions/setup-node@v7',
        '      - uses: dtolnay/rust-toolchain@stable',
        '      - uses: actions/cache@55cc8345863c',
      ].join('\n'),
    },
    {
      workflowName: '.github/actions/demo/action.yml',
      workflowText: [
        'runs:',
        '  using: composite',
        '  steps:',
        '    - uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6',
        '    - uses: actions/upload-artifact@v7',
      ].join('\n'),
    },
  ]);

  assert.deepEqual(violations, [
    '.github/workflows/sample.yml: org/repo/.github/workflows/reusable.yml@v2',
    '.github/workflows/sample.yml: actions/setup-node@v7',
    '.github/workflows/sample.yml: dtolnay/rust-toolchain@stable',
    '.github/workflows/sample.yml: actions/cache@55cc8345863c',
    '.github/actions/demo/action.yml: actions/upload-artifact@v7',
  ]);
});
