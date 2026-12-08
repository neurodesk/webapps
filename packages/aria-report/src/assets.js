import manifest from '../model.manifest.json' with { type: 'json' };
import { FLAMES_FOLDS } from '@neurodesk/white-matter-lesions/assets';
import { SYNTHSTRIP_MODEL as SYNTHSTRIP } from '@neurodesk/synthstrip/model';
import { assetById as tumourAssetById } from '@neurodesk/tumour-report/models';

export { manifest, FLAMES_FOLDS, SYNTHSTRIP };

export const SHIVA_CMB_FOLDS = Object.freeze(
  manifest.assets.map((asset) => Object.freeze({ ...asset, url: manifest.base_url + asset.filename })),
);

export const SHIVA_ENSEMBLE_SIZES = Object.freeze([1, 3, SHIVA_CMB_FOLDS.length]);

export function mniAtlasAssets() {
  return {
    template: tumourAssetById('mni-icbm152-t1-brain'),
    lateralisation: tumourAssetById('mni-lateralisation'),
    lobes: tumourAssetById('mni-lobes'),
  };
}
