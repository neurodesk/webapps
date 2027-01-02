# tumour-report

## 0.2.20270101

### Patch Changes

- @neurodesk/synthsr@0.7.20270101
- @neurodesk/tumour-report@0.2.20270101

## 0.2.20261230

### Patch Changes

- efca98b: Harden lesion, tumour and ARIA reporting workflows against edge-case inputs:

  - **Brain Tumour Report**: Clear a previously loaded tumour mask whenever a new T1c scan replaces the current scan, even when voxel grids match; detect multi-label integer masks (including BraTS/GlioMODA and >16-label instance masks), require an explicit label selection (`--mask-labels` in CLI / `maskLabels` in automation), and refuse requested labels absent from the mask instead of silently returning 0 mL.
  - **Disconnectome (`@neurodesk/nii2tvx`)**: Ignore NaN background voxels, threshold non-binary [0, 1] spline/probabilistic lesion maps at > 0.5 with a visible warning and TSV header note, accept >16-label integer instance masks while refusing continuous anatomical scans and 4D files before downloading atlases, accept all standard NIfTI-1 scalar datatypes and big-endian headers, automatically reorient RAS-stored MNI152NLin6Asym masks to match the atlas grid, and pair two-file inputs by voxel content with a Swap button.
  - **ARIA Report**: Order longitudinal FLAIR and T2\*/SWI pairs chronologically from sidecar timestamps, ISO/14-digit dcm2niix dates, session numbers (leaving ambiguous 8-digit non-YYYYMMDD sessions unassigned), or visit/week/month tokens with multi-key fallthrough, prioritizing dates over ambiguous `pre`/`post` tokens and recording inferred ordering in exported reports; suppress false-positive Severe ARIA-E reports from oblique head-pitch reslicing and partial-FOV edges while preserving lesion sensitivity via full baseline FOV support, symmetric two-pass intensity matching, baseline-only local gradient edge normalization, and an explicit detection-limit caveat when ARIA-E is graded None.
  - **BLAST-CT**: Check that loaded scans are in Hounsfield units using a full min/max pass and coprime sampling stride (accepting thin-slice 512×512×391 scans and interior head crops, and accepting skull-stripped or clipped CTs without air with a warning when interior tissue median lies in the soft-tissue HU band) while refusing shifted (HU + 1024), 8-bit windowed, or MRI inputs.
  - **GlioMODA**: Recognize post-contrast T1 filename conventions (`T1_GD`, `T1_CE`, `T1+C`, `T1w_post`, `T1_w_contrast`, `ce-gad_T1w`) as T1c while keeping `ses-post`, `post_op`, and negated-contrast T1 scans (`no/non/without/wo/ohne`) as native T1.
  - **CALMaR**: Threshold uploaded and atlas-grid lesion masks at >= 0.5 for [0, 1] maps and at >= 50 / >= 127.5 for 0–100 / 0–255 probability maps (ignoring NaN and spline ringing), surfacing threshold warnings in status, the report view, HTML export, and technical log, and refuse empty or non-overlapping masks before review confirmation or reporting.

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [769d02d]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [0bc3260]
- Updated dependencies [efca98b]
- Updated dependencies [95a7309]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [f086c1c]
- Updated dependencies [ba3de9b]
- Updated dependencies [72f6ae1]
- Updated dependencies [ee5d6b6]
- Updated dependencies [da995a7]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [149b107]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [b665dca]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/tumour-report@0.2.20261230
  - @neurodesk/greedy@0.11.20261230
  - @neurodesk/synthsr@0.7.20261230

## 0.2.20261219

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.
- 4522745: Add portable standalone Node.js CLIs (`exes/node-cli`) for Brain Tumour Report (`@neurodesk/tumour-report`), Brainchomp (`@neurodesk/brainchomp`), and Brainchop (`@neurodesk/brainchop`) with shared core packages, offline unit tests, scientific release validation checks, and cross-platform native release workflows.

### Patch Changes

- Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- 685bc7d: Crop the built-in BEAMSTER T1c example volume (and companion validation masks) from the 512 × 512 × 250 radiotherapy FOV to a tight 157 × 218 × 169 head bounding box while preserving the exact RAS affine, removing excess black padding in the viewer.
- Updated dependencies
- Updated dependencies
- Updated dependencies [4522745]
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219
  - @neurodesk/tumour-report@0.2.20261219

## 0.1.20261124

### Minor Changes

- 70d8d24: Add Brain Tumour Report (`tumour-report` and `@neurodesk/tumour-report`): single-scan native-space contrast-enhancing brain tumour segmentation using Raidionics v1.3 (`MRI_Brain` + `MRI_TumorCore/t1c`, WebGPU-compatible ONNX export with automatic CPU WASM fallback), per-lesion native-space morphometry with clickable NiiVue centroid navigation, and optional MNI ICBM152 2009a RADS anatomical characterization via Greedy WebAssembly (laterality, MNI lobes, Schaefer 7/17 networks, 64 BCB subcortical white-matter tracts, and Kommers et al. glioblastoma resectability). Verified against `dbouget/raidionics-rads:v1.3.2-py39-cpu` on BEAMSTER native T1c (`Dice = 1.00000` in Node, `0.99971` in Chromium WASM).

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [01e85d7]
- Updated dependencies [70d8d24]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/greedy@0.10.20261124
  - @neurodesk/tumour-report@0.2.0
  - @neurodesk/synthsr@0.6.20261124
