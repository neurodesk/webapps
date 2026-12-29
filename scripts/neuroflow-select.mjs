#!/usr/bin/env node
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { repoRoot } from './lib/apps-registry.mjs';
import { readChangedPaths } from './lib/workflow-gate.mjs';
import {
  loadNeuroflowPullRequestPaths,
  loadTemplateApps,
  neuroflowMatrix,
  selectNeuroflowTemplates,
} from './lib/neuroflow-select.mjs';

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : '';
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const eventName = process.env.EVENT_NAME || argValue('--event');
  const base = process.env.BASE_SHA || argValue('--base');
  const head = process.env.HEAD_SHA || argValue('--head') || 'HEAD';

  let templates = ['t1', 'dwi'];
  if (eventName === 'pull_request') {
    const diff = readChangedPaths({ base, head, cwd: repoRoot });
    if (diff.ok) {
      const [{ t1Apps, dwiApps }, pullRequestPaths] = await Promise.all([
        loadTemplateApps(repoRoot),
        loadNeuroflowPullRequestPaths(repoRoot),
      ]);
      templates = selectNeuroflowTemplates({
        changedPaths: diff.paths,
        t1Apps,
        dwiApps,
        pullRequestPaths,
      });
    }
  }

  const matrix = JSON.stringify(neuroflowMatrix(templates));
  console.log(`Selected NeuroFlow templates: ${templates.join(', ')}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${matrix}\n`);
  }
}
