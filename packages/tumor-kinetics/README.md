# @neurodesk/tumor-kinetics

Pure-JavaScript longitudinal tumor volumetry, threshold-derived RECIST 1.1 / RANO-BM / RANO 2.0 response tracking, nonlinear growth kinetics (exponential, Gompertz, logistic), and 3D spatial change mapping.

## CLI usage

```bash
tumor-kinetics visit1.nii.gz visit2.nii.gz visit3.nii.gz OUTPUT_DIR --timepoints 0,52,140 --target-labels 1,2
tumor-kinetics longitudinal_4d.nii.gz OUTPUT_DIR --timepoints 0,8,16 --time-unit weeks
tumor-kinetics self-check
```

Pass `--report FILE` for a structured JSON artifact report.
