# @neurodesk/brats-preprocess

Shared BraTS/SRI24 native-space preprocessing and native-grid back-projection for
`@neurodesk/aurora` and `@neurodesk/gliomoda` (command lines and web applications).

## Pipeline

1. **Unified orientation reader (`readNativeNifti` / `readNativeNiftiAsync`):**
   - Both apps and both runtimes (Node CLI and browser Web Workers) read NIfTI-1/2 with NiBabel /
     NiiVue precedence (`sform > qform > pixdim LAS fallback`) and consistent spatial unit scaling
     (`m`, `mm`, `µm`). Conflicting `sform`/`qform` handedness is refused; same-handedness corner
     discrepancies > 1 mm use `sform` with a warning and emit a clean mm header for native outputs.
2. **Detection (`--preprocess auto|always|never`):**
   - `auto` (default): bypassing preprocessing requires positive anatomical evidence—canonical
     `240 × 240 × 155` 1 mm SRI24/BraTS geometry (right-handed, `+Z` superior, canonical origin),
     clean corners, plausible brain volume, and tight agreement with the SRI24 brain envelope
     (Dice ≥ 0.80, ≤ 2% outside +8 mm dilation, centroid ≤ 12 mm). Genuine BraTS/UPENN inputs
     bypass for byte-identical regression; skull-on, shifted, axis-flipped, and off-grid inputs
     are preprocessed.
   - `always`: run full alignment, skull stripping, and native-grid back-projection.
   - `never`: bypass preprocessing and enforce the strict `240 × 240 × 155`, 1 mm contract.
3. **Centre sequence:** `t1c` when supplied, otherwise first available in `t1c → t1n → t2f → t2w`.
4. **Two-pass rigid alignment & single interpolation:**
   - Secondary sequences are rigidly co-registered (6 DOF NMI) to the centre sequence.
   - Pass 1 registers the full-head centre sequence to the pinned SRI24 1 mm template
     (`atlastImage.nii.gz`, CC BY-SA 3.0) for skull stripping (`synthstrip` default, `mindgrab`,
     `bet`, or `none`).
   - Pass 2 refines the skull-stripped centre brain rigidly against the stripped SRI24 brain
     (2 mm, 6 DOF NMI) to eliminate neck/jaw/defacing rotation bias, then composes
     `M_atlas_to_center = M_pass1 · M_refine` and `M_atlas_to_s = M_center_to_s · M_atlas_to_center`
     so every sequence is interpolated **once** directly from its native grid onto SRI24.
5. **Back-projection & calibrated QC:** The brain mask and model output probabilities are linearly
   resampled back to the native centre grid through `M_atlas_to_center⁻¹` and thresholded on the
   native grid. Independent SRI24 brain-mask comparison (Dice, outside-dilated fraction, centroid
   offset, extent ratios, brain-union NMI) and per-sequence co-registration NMI/variance/left–right
   mirror checks refuse failed alignments (`PreprocessingAlignmentError`) and warn on borderline cases.

## Limitations & Attribution

- **Analysis scope & research use:** Only tissue inside the extracted brain is analysed. Tumours at
  the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask.
  An empty result does not exclude disease. Research use only, not for diagnosis.
- **Calibration scope:** QC thresholds were calibrated on a small set of adult clinical heads and
  no paediatric scans; paediatric or severely atypical heads may trigger warnings or require review.
- **Single-sequence laterality:** For a single T1c scan (or any single-sequence input), left–right
  mirroring cannot be detected from image content alone and relies on NIfTI header handedness
  (`readNativeNifti` refuses conflicting `sform`/`qform` handedness). Multi-sequence runs compare
  each secondary image as-is against its left–right mirror and warn when the mirrored image agrees
  better with the centre sequence.
- **SynthStrip weights:** Hoopes et al., *NeuroImage* 260 (2022) 119474
  (`https://doi.org/10.1016/j.neuroimage.2022.119474`). Original weights (`synthstrip.1.pt`) from
  `https://surfer.nmr.mgh.harvard.edu/docs/synthstrip/`, redistributed under **CC BY 4.0**
  (`https://creativecommons.org/licenses/by/4.0/`), converted from PyTorch to ONNX with split
  decoder operations by Neurodesk. Package wrapper code (`@neurodesk/brats-preprocess`,
  `@neurodesk/synthstrip`) is Apache-2.0.
