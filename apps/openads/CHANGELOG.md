# openads

## 0.2.20261223

### Minor Changes

- Avoid double-gzipping native-space stroke and brain mask NIfTI outputs already returned as `.nii.gz` by `ants.applyTransforms`.

## 0.1.20261223

### Patch Changes

- Fix Node CLI SynthStrip session disposal and native-space brain mask inverse resampling, and record nested `manifest.json` files in portable archives.

## 0.1.20261217

### Patch Changes

- Load report models in small parallel batches while preserving the order of scoring and results.
