# r2star-iron Examples

Both shipped example volumes are prepared deterministically by `apps/r2star-iron/scripts/prepare_example.py` from open CC BY 4.0 Zenodo archives and pinned to Hugging Face dataset `neurodeskorg/webapps` at commit `5c077a639d649198db711ae2a51fc4f00b8417e5`.

1. **`abdomen_inphase_3t_12echo.nii.gz`** (`1,103,981 B`, SHA-256 `2900574d06af65b0caaa695d104550707388c12eb5ace602dda9e3bed6ede62c`)
   - Source: Zenodo `4762501` (`https://doi.org/10.5281/zenodo.4762501`), `siemens.zip` (MD5 `f3378e0f1b93e302b6d6fba29bdb7e73`), CC BY 4.0, Alexander James Daniel (UKRIN-MAPS).
   - Modifications: The 12 single-echo `int16` NIfTI volumes (`e1..e12`) were stacked losslessly into one 4D `int16` NIfTI (`128 x 128 x 5 x 12`, `3.0 x 3.0 x 5.0 mm`), preserving exact sform/qform affines and `xyzt_units = 10` (`mm, sec`), resetting `pixdim[4] = 0`, and clearing `descrip` and `aux_file`. Source JSON sidecars (containing institution/station/serial metadata) were not uploaded.
   - Nominal 3T (2.894 T / 123.247 MHz Siemens Prisma) in-phase echo times: `4.61, 9.22, 13.83, 18.44, 23.05, 27.66, 32.27, 36.88, 41.49, 46.10, 50.71, 55.32 ms`.

2. **`iron_fecl3_vials_3t_11echo.nii.gz`** (`217,218 B`, SHA-256 `6624fcc282f635d716a75936b2fca159718377839c648206e28f499c83c6fa3a`)
   - Source: Zenodo `10868361` (`https://doi.org/10.5281/zenodo.10868361`), `T2star.zip` (MD5 `f387357a0b4024ca62e979203eff9def`), CC BY 4.0, Ben Tatman (`qsgrc` community).
   - Modifications: The 11 Siemens Prisma_fit 3T DICOM slices (`TE = 4..24 ms` in 2 ms steps, pixel range `[0, 1769]`) were converted losslessly to 4D `int16` NIfTI (`128 x 128 x 1 x 11`, `0.9765625 x 0.9765625 x 6.0 mm`) with exact LPS-to-RAS affine (`det = +5.722045898 mm^3`, `xyzt_units = 10`) and a fresh scrubbed header (`descrip` and `aux_file` empty; all DICOM patient/study tags stripped).
