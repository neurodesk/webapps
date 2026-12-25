# t1-mapping

## 0.2.20261225

### Minor Changes

- 46b93d9: Add the T1 Mapping browser webapp and `@neurodesk/t1-mapping` solver for voxelwise quantitative T1 and R1 relaxometry via MOLLI Look-Locker inversion recovery, Barral RD-NLS inversion recovery (magnitude and signed), and Variable Flip Angle SPGR (DESPOT1 linear and variable-projection NLLS with optional relative or percentage B1+ correction), with pinned 3T human renal MOLLI and 3D brain VFA examples.
- 4e5269e: Add Wave 6 portable cross-platform Node CLIs (`self-check` + `--report`), native release packaging workflows, and scanner descriptor bindings (`scanner.json`) for quantitative MRI (`r2star-iron`, `t1-mapping`, `cartilage-t1rho`, `myelin-water`, `dsc-mri`) and CT (`lung-ct-densitometry`).

### Patch Changes

- Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Updated dependencies [effa708]
- Updated dependencies [4e5269e]
  - @neurodesk/t1-mapping@0.2.20261225
