---
"@neurodesk/lcmodel": minor
"@neurodesk/lcmodel-app": minor
---

Add multi-voxel MRSI / chemical shift imaging (CSI) analysis and end-to-end per-step pipeline error propagation to MR-spectroscopy:

- Multi-voxel NIfTI-MRS (NIfTI-1 and NIfTI-2) and Siemens RDA CSI readers in FID-A (`exes/fida/src/mrsi`), optional DC-preserving spatial k-space Hamming filter, VOI/SNR/lipid auto-masking, cached QUEST basis preparation (`exes/tdfit` `PreparedBasis` + phase-rotated coarse global search), parallel Web Worker pool, interactive MRSI heatmap + click-to-inspect voxel spectrum/table view, affine-preserving NIfTI-1 (`.nii.gz`) map exports, per-voxel CSV, printable HTML report, CLI support, and WebMCP `fit-mrsi` operation.
- Openly licensed human 2D semi-LASER MRSI example (CHBH Zenodo 7701228, CC-BY-4.0) with a matched FID-A `slaser-3t-te40` 3 T TE 40 ms basis set pinned on Hugging Face.
- Opt-in end-to-end per-step error propagation (`errorBudget: "off" | "analytic" | "full"`) decomposing uncertainty across FID-A preprocessing (paired delete-group transient jackknife with zero thermal double-counting), spectral fit CRLB (including unrounded LCModel `stdErrors`), Klose ECC phase-noise transfer, water-reference Fisher CRLB, oblique voxel-box placement shifts on MindMap tissue maps, and exact analytical Gasparovic/Harris relaxation & water-content Jacobians, plus separate discrete signed method sensitivities, interactive Error budget view, CSV/JSON/HTML report exports, and CLI/WebMCP flags.
