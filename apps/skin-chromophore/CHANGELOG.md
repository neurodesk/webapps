# skin-chromophore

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

- 6a37bff: Exclude dark room, glove, and drape borders from wound planimetry skin estimation and seeded region growing, reset the active canvas tool and cursor readout on photo switch, and make skin chromophore auto-ROI robust when large erythematous or pigmented lesions overlap the outer ring.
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

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [6a37bff]
- Updated dependencies [a72c04c]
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
  - @neurodesk/skin-chromophore@0.2.20261230
