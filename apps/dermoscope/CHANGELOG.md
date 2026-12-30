# dermoscope

## 0.2.20261230

### Minor Changes

- a72c04c: Add the Dermatology Webapps catalogue (`dermatologyapps.sciget.org`) with five browser-native dermatology imaging applications and pinned open-licensed examples:

  - **Dermoscope ABCD** (`dermoscope`): DullRazor hair removal, Shades of Gray color constancy, vignette masking, Otsu lesion segmentation, and experimental ABCD morphometrics.
  - **Skin Chromophore** (`skin-chromophore`): sRGB-to-CIELAB colorimetry, Individual Typology Angle (ITA°) typology mapping, RGB erythema/melanin optical-density proxies, and Target-vs-Reference CIEDE2000 analysis.
  - **Wound Planimetry** (`wound-planimetry`): interactive two-point ruler calibration, wound bed segmentation, oriented length × width planimetry, and color-based RYB tissue estimates.
  - **DermCompare** (`derm-compare`): multi-scale rigid sequential dermoscopy registration with Curtain, Flicker, Checkerboard, and CIEDE2000 change views.
  - **DermViT** (`dermvit`): local 7-class HAM10000 Vision Transformer classification (`onnxruntime-web`) with optional Shades of Gray normalization and occlusion sensitivity maps.

- 640ec46: Add portable standalone command-line packages (`@neurodesk/dermvit`, `@neurodesk/dermoscope`, `@neurodesk/skin-chromophore`, `@neurodesk/derm-compare`, `@neurodesk/wound-planimetry`) sharing a single pure-JS scientific core with each dermatology webapp, packaged for Linux x64, Windows x64, and macOS Apple silicon via `exes/node-cli`.

### Patch Changes

- 2c3ccd3: Fix preclinical, cardiac, lung, and dermoscopy edge cases:

  - **BrkRaw**: use `PVM_SPackArrSliceDistance` directly without adding `PVM_SPackArrSliceGap` a second time, warn when method slice distance disagrees with `VisuCorePosition`, decode ParaVision 5.1 derived reconstructions missing `VisuCoreFrameType`, mark spectroscopic CSI/EPSI scans non-convertible, accept `.PvDatasets` and ZIP-signature archives, preserve zero-padded scan/reconstruction folders (with a warning on duplicate numeric folder IDs), and surface study warnings with a study selector that restores the active study on cancel/error and disables Convert on studies with no convertible reconstructions.
  - **Dermoscope**: keep the direct lesion outline unless it hugs the frame edge (preserving large centered lesions), apply peripheral illumination-falloff correction and border-strip penalties only for edge-hugging outlines, and refuse unreliable edge-shadow or fragmented low-contrast masks instead of reporting misleading ABCD scores.
  - **DermCompare**: exclude circular dermoscope vignette falloff during alignment verification so unrelated lesions sharing a round field of view are rejected, and warn on low-confidence NCC or large frame-wide color differences.
  - **Lung CT Densitometry**: exclude border-padded exterior room air and CT table cavities without losing lungs that touch 0/NaN padding (lungs-only, clipped `[-1000, 0]`, or circular FOV scans), reject degenerate speckle-only auto-masks, and accept unitless `xyzt_units=0` NIfTI headers as millimetres with a warning in the report and provenance.
  - **Cardiac Cine**: skip partially contoured frames when auto-selecting ED/ES on multi-slice stacks (≥4 slices) and warn on low ES slice coverage, ignore implausible default `pixdim[4]` frame spacing (such as 1 s) while letting explicit frame duration win on multi-beat cines (evaluating PER/PFR over interior frames and reporting unavailable non-periodic filling/ejection phases as missing rather than `0`), reject swapped intensity images (>128 distinct values) while allowing multi-organ label masks with a convention warning, and accept unitless `xyzt_units=0` NIfTI headers as millimetres with a warning.
  - **Rodent Atlas**: refuse severe subject-to-atlas physical extent mismatches (>6×, such as ×10 rodent voxel scaling) before launching registration, warn on moderate mismatches (3×–6×), and evaluate post-registration quality using in-foreground label coverage, in-label template correlation, and atlas volume ratio.

- d37c324: Fix shared file reading, page-drop routing, and progress-bar edge cases across webapps:

  - Decode big-endian 16/32-bit horizontal-predictor (predictor 2) and float floating-point-predictor (predictor 3) TIFFs accurately instead of corrupting pixels.
  - Convert 8-bit YCbCr and 4-ink CMYK (`InkSet` 1) TIFF pages (including JPEG-compressed H&E slides) to RGB planes in `openTiffPlanes`, keep CIELab and custom/multi-ink separated TIFFs as raw sample planes, and refuse non-JPEG chroma-subsampled YCbCr cleanly.
  - Scale `writeTiffStack` X/YResolution denominators by powers of ten so sub-nanometre electron microscopy pixel sizes round-trip without uint32 overflow while keeping normal TIFF output byte-identical.
  - Report unsupported 1-bit bilevel TIFF masks as 1-bit rather than 0-bit.
  - Read JPEG EXIF orientation so portrait/rotated phone photos load upright instead of failing with a header dimension mismatch.
  - Treat unspecified NIfTI spatial units (`xyzt_units = 0`, nibabel/MATLAB default) as millimetres with a report warning, accept single-slice 3D/2D NIfTI volumes and NaN background voxels in quantitative apps, and report truncated `.nii.gz` files clearly instead of "Failed to fetch" or "Invalid image size".
  - Show truncated NIfTI load errors in MuscleMap and SeedSeg and keep Run disabled until a valid image loads.
  - Route multi-contrast page drops by BIDS/clinical contrast filename (`data-contrast`) in BISON and LST-AI, and accept two dropped files together in Interval Tools and Expression Map.
  - Stop indeterminate footer progress animations when a load fails or ends without `end()`.
  - Accept transposed `N × 3` bvec tables, comma-separated gradient files, and `NaN` directions on `b0` volumes in the shared diffusion gradient parsers and DWI2TRX.

- 2561cf8: Keep application navigation compact on small screens, show file guidance beside the input picker, and keep progress and cancellation visible on phones. Add desktop sidebar resizing, a full-screen viewer, inline field feedback, clearer result formats and catalogue filters. N4, Cellpose and Dermoscope offer grouped result downloads. N4 also offers synchronized original and corrected views for 3D images.

  Calcium Imaging shows the registered movie’s TIFF format without encoding the movie until download.

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [2c3ccd3]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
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
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [640ec46]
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
  - @neurodesk/dermoscope@0.2.20261230
