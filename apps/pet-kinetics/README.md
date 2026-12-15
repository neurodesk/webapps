# PET Kinetics

Browser-based reference-tissue pharmacokinetic modelling for dynamic 4D PET images.

## Models

- **SRTM** — Simplified Reference Tissue Model solved via Gunn et al. (1997) basis functions (`BP_ND`, `R1`, `k2`, `k2'`, `R²`).
- **SRTM2** — Fixed-`k2'` Simplified Reference Tissue Model (Wu & Carson 2002) with automatic ROI-median `k2'` calibration or fixed `k2'`.
- **LoganRef** — Logan et al. (1996) reference graphical analysis (`DVR`, `BP_ND = DVR − 1`, optional `k2'` efflux term).
- **PatlakRef** — Patlak & Blasberg (1985) reference graphical analysis (`Ki_ref`, `V0`) for irreversibly trapped tracers.

## Inputs

- **Dynamic 4D PET** — Motion-corrected, decay-corrected 4D NIfTI (or DICOM series), up to 128 million samples (512 MiB).
- **Aligned atlas** — Matching-grid 3D integer label map (`0` = background, `1..65535` = ROI labels, up to 512 non-zero labels).
- **Frame timing CSV/TSV** — Contiguous frame schedule starting at `t = 0` with `start_s` and `duration_s` columns in seconds.

## Development

```bash
pnpm --filter @neurodesk/pet-kinetics test
pnpm --filter pet-kinetics test
pnpm --filter pet-kinetics build
pnpm --filter pet-kinetics test:e2e
```
