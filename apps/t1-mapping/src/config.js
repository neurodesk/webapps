import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "t1-mapping",
  title: "T1 Mapping",
  subtitle: "Fit T1 and R1 maps from VFA, IR, and MOLLI MRI.",
  version: packageJson.version,
  method: "Quantitative T1 and R1 mapping via MOLLI Look-Locker, Barral RD-NLS Inversion Recovery, and Variable Flip Angle SPGR (DESPOT1).",
  privacy: "All image reading, T1 fitting, and NIfTI/CSV export run locally inside a browser Web Worker. No files or measurements leave your device.",
});
