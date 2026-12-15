# DCE-MRI

Browser-based dynamic contrast-enhanced MRI pharmacokinetic modelling (`ExtendedTofts`, `Tofts`, `Patlak`, and model-free `iAUC`).

## Signal Conversion & AIF

- **Exact SPGR (`spgr`)**: Steady-state spoiled gradient-echo inversion requiring true RF excitation spacing `trMs` (note: Siemens segmented TurboFLASH DICOM `RepetitionTime` is the partition-train period, not RF excitation spacing), flip angle, relaxivity `r1`, and scalar or voxelwise native `T10` map (ms).
- **Relative Enhancement (`relative`)**: Dimensionless `(S(t) - S0) / S0` semi-quantitative analysis.
- **Direct Concentration (`concentration`)**: Pre-converted mM concentration volumes (zero pre-contrast baseline permitted).
- **AIF**: Fine-grid (`<= 0.2 s`) Parker et al. (2006) population plasma AIF or user-supplied `cp_mM` column in the timing CSV/TSV.
