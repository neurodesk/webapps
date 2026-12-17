import { existsSync, readFileSync } from 'node:fs';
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

export function appInputs(root, id) {
  const files = [`apps/${id}/examples.json`, `models/${id}.manifest.json`, `packages/${id}/model.manifest.json`];
  const inputs = [...files.filter((file) => existsSync(join(root, file))), ...(additionalInputs.get(id) ?? [])];
  const documents = inputs.map((file) => read(root, file));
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
