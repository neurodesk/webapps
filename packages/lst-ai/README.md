# @neurodesk/lst-ai

LST-AI multiple sclerosis lesion segmentation and McDonald criteria anatomical region
annotation for browsers and the command line, porting [CompImg/LST-AI](https://github.com/CompImg/LST-AI)
(`v2.0.0-data`, MIT).

## Command line

```sh
lst-ai --t1 T1w.nii.gz --flair FLAIR.nii.gz --output results
lst-ai --t1 T1w.nii.gz --flair FLAIR.nii.gz --output results --mode fast --annotate atlas
lst-ai --t1 T1w.nii.gz --flair FLAIR.nii.gz --output results --annotate synthseg
lst-ai download-models
lst-ai self-check
```

Outputs are written in native FLAIR space:
- `<FLAIR>_space-flair_seg-lst.nii` — binary MS lesion mask
- `<FLAIR>_space-flair_desc-annotated_seg-lst.nii` — 4-class McDonald region mask (`1` Periventricular, `2` Juxtacortical, `3` Subcortical, `4` Infratentorial)
- `<FLAIR>_space-flair_seg-lst_prob.nii` — ensemble lesion probability map
- `<FLAIR>_lesion_stats.csv` and `<FLAIR>_annotated_lesion_stats.csv` — summary statistics with `Num_Lesions` (6-connected, matching upstream `lst_ai/stats.py`) and `Num_Lesions_26` (26-connected, matching `lesions.tsv` and the web summary; per-region `Num_Lesions_26` comes from `lesions.tsv` and excludes unclassified lesions, so the regional sum can be smaller than the total)
- `<FLAIR>_lesions.tsv` — per-lesion table (26-connected components, region, voxels, volume in mL, scanner centroid)

## Validation

Models (`lst-ai-mdl{A,B,C}.onnx`) are exported from `CompImg/LST-AI` `v2.0.0-data` PyTorch
checkpoints by `apps/lst-ai/scripts/export_model.py` with native `InstanceNormalization`
(`eps=1e-3`) and float16 weight storage (arithmetic stays float32). On MSLesSeg P57 at
`192³`, the exported float16 ONNX matches upstream PyTorch `NNUNet3D` at Dice `0.9969`, and
the browser streamed CPU executor (`@neurodesk/runtime-support/streamed-onnx`) matches
ONNX Runtime to `1.8 × 10⁻⁶`.
