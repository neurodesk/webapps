import pkg from "../package.json" with { type: "json" };

export const APP = {
  id: "cest-mri",
  title: "CEST-MRI",
  version: pkg.version,
  fileHint: "4D CEST Z-spectrum NIfTI or DICOM series",
  outputs: [
    "mtr_asym_pct",
    "mtr_rex_pct",
    "amide_amp_pct",
    "noe_amp_pct",
    "mt_amp_pct",
    "mtr_rex_amide_pct",
    "b0_ppm",
    "z_target",
    "water_fwhm_ppm",
    "fit_rmse",
    "m0",
    "metrics",
    "spectra",
    "provenance",
  ],
};
