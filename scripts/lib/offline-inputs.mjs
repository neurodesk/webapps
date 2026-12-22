import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
export const OFFLINE_LOCK = 'registry/offline-assets.lock.json';

// These files contain inputs whose URL can belong to another app. In particular
// HMC's command line validates the NODDI slab, and dicompare stages Python.
const additionalInputs = new Map([
  ['hmc', ['packages/hmc/validation/browser-reference.json', 'apps/noddi/examples.json']],
  ['dicompare', ['packages/dicompare/python.manifest.json']],
  ['sdc', ['apps/sdc/e2e/native-reference.json', 'docs/architecture/dwi-reverse-pe-options/results.manifest.json']],
  ['dcm2niix', ['apps/dcm2niix/validation/dwi.manifest.json']],
  // Study De-identify fetches the MNI template and face mask that @neurodesk/deface pins.
  ['study-deidentify', ['packages/deface/model.manifest.json']],
  ['dwi2trx', ['validation/dwi-vendors/sources.json']],
  ['nesvor', ['packages/nesvor/src/masking/manifest.json']],
  ['noddi', ['exes/dwi/dmipy/validation/reference.manifest.json']],
  ['syncro', ['models/synthsr.manifest.json']],
]);

const read = (root, file) => JSON.parse(readFileSync(join(root, file), 'utf8'));

// Index models/*.manifest.json by their declared `app` so auxiliary manifests
// (such as models/sdc-synb0.manifest.json and models/syncro-tutorials.manifest.json)
// contribute to offline-impact ownership and e2e data cache keys without
// repeating directory scans per app.
export function modelManifestsByApp(root) {
  const dir = join(root, 'models');
  const byApp = new Map();
  if (!existsSync(dir)) return byApp;
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.manifest.json')).sort()) {
    const file = `models/${name}`;
    const doc = read(root, file);
    if (typeof doc?.app === 'string' && doc.app) {
      const list = byApp.get(doc.app) ?? [];
      list.push({ file, doc });
      byApp.set(doc.app, list);
    }
  }
  return byApp;
}

export function appInputs(root, id, modelManifests = null) {
  const baseFiles = [`apps/${id}/examples.json`, `models/${id}.manifest.json`, `packages/${id}/model.manifest.json`];
  const discovered = (modelManifests ?? modelManifestsByApp(root)).get(id) ?? [];
  const seen = new Set();
  const documents = [];
  const add = (file, doc = null) => {
    if (seen.has(file)) return;
    seen.add(file);
    documents.push(doc ?? read(root, file));
  };
  for (const file of baseFiles) {
    if (existsSync(join(root, file))) add(file);
  }
  for (const { file, doc } of discovered) add(file, doc);
  for (const file of additionalInputs.get(id) ?? []) add(file);
  const tokens = new Set();
  const collect = (value) => {
    if (typeof value === 'string') tokens.add(value);
    else if (value && typeof value === 'object') {
      for (const field of Object.values(value)) collect(field);
      if (value.base_url && Array.isArray(value.assets)) {
        for (const asset of value.assets) if (asset.filename) tokens.add(value.base_url + asset.filename);
      }
    }
  };
  collect(documents);
  return { documents, tokens };
}

// Follow dependencies on both sides of the diff, including removed URLs.
export function assetClosure(urls, assets) {
  const closure = new Set(urls);
  for (const url of closure) {
    if (typeof url !== 'string' || !url) throw new Error('invalid asset URL');
    const dependencies = assets[url]?.dependencies ?? [];
    if (!Array.isArray(dependencies)) throw new Error('invalid asset dependencies');
    for (const dependency of dependencies) closure.add(dependency);
  }
  return closure;
}
