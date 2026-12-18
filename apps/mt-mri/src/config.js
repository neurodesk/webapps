import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "mt-mri",
  title: "Magnetization Transfer MRI",
  subtitle: "Compute MTsat, T1, R1, and MTR maps from 3D FLASH MRI.",
  version: packageJson.version,
  method: "Magnetization Transfer Saturation (Helms 2008 / Edwards 2026 / hMRI-toolbox with Helms 2015/2021 and Lipp 2023 B1+ correction) and Magnetization Transfer Ratio (MTR).",
  privacy: "All image reading, MTsat/MTR computation, and NIfTI/CSV export run locally inside a browser Web Worker. No files or measurements leave your device.",
});
