# cohort-explorer

## 0.1.20261230

### Patch Changes

- f1c3e8e: Fix visit ordering, tabular CSV handling, multi-echo DICOM stacking, and cell-tracking edge cases across analysis-workspace apps:

  - Stack multi-echo and multi-contrast DICOM series into 4D volumes and prefill timing parameters on 4D scan fields (including uniform echo spacing and VFA mode), report echo splits clearly on 3D fields, and refuse ambiguous mixed magnitude-and-phase DICOM series so users separate magnitude and phase before loading.
  - Support semicolon-delimited CSVs, European decimal-comma tables, unquoted tab headers, multi-line quoted headers, and R `write.csv` blank row-name headers, and stop prefixing signed numbers with apostrophes in exported CSVs.
  - Order visits numerically (including negative and decimal numbers), by date/time (ISO and unambiguous day/month-first), by numbered/duration labels, by clinical stage (pre/post, before/after), or by merged within-subject order instead of alphabetical collation; skip and count missing cohort measurements; prefer the most complete non-index metric column; report `baseline_visit` and late-starting subjects; and report sample SD (n − 1) in Cohort Explorer.
  - Preserve within-lesion visit order and date/stage order in Photo Follow-up and report the chosen baseline visit.
  - Order Orthodontic Progress visit files by date, sequence number, duration, or clinical stage (before/after, pre/post), warn when falling back to alphabetical order, show the first and last filenames in the table header, and allow keyboard-accessible reordering before running.
  - Accept multi-page 2D+T label TIFF stacks in Cell Tracker, warn when `slices=N` pages are read as time, refuse multi-channel or 4D (Z+T) TIFF hyperstacks (split to a single-channel 2D+T label stack or select/project one Z-slice before tracking), recognise calendar dates and clock times in frame filenames when checking for missing frames and adjusting calibrated speeds, warn when masks hold disconnected binary regions, and display minimum file count guidance.

- 74e1bfa: Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- Updated dependencies [c1ece03]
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
- Updated dependencies [f1c3e8e]
- Updated dependencies [29cc3dd]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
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

## 0.1.20261213

### Minor Changes

- Add Cohort Explorer. Compare measurements, outliers and visits across subjects. Includes Orthodontic growth · 27 subjects, downloadable results and run settings.

### Patch Changes

- Describe expected measurements and limitations for public cases. Open result tables in local Data Science tools and pass ROI inputs to Radiomics.
- Updated dependencies
  - @neurodesk/analysis-workspace@0.1.2
