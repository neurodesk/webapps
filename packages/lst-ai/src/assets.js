import manifest from '../model.manifest.json' with { type: 'json' };
import synthsegManifest from '@neurodesk/synthseg/manifest' with { type: 'json' };
import mdlAGraph from './models/mdlA.json' with { type: 'json' };
import mdlBGraph from './models/mdlB.json' with { type: 'json' };
import mdlCGraph from './models/mdlC.json' with { type: 'json' };

export { manifest };

const byName = Object.fromEntries(
  manifest.assets.map((asset) => [asset.filename, Object.freeze({ ...asset, url: manifest.base_url + asset.filename })]),
);

const GRAPHS = Object.freeze({
  mdlA: mdlAGraph,
  mdlB: mdlBGraph,
  mdlC: mdlCGraph,
});

export const LST_MODELS = Object.freeze(
  ['mdlA', 'mdlB', 'mdlC'].map((variant) => Object.freeze({
    variant,
    ...byName[`models/lst-ai-${variant}.onnx`],
    graph: GRAPHS[variant],
  })),
);

export const LST_MODEL_BY_VARIANT = Object.freeze(
  Object.fromEntries(LST_MODELS.map((model) => [model.variant, model])),
);

export const LST_ATLAS = Object.freeze({
  t1: byName['atlas/sub-mni152_space-mni_t1.nii.gz'],
  t1bet: byName['atlas/sub-mni152_space-mni_t1bet.nii.gz'],
  msmask: byName['atlas/sub-mni152_space-mni_msmask.nii.gz'],
});

export { SYNTHSTRIP_MODEL as SYNTHSTRIP } from '@neurodesk/synthstrip/model';

export const SYNTHSEG = Object.freeze({
  ...synthsegManifest.assets[0],
  url: synthsegManifest.base_url + synthsegManifest.assets[0].filename,
});

export const MODES = Object.freeze(['fast', 'ensemble']);
export const ANNOTATION_MODES = Object.freeze(['atlas', 'synthseg', 'none']);

export function modelsForMode(mode = 'ensemble') {
  if (mode === 'fast') return [LST_MODEL_BY_VARIANT.mdlB];
  if (mode === 'ensemble') return [...LST_MODELS];
  throw new Error(`Unknown LST-AI mode "${mode}". Choose "fast" or "ensemble".`);
}
