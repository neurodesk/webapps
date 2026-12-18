# Magnetization Transfer MRI

Compute voxelwise Magnetization Transfer Saturation (**MTsat**, p.u.), apparent longitudinal relaxation (**T1** in s, **R1** in s⁻¹), and Magnetization Transfer Ratio (**MTR**, %) directly in the browser from 3D multi-echo FLASH volumes (`MTw`, `PDw`, `T1w`) with optional transmit $B_1^+$ correction (Helms 2015/2021 or Lipp 2023) and ROI label summary statistics.

## Verification

- Offline unit tests: `pnpm --filter @neurodesk/mt-mri test`
- App integration tests: `pnpm --filter mt-mri test`
- Live Docker container parity check against `vnmd/qmrlab_3.0.0` and `hMRI-toolbox` (`2b7e548`):
  `python3 packages/mt-mri/validation/verify_reference.py --data-dir "$TMPDIR/mt-mri-prep/upload"`
- End-to-end browser tests: `pnpm --filter mt-mri test:e2e`
