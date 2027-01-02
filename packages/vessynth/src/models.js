import manifest from '../model.manifest.json' with { type: 'json' };

export { manifest };

export const MODELS = Object.freeze(
  manifest.assets.map((asset) => Object.freeze({ ...asset, url: manifest.base_url + asset.filename })),
);

export const DEFAULT_MODALITY = 'TOF';

export const MODALITIES = Object.freeze(MODELS.map((model) => model.id));

export function modelById(id = DEFAULT_MODALITY) {
  const model = MODELS.find((entry) => entry.id === id);
  if (!model) {
    throw new Error(`VesSynth has no model for modality "${id}". Allowed: ${MODALITIES.join(', ')}.`);
  }
  return model;
}
