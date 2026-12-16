import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { catalogApps, findCatalog, loadAppsRegistry, primaryCatalog, repoRoot } from '../lib/apps-registry.mjs';
import { suiteHasModels } from './suite.mjs';

// These existing workflows have separate hardware-GPU validation, recorded in
// standalone-validation.md. New apps default to the full hosted-CI workflow.
// Adding an exception requires an explicit review of its hardware test evidence.
// An app whose registry entry declares ci.hardware_gpu and that computes in the
// browser belongs here too, unless cpuWorkflowApps records that its workflow
// completes on the runners' CPU fallbacks; test/standalone.test.mjs checks it.
export const hardwareWorkflowApps = new Set([
  'vesselboost', 'spinalcordtoolbox', 'calmar', 'seedseg', 'deface',
  'browserqc', 'synthsr', 'synthseg', 'syncro', 'dwi2trx', 'edgereg',
  'greedy', 'ants', 'brain2print', 'topofit', 'fireants',
]);
// Apps whose browser tests need a hardware GPU but whose offline workflow
// completed on every hosted runner without one (MindGrab on its CPU module,
// SynthSR on WASM, Denoise FGR-GBDT on CPU, MedSAM2 on WASM), with the runs
// recorded in standalone-validation.md.
export const cpuWorkflowApps = new Set(['fastprep', 'sdc', 'denoise', 'medsam2']);
export function ciWorkflowApps(registry) {
  return registry.apps.map(app => app.id).filter(id => !hardwareWorkflowApps.has(id));
}
// A catalogue suite runs the workflows of the apps it is home to. A copy is the
// same build under another brand, so its workflow runs once, in its home suite.
export function catalogWorkflowApps(registry, catalog) {
  return ciWorkflowApps({ apps: registry.apps.filter(app => app.catalog === catalog.id) });
}
// A suite's model pack is tested by the workflows of every app it serves that reads a pinned model.
export function modelWorkflowApps(registry, catalog, sources) {
  return ciWorkflowApps({ apps: catalogApps(registry, catalog).filter(app => sources.apps[app.id]?.some(source => source.kind === 'model')) });
}

// In run 49455994279 SimCortex and HippUnfold took 40 of the model pack's
// 85 minutes. The platform jobs also run non-model workflows and package the
// suite, so give their second runner FastPrep and Aurora as well.
const longModelTests = new Set(['simcortex', 'hippunfold']);
const longDesktopTests = new Set([...longModelTests, 'fastprep', 'aurora']);

export function testShards(registry, catalog, modelSources) {
  const workflows = modelSources
    ? modelWorkflowApps(registry, catalog, modelSources)
    : catalogWorkflowApps(registry, catalog);
  if (modelSources && !workflows.length) throw new Error(`${catalog.id}: no workflow tests the model pack`);

  // Every workflow includes the fresh-profile launch and Standalone dialog.
  // Copies and hardware-only apps still need an explicit startup test.
  const startup = modelSources ? [] : catalogApps(registry, catalog).map(app => app.id).filter(id => !workflows.includes(id));
  const long = modelSources ? longModelTests : longDesktopTests;
  const extra = catalog.id === primaryCatalog(registry).id ? workflows.filter(id => long.has(id)) : [];
  const main = workflows.filter(id => !extra.includes(id));
  if (!main.length || !extra.length) return [{ catalog: catalog.id, suffix: '', startup, workflows }];
  return [
    { catalog: catalog.id, suffix: '', startup, workflows: main },
    { catalog: catalog.id, suffix: '-long', startup: [], workflows: extra },
  ];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { catalog: { type: 'string' }, models: { type: 'boolean' }, matrix: { type: 'boolean' } } });
  const registry = await loadAppsRegistry();
  if (values.matrix) {
    const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json'), 'utf8'));
    const catalogs = registry.site.catalogs;
    const withModels = catalogs.filter(catalog => suiteHasModels(registry, catalog, sources));
    console.log(`desktop_tests=${JSON.stringify(catalogs.flatMap(catalog => testShards(registry, catalog)))}`);
    console.log(`model_tests=${JSON.stringify(withModels.flatMap(catalog => testShards(registry, catalog, sources)))}`);
  } else if (values.catalog === undefined) {
    console.log(ciWorkflowApps(registry).join(','));
  } else {
    const catalog = findCatalog(registry, values.catalog);
    const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json'), 'utf8'));
    console.log((values.models ? modelWorkflowApps(registry, catalog, sources) : catalogWorkflowApps(registry, catalog)).join(','));
  }
}
