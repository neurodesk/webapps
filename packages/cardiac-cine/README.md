# @neurodesk/cardiac-cine

Pure-JavaScript 4D short-axis cardiac cine MRI ventricular volumetry, myocardial mass, radial wall thickness, systolic thickening, and regional sector / gated AHA 17-segment analysis.

## CLI usage

```bash
cardiac-cine CINE_4D.nii.gz MASK_4D.nii.gz OUTPUT_DIR --label-convention standard_lv --heart-rate-bpm 67
cardiac-cine CINE_4D.nii.gz MASK_4D.nii.gz OUTPUT_DIR --label-convention acdc --slice-order base_to_apex --anatomical-aha on
cardiac-cine self-check
```

Pass `--report FILE` for a structured JSON artifact report.
