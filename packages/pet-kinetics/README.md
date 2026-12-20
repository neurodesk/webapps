# @neurodesk/pet-kinetics

Pure-JavaScript dynamic 4D PET reference-tissue pharmacokinetic modeling (SRTM, SRTM2, LoganRef, PatlakRef).

## CLI usage

```bash
pet-kinetics PET_4D.nii.gz LABELS_3D.nii.gz TIMING.csv OUTPUT_DIR --model SRTM --reference 6
pet-kinetics PET_4D.nii.gz LABELS_3D.nii.gz TIMING.csv OUTPUT_DIR --model LoganRef --t-star-min 30
pet-kinetics self-check
```

Pass `--report FILE` for a structured JSON artifact report.
