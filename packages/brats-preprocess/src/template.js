// Pinned SRI24 T1 head atlas template on the 240 x 240 x 155, 1 mm isotropic BraTS/SRI24 grid.
// Redistributed unmodified under Creative Commons Attribution-ShareAlike 3.0 Unported (CC BY-SA 3.0).
// Citation: Rohlfing T, Zahr NM, Sullivan EV, Pfefferbaum A. Human Brain Mapping. 2010;31(5):798-819.

export const SRI24_DIMS = Object.freeze([240, 240, 155]);

export const SRI24_AFFINE = Object.freeze([
  Object.freeze([-1, 0, 0, 0]),
  Object.freeze([0, -1, 0, 239]),
  Object.freeze([0, 0, 1, 0]),
  Object.freeze([0, 0, 0, 1]),
]);

// Approximate voxel centroid of the brain in SRI24 (from brats_sri24_skullstripped.nii).
export const SRI24_BRAIN_CENTROID_VOX = Object.freeze([118.6, 136.1, 75.1]);

// Pinned immutable copy from CBICA/CaPTk (the original BraTS pipeline SRI24 T1 template).
export const SRI24_TEMPLATE = Object.freeze({
  id: 'sri24-t1-1mm',
  filename: 'atlastImage.nii.gz',
  bytes: 9274577,
  sha256: '423fcd9a077586d2a31d2834dd1d4aedd40ae1bda10ffbfeb8c059705a550e10',
  license: 'CC-BY-SA-3.0',
  licenseUrl: 'https://raw.githubusercontent.com/CBICA/CaPTk/cce88180d3159546a057b32ca9b4172d3ee2624d/data/sri24/LICENSE',
  url: 'https://raw.githubusercontent.com/CBICA/CaPTk/cce88180d3159546a057b32ca9b4172d3ee2624d/data/sri24/atlastImage.nii.gz',
  dims: SRI24_DIMS,
  spacingMm: Object.freeze([1, 1, 1]),
});
