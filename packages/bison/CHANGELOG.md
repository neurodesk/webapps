# @neurodesk/bison

## 0.3.20261230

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
- Updated dependencies [95a7309]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [f086c1c]
- Updated dependencies [ba3de9b]
- Updated dependencies [72f6ae1]
- Updated dependencies [ee5d6b6]
- Updated dependencies [da995a7]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [17a5895]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [149b107]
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
  - @neurodesk/ants-denoise@0.5.20261230
  - @neurodesk/greedy@0.11.20261230
  - @neurodesk/hmc-registration@0.6.0

## 0.3.20261225

### Patch Changes

- Updated dependencies
  - @neurodesk/ants-denoise@0.5.20261225

## 0.3.20261220

### Patch Changes

- Updated dependencies [31cb98c]
  - @neurodesk/ants-denoise@0.3.20261220

## 0.3.20261219

### Minor Changes

- Add machine-readable `scanner.json` run contracts stamped into portable CLI archives, Ed25519-signed `scanner-catalog.json` generation/verification, static Linux ELF glibc/GLIBCXX baseline verification, structured `--report <file>` JSON output across all 12 scanner CLIs, `--classical-only` offline mode + `--report` for QSMbly, and the consolidated pure-Rust `exes/qiba-msk` CLI.

## 0.2.20261124

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
- Updated dependencies [dce0e7f]
- Updated dependencies [01e85d7]
- Updated dependencies [94d6e09]
  - @neurodesk/node-drivers@0.4.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/greedy@0.10.20261124

## 0.2.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/greedy@0.9.20261119

## 0.2.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/greedy@0.9.20261113

## 0.2.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/greedy@0.9.20261111

## 0.2.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/greedy@0.8.20261109

## 0.2.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/greedy@0.8.20261108

## 0.2.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/greedy@0.8.20261104

## 0.2.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/greedy@0.8.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [1def103]
- Updated dependencies [239dedd]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/hmc-registration@0.5.0
  - @neurodesk/node-drivers@0.3.2
  - @neurodesk/greedy@0.8.20261103

## 0.2.20261031

### Minor Changes

- 29c6db9: The `bison` command line now ships as portable archives for Linux, Windows and macOS, with the model files and its own Node runtime, so it runs offline. Each archive passes the command-line check against the web app's outputs before release.
- f860d91: BISON registers the T1 to the ICBM 2009c template (affine) and the FLAIR to the T1 (rigid) with Greedy instead of ANTs. On the five native validation subjects every label gate still holds and these two steps take about 30 s each instead of 94 and 130 s. The nonlinear registration stays on ANTs SyN. Greedy's WebAssembly gains a rigid (6 DOF) export and a browser worker for its single-threaded build, which BISON runs in the browser and in Node so that both give the same files. hmc-registration can write ITK `.mat` transforms (`writeMatTransform`).
- 1a4882c: BISON's nonlinear registration to ICBM 2009c runs on Greedy with neighbourhood cross-correlation (radius 2, to 1 mm, from the inverse T1 affine) instead of ANTs SyN, so every BISON registration now runs on Greedy. On the five native validation subjects every label gate still holds and agreement is 0.936 to 0.946. The step takes about 10 minutes instead of 23 to 27, and its WebAssembly heap is 1.5 GB instead of 2.2 GB. Labels and probabilities change slightly; the browser reference is rerecorded.

### Patch Changes

- d0ea0ef: A registration group no longer loads a new kernel after 20 runs. The limit worked around #537, which the hmc kernel fixed by restoring its stack after each run. No group runs more than 19 commands, so every output stays the same. Each group still gets its own instance, and an abort still loads a new one.
- Updated dependencies [f860d91]
- Updated dependencies [d8ac48c]
- Updated dependencies [1a4882c]
- Updated dependencies [b84a269]
  - @neurodesk/hmc-registration@0.4.0
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/node-drivers@0.3.1
  - @neurodesk/greedy@0.8.20261031

## 0.2.4

### Patch Changes

- Updated dependencies [f1ac9b2]
- Updated dependencies [ac283dd]
  - @neurodesk/hmc-registration@0.3.1

## 0.2.3

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2

## 0.2.2

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.2.1

### Patch Changes

- 718e8bb: Download the BISON and BISON-WMH classifiers, tissue priors, histograms and average FLAIR from their pinned dataset URLs, now published with the permission of the BISON authors. The app segments images without a local model folder, and the full example runs are in the browser tests.

## 0.2.0

### Minor Changes

- bd5f3a8: Add BISON, brain tissue segmentation in the browser. From a T1-weighted image it classifies 8 tissue classes; with a FLAIR image, BISON-WMH adds white matter hyperintensities. `@neurodesk/bison` holds the pipeline that the app and the Node command line share: ANTs denoising, N4, registration to ICBM 2009c, the random forest features and the outputs on the T1 grid. The trained classifiers and priors are not published yet, so a run needs a local copy of them until the BISON authors allow publication.

### Patch Changes

- Keep repeated denoising calls stable by restoring the WebAssembly stack, and fix the pinned kernel rebuild. Reject invalid image geometry, accept DICOM series through the shared converter for T1 and FLAIR, and declare label maps and compressed outputs accurately. Keep both complete model workflows in the normal browser test tier. Public model publication remains required before the app can ship working examples.
- Updated dependencies [bd5f3a8]
- Updated dependencies
- Updated dependencies [bd5f3a8]
  - @neurodesk/ants-denoise@0.2.0
  - @neurodesk/webapp-components@0.22.0
