# @neurodesk/dce-mri

Pure-JavaScript dynamic contrast-enhanced MRI pharmacokinetic modelling (Extended Tofts, Standard Tofts, Patlak, and model-free iAUC).

## CLI usage

```bash
dce-mri DCE_4D.nii.gz TIMING.csv OUTPUT_DIR --model ExtendedTofts --signal-mode spgr --tr-ms <excitation-ms> --flip-angle-deg <degrees>
dce-mri DCE_4D.nii.gz TIMING.csv OUTPUT_DIR --model Patlak --signal-mode concentration --aif-source csv
dce-mri self-check
```

Pass `--mask FILE` for a 3D ROI/atlas mask, `--t10-map FILE` for a 3D native T10 map (ms), and `--report FILE` for a structured JSON artifact report.
