// DOM-independent configuration and pinned structural prior descriptors.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "functionnectome",
  title: automation.title,
  version: packageJson.version,
});

export const MNI2MM_DIMS = Object.freeze([91, 109, 91]);
export const MNI2MM_AFFINE = Object.freeze([
  Object.freeze([-2, 0, 0, 90]),
  Object.freeze([0, 2, 0, -126]),
  Object.freeze([0, 0, 2, -72]),
  Object.freeze([0, 0, 0, 1]),
]);

// Maximum total float32 output voxels (~600 MB single output buffer) to protect browser tabs from OOM.
export const MAX_OUTPUT_VOXELS = 150_000_000;

// Minimum world-space bounding-box overlap with MNI152 2 mm required before resampling.
export const MIN_MNI_OVERLAP = 0.25;

// Built-in regionwise structural prior assets (all immutable commit-pinned URLs with permissive licenses):
//   - ENIGMA Symmetric 65-bundle White Matter Tractography Atlas (CC-BY-4.0)
//   - Schaefer 2018 100-Parcel 7-Network Cortical Parcellation in FSL MNI152 2mm (MIT)
//   - MNI152NLin2009cAsym 1mm brain template underlay for NiiVue (McConnell BIC permissive notice)
export const BUILTIN_PRIOR_ASSETS = Object.freeze({
  enigmaTvx: Object.freeze({
    name: "enigma_symmetric.tvx.gz",
    url: "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/251637c4e003d4841ea3e28a583bca7dc264a610/disconnectome/atlas/enigma_symmetric.tvx.gz",
    bytes: 7902214,
    sha256: "878fcd273077cbf84e9a4491f438d62c8ba4a6b11dbb88a65bb99706425127f5",
    license: "CC-BY-4.0",
  }),
  schaeferAtlas: Object.freeze({
    name: "Schaefer2018_100Parcels_7Networks_order_FSLMNI152_2mm.nii.gz",
    url: "https://raw.githubusercontent.com/ThomasYeoLab/CBIG/10858c07f8c7de85343be5d8b5ab3fac05efaf61/stable_projects/brain_parcellation/Schaefer2018_LocalGlobal/Parcellations/MNI/Schaefer2018_100Parcels_7Networks_order_FSLMNI152_2mm.nii.gz",
    bytes: 52328,
    sha256: "101cb2e643531826e5d52d35751f3cf7134c394b08b8ce0affa259a224350f67",
    license: "MIT",
  }),
  schaeferLabels: Object.freeze({
    name: "Schaefer2018_100Parcels_7Networks_order_FSLMNI152_2mm.Centroid_RAS.csv",
    url: "https://raw.githubusercontent.com/ThomasYeoLab/CBIG/10858c07f8c7de85343be5d8b5ab3fac05efaf61/stable_projects/brain_parcellation/Schaefer2018_LocalGlobal/Parcellations/MNI/Centroid_coordinates/Schaefer2018_100Parcels_7Networks_order_FSLMNI152_2mm.Centroid_RAS.csv",
    bytes: 3938,
    sha256: "b59d28adece3f956103b77319e76afd2afb95f2df89d7e7964f75bb53325adab",
    license: "MIT",
  }),
  mniTemplate: Object.freeze({
    name: "tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz",
    url: "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/3390ec024ac302bde8f365a4f6169b4a1580538f/fastprep/templates/tpl-MNI152NLin2009cAsym/tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz",
    bytes: 3388655,
    sha256: "0d3f168c8f9990197d6dad59a7bab8e4f144fcc8a4e3e5513053ebd533edc309",
    license: "McConnell Brain Imaging Centre permissive notice",
  }),
});

export function isNiftiFilename(name) {
  return /\.nii(\.gz)?$/i.test(String(name || ""));
}

export function isHdf5Filename(name) {
  return /\.(h5|hdf5)$/i.test(String(name || ""));
}

export function baseStem(name) {
  return String(name || "functionnectome")
    .replace(/\.(nii\.gz|nii)$/i, "")
    .replace(/_bold$/i, "");
}
