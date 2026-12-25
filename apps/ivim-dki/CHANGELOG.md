# ivim-dki

## 0.2.20261225

### Patch Changes

- 3713c7d: The `--report` file names its schema version, app and operation, as the other scanner-ready command lines do.
- Updated dependencies [3713c7d]
  - @neurodesk/ivim-dki@0.2.20261225

## 0.2.20261220

### Minor Changes

- bf658e7: Add the IVIM & DKI browser webapp and `@neurodesk/ivim-dki` solver for voxelwise Diffusion Kurtosis Imaging (two-step Veraart WLS / OLS with analytic MK, AK, RK, and Hansen MKT) and Intravoxel Incoherent Motion bi-exponential perfusion-diffusion quantification (segmented and multi-start bounded NLLS) with pinned OpenNeuro `ds005134` DKI and OSIPI TF2.4 3T human abdomen IVIM examples.
- Wave 5 MRI scanner console release: upgrade `vesselcharter`, `dwi2trx`, and `noddi` outputs to `quantitative-map` with verified UCUM units, onboard `sdc` (PyHySCO reverse phase-encoding), `ants-denoise`, and `ivim-dki` portable scanner CLIs, and ship the standalone `petpvc` CLI.

### Patch Changes

- @neurodesk/ivim-dki@0.2.20261220
