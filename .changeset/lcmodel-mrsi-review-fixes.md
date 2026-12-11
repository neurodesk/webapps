---
"@neurodesk/lcmodel": patch
"lcmodel": patch
---

Harden MRSI-Viewer integration (#1060 follow-up): preserve DMI sform/qform when `fovMm` is set, convert scalar NIfTI ROI/B0 affines to mm, validate DICOM spectroscopy data representation/signal domain/element length and apply classic VE half-voxel shift, bound lazy NIfTI-MRS payload/dims, resample mismatched ppm axes in ROI averaging, preserve explicit unsupported nuclei, prevent spectral-map self-comparison and stale coil/repetition exports, make Pearson r scale-invariant, sanitize exported Python filename comments, and add MRSI-VoxelSpectrum-Viewer MIT attribution to `packages/lcmodel/NOTICE`.
