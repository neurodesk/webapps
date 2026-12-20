# @neurodesk/cest-mri

Pure-JavaScript CEST-MRI Z-spectrum B0 correction, MTRasym/MTRrex asymmetry analysis, and 3-pool/4-pool Lorentzian decomposition.

## CLI usage

```bash
cest-mri CEST_4D.nii.gz OUTPUT_DIR --offsets-ppm 300,-5,-4,-3.5,-3,-2,-1,-0.5,0,0.5,1,2,3,3.5,4,5
cest-mri CEST_4D.nii.gz OUTPUT_DIR --offsets-ppm auto --analysis-mode lorentzian --lorentzian-model 3pool
cest-mri self-check
```

Pass `--b0map FILE` for an external 3D B0 shift map (ppm), `--mask FILE` for a 3D ROI mask, and `--report FILE` for a structured JSON artifact report.

Note: `dcm2niix` does not normally write `OffsetsPpm` into BIDS sidecars; scanner sites using `cest-mri` typically configure `--offsets-ppm` explicitly for each protocol unless a custom sidecar supplies `OffsetsPpm` / `SaturationOffsetsPpm`.
