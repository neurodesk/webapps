# @neurodesk/brats-preprocess

Shared BraTS/SRI24 native-space preprocessing and native-grid back-projection for
`@neurodesk/aurora` and `@neurodesk/gliomoda` (command lines and web applications).

## Pipeline

1. **Detection (`--preprocess auto|always|never`):**
   - `auto` (default): inputs already on the exact `240 × 240 × 155`, 1 mm cardinal BraTS/SRI24
     grid and skull-stripped bypass preprocessing so model outputs are byte-identical to the
     atlas-space baseline. Inputs on the `240 × 240 × 155` grid that still carry a skull (high
     foreground volume, border/neck occupancy, or unzeroed corners) are detected and preprocessed.
   - `always`: run full alignment, skull stripping, and native-grid back-projection.
   - `never`: bypass preprocessing and enforce the strict `240 × 240 × 155`, 1 mm contract.
2. **Centre sequence:** `t1c` when supplied, otherwise first available in `t1c → t1n → t2f → t2w`.
3. **Rigid alignment & single interpolation:** Secondary sequences are rigidly registered (6 DOF,
   NMI via `@neurodesk/greedy`) to the centre sequence, and the centre sequence is rigidly
   registered to the pinned SRI24 1 mm template (`atlastImage.nii.gz`, CC BY-SA 3.0). Transforms
   are composed (`M_atlas_to_s = M_center_to_s · M_atlas_to_center`) so every sequence is
   interpolated **once** onto SRI24.
   *(Difference vs `brainles-preprocessing`: `brainles-preprocessing` reslices secondary sequences
   twice—once onto the centre sequence and once onto the atlas—whereas we compose the rigid
   matrices for a single interpolation.)*
4. **Brain extraction (`--skull-strip synthstrip|bet|mindgrab|none`):** Following
   `brainles-preprocessing`, brain extraction runs in SRI24 atlas space on the centre sequence
   using our existing tools (SynthStrip default, MindGrab, BET), and the single binary brain mask
   is applied to every sequence.
5. **Back-projection & QC:** The brain mask and model output probabilities are linearly resampled
   back to the native grid of the centre input (through `M_atlas_to_center⁻¹`) and thresholded on
   the native grid. Implausible brain volume or failed alignment raises a clear error or warning.
