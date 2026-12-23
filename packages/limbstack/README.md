# @neurodesk/limbstack

Multi-stack limb MRI processing CLI and library for FSE slab Z-stitching, automatic limb compartment body masking, dual-echo UTE tendon subtraction (dES), and quantitative ROI metrics.

## CLI usage

```bash
limbstack <slab1.nii.gz> <output-dir> [--slab2 <slab2.nii.gz>] [--slab3 <slab3.nii.gz>] [--ute-e1 <e1.nii.gz> --ute-e2 <e2.nii.gz>] [--segmentation <labels.nii.gz>] [--body-part <leg|thigh|arm>] [--label-scheme <auto|generic|workshop-leg>] [--report <report.json>]
limbstack self-check
```
