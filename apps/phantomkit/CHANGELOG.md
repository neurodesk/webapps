# phantomkit

## 0.2.20261219

### Minor Changes

- 5f37fab: Add the PhantomKit MRI and PET phantom quality-assurance webapp and `@neurodesk/phantomkit` core package: ANTs 2.6.2 WASM rigid MRI and masked PET registration (exporting scanner-space vial labels and `TemplatePhantom_ScannerSpace.nii.gz`), optional browser-native DWI preprocessing in WebAssembly (`gradcheck`, DIPY Patch2Self denoising, MRtrix `mrdegibbs` unringing, ANTs N4 bias-field correction, and rigid T1-to-DWI coregistration exporting `T1_in_DWI_space.nii.gz` and `vial_labels_in_DWI.nii.gz`), raw 4D DWI iterative WLLS tensor fitting (exporting ADC and FA maps plus b0-pair difference SNR and per-volume Raw vs Preprocessed SNR/CNR, with isotropic mono-exponential WLLS fallback), 3D multi-file and 4D per-frame-timed T1 IR and T2 MESE relaxometry fitting (Pyodide SciPy with deterministic JS fallback, Mean and Median fits with 95% CI bands), PVP ADC calibration curves and temperature inversion, vendor parametric map comparison (ADC, T1, T2 with series toggles and 3-Plane overlay switching), multi-session Group Mean comparison and date-scaled longitudinal drift tracking (Neurodesk JSON/HTML and upstream HTML reports), interactive CSP-hardened offline HTML report export, pinned Gold Standard 120E / SPIRIT / NEMA PET examples and offline assets, and WebMCP `run-qa` automation.

### Patch Changes

- 0f1fb3e: Keep a selected QA report available to browser agents when a scan finishes loading or the report view refreshes. Clearing imported reports removes the selection. Keep the report picker and Clear button fully accessible above the session controls.
- Updated dependencies [5f37fab]
- Updated dependencies
- Updated dependencies
  - @neurodesk/phantomkit@0.2.0
  - @neurodesk/n4@0.8.20261219
  - @neurodesk/degibbs@0.5.20261219
  - @neurodesk/dwidenoise@0.5.20261219
