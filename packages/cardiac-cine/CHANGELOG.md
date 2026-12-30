# @neurodesk/cardiac-cine

## 0.2.20261230

### Patch Changes

- 2c3ccd3: Fix preclinical, cardiac, lung, and dermoscopy edge cases:

  - **BrkRaw**: use `PVM_SPackArrSliceDistance` directly without adding `PVM_SPackArrSliceGap` a second time, warn when method slice distance disagrees with `VisuCorePosition`, decode ParaVision 5.1 derived reconstructions missing `VisuCoreFrameType`, mark spectroscopic CSI/EPSI scans non-convertible, accept `.PvDatasets` and ZIP-signature archives, preserve zero-padded scan/reconstruction folders (with a warning on duplicate numeric folder IDs), and surface study warnings with a study selector that restores the active study on cancel/error and disables Convert on studies with no convertible reconstructions.
  - **Dermoscope**: keep the direct lesion outline unless it hugs the frame edge (preserving large centered lesions), apply peripheral illumination-falloff correction and border-strip penalties only for edge-hugging outlines, and refuse unreliable edge-shadow or fragmented low-contrast masks instead of reporting misleading ABCD scores.
  - **DermCompare**: exclude circular dermoscope vignette falloff during alignment verification so unrelated lesions sharing a round field of view are rejected, and warn on low-confidence NCC or large frame-wide color differences.
  - **Lung CT Densitometry**: exclude border-padded exterior room air and CT table cavities without losing lungs that touch 0/NaN padding (lungs-only, clipped `[-1000, 0]`, or circular FOV scans), reject degenerate speckle-only auto-masks, and accept unitless `xyzt_units=0` NIfTI headers as millimetres with a warning in the report and provenance.
  - **Cardiac Cine**: skip partially contoured frames when auto-selecting ED/ES on multi-slice stacks (≥4 slices) and warn on low ES slice coverage, ignore implausible default `pixdim[4]` frame spacing (such as 1 s) while letting explicit frame duration win on multi-beat cines (evaluating PER/PFR over interior frames and reporting unavailable non-periodic filling/ejection phases as missing rather than `0`), reject swapped intensity images (>128 distinct values) while allowing multi-organ label masks with a convention warning, and accept unitless `xyzt_units=0` NIfTI headers as millimetres with a warning.
  - **Rodent Atlas**: refuse severe subject-to-atlas physical extent mismatches (>6×, such as ×10 rodent voxel scaling) before launching registration, warn on moderate mismatches (3×–6×), and evaluate post-registration quality using in-foreground label coverage, in-label template correlation, and atlas volume ratio.

## 0.2.20261225

### Minor Changes

- 56476f4: Add the Cardiac Cine (`cardiac-cine`) webapp and `@neurodesk/cardiac-cine` package for 4D short-axis cardiac cine MRI disk-summation ventricular volumetry, myocardial mass, physical-space radial wall thickness, systolic wall thickening, equivalent-radius shortening, and regional sector / gated AHA 17-segment analysis.

### Patch Changes

- 33d957c: The `--report` file of these command lines names its schema version, app and operation, as the other scanner-ready command lines do. PC-MRI Flow and Carotid Flow also summarise the measured flow in it.
- Add portable cross-platform Node CLIs with structured `--report` outputs and BIDS JSON sidecar auto-detection, and MRI `scanner.json` descriptors for `mt-mri` and `pc-flow`.
- Add scanner contracts for GE SIGNAWorks and Philips PRIDE (`cardiac-cine`, `carotid-flow`), and `--report` JSON output to `@neurodesk/carotid-flow`.
