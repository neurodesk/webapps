# dixon-fat

## 0.2.20261230

### Patch Changes

- 29cc3dd: Harden quantitative MRI, perfusion, PET kinetics, and longitudinal tumor response apps against edge-case inputs and unit mix-ups:

  - **Tumor Kinetics**: Detect unequivocal progression of baseline non-target lesions (using largest fragment length, summed baseline comparison for merged components, mixed target/non-target coalescence nadir adjustment, and RECIST 1.1 §4.3.4 criteria distinguishing non-measurable-only disease from mixed measurable/non-measurable disease where substantial overall burden increase is also required; warning for reader review on diameter or substantial through-plane volume growth below the automatic PD threshold), and classify new measurable lesions after a tumour-free or non-measurable baseline as PD instead of NE.
  - **DCE-MRI**: Accept small negative pre-contrast CSV AIF noise (clipped to 0 with a note; refuse majority-negative or inverted AIFs) and warn when dynamic scan durations look like minutes rather than seconds.
  - **PET Kinetics**: Warn when dynamic PET scan durations look like minutes rather than seconds.
  - **ASL Perfusion**: Warn when post-label delay, labelling duration, or blood T1 look like seconds rather than milliseconds, when majority-negative CBF suggests exchanged Control and Label images, or when default timings are left unchanged.
  - **T2 Mapping**: Exclude unbounded T2 fits above the ceiling (default 10× the last echo time), report median and IQR alongside mean, warn on echo times that look like seconds, and leave echo times empty until supplied or loaded from an example.
  - **Myelin Water, DSC-MRI, and B1+/B0 Mapping**: Leave required acquisition timings unset in UI and agent schemas for Myelin Water and DSC-MRI (and report assumed defaults in CLI provenance), share a companion guard that keeps companions only when the re-picked primary has matching filename and identical bytes (size + SHA-256), gates Run until companion validation finishes, clears stale companions (including paired images) and DSC-MRI header TR on different files with Undo restoration of companion slots and acquisition settings, validates explicit phase-unit ranges (including rejecting radian-range data under Siemens modes) in B1+/B0 Mapping, and reports the 32M-sample limit with a cropping hint on oversized volumes.
  - **Dixon Fat**: Reject multi-echo times entered in seconds (< 0.1 ms max TE) while preserving bone UTE echo trains.
  - **R2\* Iron**: Reject multi-echo times entered in seconds (< 0.1 ms max TE), withhold liver iron summaries per region when more than half of that region saturates the R2\* upper bound (preserving valid regions and valid-voxel counts while omitting empty LIC maps), report the 32M-sample limit with a cropping hint, and accept `xyzt_units=0` NIfTI headers in the browser app assuming millimetres with a warning.
  - **PC-Flow**: Warn when `cm/s` encoding receives values inside ±π at high VENC, accept `x×y×frames` (3D and 4D×1) ROI masks as dynamic 2D frames in both app and CLI with consistent in-plane corner-displacement alignment checks (reporting frame-count mismatches clearly), and accept `xyzt_units=0` headers in the browser app assuming millimetres with a warning.
  - **CEST-MRI**: Reject saturation frequency offsets entered in Hz rather than ppm before separating M0 frames (without letting repeated M0 references trigger false positives), and accept `xyzt_units=0` NIfTI headers in the browser app assuming millimetres with a warning.

- Updated dependencies [c1ece03]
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
- Updated dependencies [f1c3e8e]
- Updated dependencies [0bc3260]
- Updated dependencies [29cc3dd]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [98538ea]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [8605d6c]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
- Updated dependencies [85025fb]
- Updated dependencies [85025fb]
- Updated dependencies [916684e]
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
  - @neurodesk/analysis-workspace@0.1.3
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/dixon-fat@0.2.20261230

## 0.2.20261225

### Minor Changes

- 0866aa4: Add Dixon Fat webapp (`apps/dixon-fat`) and `@neurodesk/dixon-fat` package for multi-echo complex/magnitude fat fraction, R2\*, and off-resonance mapping and 3D Dixon water/fat pair quantification, with a pinned 3T human knee 6-echo GRE example (Rossi et al. 2023, CC BY 4.0).

### Patch Changes

- Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- Fix MSK webapp audit defects: pass the full discrete 28-ROI muscle colormap into NiiVue's drawing layer during `limbstack` mask editing, display the segmented muscle overlay with active result highlighting after processing, and add full MuscleMap thigh/pelvis label names and automatic anatomy detection; drive `footer#status` via `ProgressManager` on example loads and keep the example info icon inline in `musclemap`; clamp `maxOffResonanceHz` cleanly to the uniform-TE Nyquist half-period with periodic ICM wrapping and an informational note/hint in `dixon-fat`; and prevent `carotid-flow` sidebar metrics (`PI`) from wrapping mid-number.
- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Add Wave 7A portable cross-platform Node CLIs (`b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, `dce-mri`, `pc-flow`, `cardiac-cine`) with structured `--report` outputs, BIDS JSON sidecar auto-detection, cross-platform release workflows, and MRI `scanner.json` descriptor bindings for `b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, and `pc-flow`.
- Updated dependencies
- Updated dependencies [effa708]
- Updated dependencies
  - @neurodesk/dixon-fat@0.2.20261225
