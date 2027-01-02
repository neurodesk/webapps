# @neurodesk/white-matter-lesions

## 0.7.20270101

### Patch Changes

- @neurodesk/synthsr@0.7.20270101

## 0.7.20261230

### Patch Changes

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
  - @neurodesk/synthsr@0.7.20261230
  - @neurodesk/synthstrip@0.2.0

## 0.7.20261219

### Minor Changes

- Add machine-readable `scanner.json` run contracts stamped into portable CLI archives, Ed25519-signed `scanner-catalog.json` generation/verification, static Linux ELF glibc/GLIBCXX baseline verification, structured `--report <file>` JSON output across all 12 scanner CLIs, `--classical-only` offline mode + `--report` for QSMbly, and the consolidated pure-Rust `exes/qiba-msk` CLI.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219

## 0.6.20261218

### Patch Changes

- Avoid V8 JavaScript heap out-of-memory aborts on high-resolution 3D FLAIR scans by replacing `Uint8Array.from(typedArray, mapFn)` with direct typed-array loops in `nonzeroMask` and `threshold`.

## 0.5.20261124

### Patch Changes

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/synthsr@0.6.20261124
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/synthsr@0.6.20261119
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/synthsr@0.6.20261113
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/synthsr@0.6.20261111
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/synthsr@0.6.20261109
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/synthsr@0.6.20261108
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/synthsr@0.6.20261104
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/synthsr@0.6.20261103
  - @neurodesk/synthstrip@0.2.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/synthsr@0.6.20261103
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/synthsr@0.6.20261031
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261027

### Patch Changes

- Retry transient interruptions while reading model downloads and validation inputs, keeping checksum failures immediate and incomplete bytes out of the cache.
- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/synthsr@0.6.20261027
  - @neurodesk/synthstrip@0.2.0
- Retry bounded transient CI download failures without weakening checksums, handle Windows lockfile line endings, and improve NODDI input mismatch diagnostics. Add early catalog integration checks and register generated app offline workflows and standalone exceptions.
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/synthsr@0.6.20261027
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261025

### Patch Changes

- @neurodesk/synthsr@0.6.20261025
- @neurodesk/synthstrip@0.2.0
- Updated dependencies [99037b6]
  - @neurodesk/synthsr@0.6.20261025
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261024

### Patch Changes

- @neurodesk/synthsr@0.6.20261024
- @neurodesk/synthstrip@0.2.0
- Updated dependencies
  - @neurodesk/synthsr@0.6.20261024
  - @neurodesk/synthstrip@0.2.0

## 0.5.20261022

### Patch Changes

- 330f5b3: Keep the exact NiiVue rc.33 release-age exception effective by removing its obsolete rc.14 exception. Frozen installs can use the reviewed rc.33 build immediately without relaxing the age policy for other versions.

  Reject duplicate exact package names in the release-age exclusions, which pnpm evaluates using the first match. Keep exact version unions and distinct package patterns valid, and remove the obsolete shadowing niimath exception.

- @neurodesk/synthsr@0.6.20261022
- @neurodesk/synthstrip@0.2.0

## 0.5.20261020

### Patch Changes

- @neurodesk/synthsr@0.6.20261020
- @neurodesk/synthstrip@0.2.0
- @neurodesk/synthstrip@0.1.5
- Updated dependencies [d1fa022]

  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5

- Updated dependencies
  - @neurodesk/synthstrip@0.2.0
- @neurodesk/synthsr@0.6.20261020

- @neurodesk/synthstrip@0.1.5

- Updated dependencies [d1fa022]
  - @neurodesk/synthsr@0.6.20261020
  - @neurodesk/synthstrip@0.1.5

## 0.5.20261019

### Patch Changes

- @neurodesk/synthsr@0.6.20261019

- @neurodesk/synthstrip@0.1.5

- Updated dependencies [da2584b]
  - @neurodesk/synthsr@0.6.20261019
  - @neurodesk/synthstrip@0.1.5

## 0.5.20261018

### Patch Changes

- @neurodesk/synthsr@0.6.20261018
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261018

- @neurodesk/synthstrip@0.1.5

## 0.4.20261018

### Patch Changes

- @neurodesk/synthsr@0.6.20261018
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261018

- @neurodesk/synthstrip@0.1.5

## 0.4.20261017

### Patch Changes

- 202fd16: Step through segmented lesions in the viewer. ‹ and › centre the crosshair on each lesion in turn, largest first, and the Overlay toggle hides the mask or probability map to check the FLAIR beneath. The Output section shows the lesion count and the total, largest, median and smallest lesion volume. `lesionResults` now also returns the ranked lesions (`lesions`: volume and centroid in mm).
  - @neurodesk/synthsr@0.6.20261017
  - @neurodesk/synthstrip@0.1.5

## 0.3.20261016

### Patch Changes

- @neurodesk/synthsr@0.6.20261016
- @neurodesk/synthstrip@0.1.5
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261016

## 0.3.20261015

### Patch Changes

- @neurodesk/synthsr@0.6.20261015
- @neurodesk/synthstrip@0.1.5
- 84d192a: FLAMeS no longer rejects high-resolution FLAIR. A 0.4 mm 3D FLAIR of
  544 × 544 × 480 voxels exceeded SynthSR's 128 Mi voxel reader cap and failed
  with "Unsupported image dimensions". An input finer than FLAMeS's
  1 × 0.9 × 0.9 mm grid is now downsampled to that grid with nnU-Net's cubic
  resampling before brain extraction. Inputs up to 512 Mi voxels are accepted.
  The mask, probability map and table then use the resampled grid; the web app
  shows them over the resampled FLAIR and offers it for download, and the
  `flames` command writes it as `INPUT_flair_resampled.nii`. Inputs at or
  coarser than 1 × 0.9 × 0.9 mm are unchanged. `readVolume` in
  `@neurodesk/synthsr` takes an optional `maxVoxels` cap.
- Updated dependencies [84d192a]

  - @neurodesk/synthsr@0.6.20261015

- @neurodesk/synthsr@0.6.20261015

- @neurodesk/synthstrip@0.1.5

- 84d192a: FLAMeS no longer rejects high-resolution FLAIR. A 0.4 mm 3D FLAIR of
  544 × 544 × 480 voxels exceeded SynthSR's 128 Mi voxel reader cap and failed
  with "Unsupported image dimensions". An input finer than FLAMeS's
  1 × 0.9 × 0.9 mm grid is now downsampled to that grid with nnU-Net's cubic
  resampling before brain extraction. Inputs up to 512 Mi voxels are accepted.
  The mask, probability map and table then use the resampled grid; the web app
  shows them over the resampled FLAIR and offers it for download, and the
  `flames` command writes it as `INPUT_flair_resampled.nii`. Inputs at or
  coarser than 1 × 0.9 × 0.9 mm are unchanged. `readVolume` in
  `@neurodesk/synthsr` takes an optional `maxVoxels` cap.

- Updated dependencies [84d192a]
  - @neurodesk/synthsr@0.6.20261015

## 0.3.20261014

### Patch Changes

- Updated dependencies [850e642]
  - @neurodesk/synthsr@0.6.20261014
  - @neurodesk/synthstrip@0.1.5

## 0.3.20261012

### Patch Changes

- @neurodesk/synthsr@0.6.20261012
- @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261012

- @neurodesk/synthstrip@0.1.5

## 0.3.20261010

### Minor Changes

- Load each verified FLAMeS fold after the previous inference session is released, rather than retaining all five model graphs. Stream the command line's model preflight checks while preserving early missing or corrupt file refusal. Keep the model pins, inference parameters and output reference gates unchanged, and measure the complete five-fold browser workflow in Chrome and native Safari.

### Patch Changes

- @neurodesk/synthsr@0.6.20261010
- @neurodesk/synthstrip@0.1.5
- Updated dependencies

  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5

- @neurodesk/synthsr@0.6.20261010

- @neurodesk/synthstrip@0.1.5

- Updated dependencies
  - @neurodesk/synthsr@0.6.20261010
  - @neurodesk/synthstrip@0.1.5

## 0.2.20261009

### Patch Changes

- Updated dependencies [bb10737]
  - @neurodesk/synthstrip@0.1.4
  - @neurodesk/synthsr@0.6.20261009

## 0.2.20261007

### Minor Changes

- 5ec8fe3: Add the `flames` command line: FLAMeS lesion segmentation on the CPU with ONNX Runtime Node, writing the web app's lesion mask, probability map and lesion table under the same names. It takes the app's `--folds 1|5` and `--skull-stripped` settings, installs SynthStrip and all five folds with SHA-256 checks on every load, and ships as portable Linux x64 and Windows x64 archives and a signed macOS arm64 installer that each bundle Node and the models. Each release must reproduce the web app's lesion count, mask volume and summed probability, as recorded in a browser, on the pinned example with one fold and with the ensemble. With one fold it must also match the web app's WebAssembly pipeline at mask Dice 0.998 or better, with no probability more than 0.1 apart. The pipeline moves into the new `@neurodesk/white-matter-lesions` package, which the web app now uses.

### Patch Changes

- @neurodesk/synthstrip@0.1.3
- @neurodesk/synthsr@0.6.20261007
- @neurodesk/synthstrip@0.1.2
- @neurodesk/synthsr@0.6.20261007

- @neurodesk/synthstrip@0.1.3
