# @neurodesk/microct-bone

## 0.2.20261230

### Patch Changes

- 8605d6c: B1 and B0 mapping require scan-specific flip angles, timing and field strength for the selected method. DCE requires verified RF excitation spacing and flip angle for SPGR conversion. Matching sidecars can supply these values.

  MTsat and variable flip angle T1 mapping now read flip angles and repetition times from matching JSON files or ask for them. Both recognize BIDS excitation repetition times. Replacing a B1+ map or mask keeps the scan and discards the old companion. Browser automation can load split DICOM echoes and their timings. The workspace explains when NIfTI-2 scans cannot be previewed.

  Command-line readers warn when they assume millimetres for uncoded spatial units. ASL, T2 and PET SUVR tables and CSVs identify population standard deviations. Tumor Kinetics uses its usual thresholds for missing optional settings and respects an explicit zero diameter.

## 0.2.20261224

### Minor Changes

- 1d9a326: Add the Micro-CT Bone (`microct-bone`) webapp and `@neurodesk/microct-bone` pure-JS 3D trabecular and cortical bone morphometry package (BV/TV, BS, BS/BV, exact anisotropic EDT local Tb.Th/Tb.Sp/Ct.Th, Odgaard–Gundersen/BoneJ Conn.D, cross-sectional cortical Ct.Ar/Tt.Ar/Ma.Ar/Ct.Po/Imax/Imin/J), pinned to the Zenodo 10.5281/zenodo.11061947 Xradia 17 µm trabecular bone benchmark dataset and verified against SciPy and ORMIR_XCT.

### Patch Changes

- c24e161: Add portable zero-dependency cross-platform Node.js CLI binaries, `--report` JSON output, validation checks, and standalone release workflows for Tumor Kinetics, PET Kinetics, Micro-CT Bone, EMG Explorer, FRAP Kinetics, and FLIM Phasor.
