# @neurodesk/pc-flow

Pure-JavaScript 2D cine phase-contrast MRI blood and CSF flow quantification, polynomial static-tissue background correction, and 2D + temporal aliasing unwrapping.

## CLI usage

```bash
pc-flow PHASE_4D.nii.gz OUTPUT_DIR --magnitude MAG_4D.nii.gz --venc 100 --phase-encoding cm_s
pc-flow PHASE_4D.nii.gz OUTPUT_DIR --magnitude MAG_4D.nii.gz --mask ROI.nii.gz --background-order linear --unwrap-aliasing on
pc-flow PHASE_4D.nii.gz OUTPUT_DIR --mask ROI.nii.gz --background-order none
pc-flow self-check
```

Pass `--report FILE` for a structured JSON artifact report.
