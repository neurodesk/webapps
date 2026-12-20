# @neurodesk/dixon-fat

Pure-JavaScript multi-echo Dixon fat fraction, water/fat separation, R2*, and off-resonance mapping for quantitative MRI.

## CLI usage

```bash
dixon-fat MAG_4D.nii.gz OUTPUT_DIR --phase PHASE_4D.nii.gz --echo-times 1.2,2.4,3.6,4.8,6.0,7.2
dixon-fat MAG_4D.nii.gz OUTPUT_DIR --mode multi-echo-mag --echo-times auto
dixon-fat WATER_3D.nii.gz OUTPUT_DIR --fat FAT_3D.nii.gz --mode dixon-pair
dixon-fat self-check
```

Pass `--mask FILE` for a 3D integer ROI mask and `--report FILE` for a structured JSON artifact report.
