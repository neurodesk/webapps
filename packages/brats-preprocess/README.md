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
   offset, extent ratios, brain-union NMI) and per-sequence co-registration NMI/variance checks
   refuse failed alignments (`PreprocessingAlignmentError`) and warn on borderline cases.
