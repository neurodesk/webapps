import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { WORKSPACE_MANIFESTS } from './app-plan.mjs';

export const NEUROFLOW_TEMPLATES = Object.freeze({
  t1: Object.freeze({
    template: 't1',
    timeout: 150,
    apps: '--filter pipeline-builder --filter n4 --filter brain-extraction --filter synthseg',
  }),
  dwi: Object.freeze({
    template: 'dwi',
    timeout: 360,
    apps: '--filter pipeline-builder --filter dwidenoise --filter degibbs --filter dwicorrect --filter brain-extraction --filter noddi --filter dwi2trx',
  }),
});

export async function loadTemplateApps(root) {
  const appsOf = async (file) => {
    const workflow = JSON.parse(await readFile(join(root, 'apps/pipeline-builder/src/workflows', file), 'utf8'));
    return new Set(Object.values(workflow.steps ?? {}).map((step) => step.tool.split('/')[1]).filter(Boolean));
  };
  const [t1Apps, dwiApps] = await Promise.all([
    appsOf('t1-segmentation.workflow.json'),
    appsOf('dwi-preprocessing.workflow.json'),
  ]);
  return { t1Apps, dwiApps };
}

export async function loadNeuroflowPullRequestPaths(root) {
  const flow = YAML.parse(await readFile(join(root, '.github/workflows/neuroflow.yml'), 'utf8'));
  return flow?.on?.pull_request?.paths ?? [];
}

const NEUROFLOW_INERT = /^(?:docs\/|\.changeset\/[^/]+\.md$|[^/]+\.md$)/;
const AUTOMATION_CONTRACT = /^apps\/[^/]+\/automation\.json$/;

// Selects which exported NeuroFlow templates ('t1', 'dwi') a pull request needs.
// Inspects EVERY changed path in the PR (not just neuroflow.yml's trigger subset)
// and fails open to both templates whenever:
// - changedPaths is empty or unreadable,
// - any path touches a workspace manifest (package.json / package.json5 / package.yaml),
// - any path touches a shared package, exe, script, registry, model, test, workflow,
//   shared template app (e.g. brain-extraction), pipeline-builder, calmar, or any
//   other app listed in neuroflow.yml's own triggers that is not template-exclusive,
// - no template-exclusive app path was touched.
export function selectNeuroflowTemplates({ changedPaths, t1Apps, dwiApps, pullRequestPaths = [] }) {
  const both = ['t1', 'dwi'];
  if (!Array.isArray(changedPaths) || !changedPaths.length) return both;

  const ownedApps = new Set(['pipeline-builder', 'calmar', ...t1Apps, ...dwiApps]);
  for (const filter of pullRequestPaths) {
    const appId = filter.match(/^apps\/([^/*]+)\//)?.[1];
    if (appId) ownedApps.add(appId);
  }

  let needT1 = false;
  let needDwi = false;
  for (const path of changedPaths) {
    const base = path.slice(path.lastIndexOf('/') + 1);
    if (WORKSPACE_MANIFESTS.includes(base) || AUTOMATION_CONTRACT.test(path)) return both;
    if (NEUROFLOW_INERT.test(path)) continue;
    const match = path.match(/^apps\/([^/]+)\//);
    if (!match) return both;
    const appId = match[1];
    if (!ownedApps.has(appId)) continue;
    const inT1 = t1Apps.has(appId);
    const inDwi = dwiApps.has(appId);
    if (inT1 && !inDwi) needT1 = true;
    else if (inDwi && !inT1) needDwi = true;
    else return both;
  }
  const selected = [
    ...(needT1 ? ['t1'] : []),
    ...(needDwi ? ['dwi'] : []),
  ];
  return selected.length ? selected : both;
}

export function neuroflowMatrix(templates) {
  return { include: templates.map((name) => NEUROFLOW_TEMPLATES[name]) };
}
