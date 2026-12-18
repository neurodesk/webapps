import pkg from "../package.json" with { type: "json" };

export const APP = {
  id: "dsc-mri",
  title: "DSC-MRI Brain Perfusion",
  version: pkg.version,
  fileHint: "4D T2*-weighted GRE-EPI DSC-MRI NIfTI or DICOM series",
  outputs: [
    "rcbv",
    "rcbv_norm",
    "rcbf",
    "mtt",
    "tmax",
    "ttp",
    "k2",
    "svd_threshold",
    "aif_mask",
    "valid_mask",
    "metrics",
    "curves",
    "provenance",
  ],
};
