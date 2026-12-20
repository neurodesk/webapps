# @neurodesk/microct-bone

Pure-JavaScript 3D Micro-CT trabecular and cortical bone morphometry (BV/TV, BS/BV, Tb.Th, Tb.Sp, Tb.N, Conn.D, Ct.Th, Ct.Ar, Tt.Ar, polar moment J).

## CLI usage

```bash
microct-bone bone_3d.nii.gz OUTPUT_DIR --analysis-mode trabecular --threshold-mode auto
microct-bone femur_3d.nii.gz OUTPUT_DIR --analysis-mode cortical --slice-axis z --mask voi.nii.gz
microct-bone self-check
```

Pass `--report FILE` for a structured JSON artifact report.
