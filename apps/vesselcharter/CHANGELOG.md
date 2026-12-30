# vesselcharter

## 0.2.20261230

### Patch Changes

- 51f1cfc: Fix edge-case bugs across surface, tractography, vessel, fetal reconstruction and MRI-to-video apps:

  - **surfannotate**: Read FreeSurfer curv-format overlays (`.thickness`, `.sulc`, `.area`, `.curv`) in their original units without inversion or rescaling (using an inverted default greyscale colormap for `.curv`/`.sulc` so sulci stay dark) and keep finite ranges when NaN values appear; accept multi-map overlays (`.func.gii`, `.dscalar.nii` from both NiBabel and Workbench, multi-frame `.mgh`/`.curv`, FreeSurfer `glmin` NIfTI-1 overlays with >32,767 vertices, scaled NIfTI-2 overlays, and aligned 3D volumetric NIfTI overlays) using each file format's own declared dimensions while refusing mismatched meshes, unmatched CIFTI structures, and unsupported node-index/RGB GIfTI arrays; weld coincident vertices on STL surfaces with a typed-array hash table so ROI borders trace and close (note: sessions saved on an unwelded STL before this change cannot be reopened on the welded mesh); include hemisphere in surface topology keys and session checks (binding unnamed surfaces when a hemisphere-tagged session is imported and preserving reopened ROIs across adoption) so `fsaverage` left and right hemispheres stay separate while unnamed surfaces still share ROIs with a notice; and open FreeSurfer binary triangle surfaces that omit the optional volume-geometry footer.
  - **tractstudio**: Decode and export NiBabel/DIPY multi-value TRK scalar and property fields (`name\0N`) using the parsed slot layout without shifting column names, merging separate numbered scalars (`fa_0`, `fa_1`), or truncating 20-byte names; clear previous scalar summaries, along-tract charts and QC text and update the scalar selector before mounting a new tractogram; and preserve valid non-singular source reference voxel grids across TRX-to-TRK and TRK-to-TRX conversions without an MRI while synthesizing a bounding-box grid with a warning when no valid grid is available.
  - **vesselcharter** / **@neurodesk/vesselcharter**: Reject greyscale anatomical volumes when the default mask threshold (0) is untouched unless an explicit positive mask threshold is set, while accepting whole-number multi-label vessel masks (up to 32 distinct labels) with a notice that all positive labels were treated as one vessel mask.
  - **nesvor**: Classify skull-stripped stack names containing `masked` or `unmasked` as acquisition stacks rather than masks while continuing to recognise mask filenames.
  - **mri2vid**: Clear previous start and end slice bounds when switching to a different volume (while keeping the typed range when changing the 4D mosaic reduction on the same series) and keep any slice-range validation error visible.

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
- Updated dependencies [d37c324]
- Updated dependencies [51f1cfc]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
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
  - @neurodesk/vesselcharter@0.2.20261230

## 0.2.20261220

### Patch Changes

- Wave 5 MRI scanner console release: upgrade `vesselcharter`, `dwi2trx`, and `noddi` outputs to `quantitative-map` with verified UCUM units, onboard `sdc` (PyHySCO reverse phase-encoding), `ants-denoise`, and `ivim-dki` portable scanner CLIs, and ship the standalone `petpvc` CLI.
  - @neurodesk/vesselcharter@0.2.20261220

## 0.2.20261219

### Minor Changes

- 1d52e91: Add VesselCharter (`vesselcharter`) and `@neurodesk/vesselcharter` for browser-native and standalone CLI 3D vascular morphometry on binary NIfTI vessel masks (including VesselBoost segmentations): exact anisotropic 3D EDT, clean-room Lee–Kashyap–Chu (1994) thinning, loop-preserving vascular graph extraction, clamped Taubin smoothing, subvoxel inscribed-ellipsoid and Voronoi volume-equivalent diameters, DM/SOAM tortuosity, bifurcation daughter angles and Murray ratios, optional brain/ROI vascular density, and deterministic JSON, CSV, NIfTI, and 3D MZ3 exports.
- Add Wave-4 MRI scanner console bindings (`scanner.json` + CLI `--report`) for `calmar`, `niimath`, `topofit`, and `vesselcharter`, and fix single-series `input.4d-dwi` scanner descriptors for `dwi2trx`, `hmc`, and `noddi` so all 32 scanner apps install cleanly in Philips PRIDE v0.3.1 and GE SIGNAWorks v0.2.1.

### Patch Changes

- a36e837: Lower VesselCharter's 3D mesh minimum tube radius floor from 0.12 mm to 0.025 mm (with 8-sided tubes) so fine sub-millimetre vessels render at their true diameter instead of being inflated, and expand the Bollmann et al. (2022, _eLife_) 7T 140 µm pial artery example to a 512 × 512 × 140 (72 × 72 × 20 mm) native-resolution crop.
- f4653be: Add a native 140 µm 7T human pial artery segmentation crop from Bollmann et al. (2022, _eLife_) as a second built-in example dataset in VesselCharter, cite the paper in About/Cite, register its pinned offline asset entry, and prevent an in-flight volume or mesh load from switching the user back out of another tab (such as Report) when it completes.
- 4c78b4b: Use the same 16 cross-section ray directions on ARM64 and x64 so VesselCharter produces consistent vessel diameters, summary measurements, segment tables and meshes across the browser and command line.
- 35cd7c3: Fix VesselCharter morphometry biases, storage-order invariance, and sparse-mask peak memory usage:

  - Canonicalize cropped binary masks to closest RAS+ axis order (with a purely physical tie-breaker for exact 45° obliques) before thinning and graph extraction, while mapping output NIfTI volumes and ROI lookups back onto the native input grid (`canonicalTransform` exposed on the programmatic result). Topology, lengths, diameters, D_eq, ROI metrics, and Murray ratios are now identical across mirrored and axis-permuted NIfTI storage of the same physical volume (note: flipping only the affine header without flipping voxels represents a physically mirrored vessel tree, which can still show directional Lee94 thinning variation).
  - Assign junction clusters dedicated Voronoi ownership using an exact two-pass multi-source Dijkstra (exact shortest distances followed by bounded-slack candidate propagation carrying each seed's accumulated distance against each voxel's final minimum distance) and compute guard-zone volume-equivalent diameter (D_eq, with an explicit `equivDiameterFallback` flag) excluding junction cores (including junction-attached loops) and non-FOV hemispherical end caps (using the same thick-endpoint FOV-truncation classification for both guard zones and reported endpoint/segment FOV flags). Report `junctionVolumeMm3`, `tieVolumeMm3`, and `unassignedVolumeMm3` explicitly for full volume conservation.
  - Use a single consistent voxel-inscribed-ellipsoid metric in `pointToBackgroundBoxDistance` and measure segment diameters via 3D DDA normal-plane 0.5-isosurface ray casting (splitting each cell's trilinear cubic polynomial at its real extrema before bisection) along smoothed centerlines, removing the ~1-voxel downward diameter bias on round vessels while catching thin gaps between touching vessels.
  - Reduce peak memory on typical sparse vascular masks (<5% foreground occupancy) by >650 MB at MAX_VOXELS via sparse foreground-only Voronoi arrays (`4*total + 22*fg` bytes plus bounded heap vs `16*total` full-grid) and an in-place power-of-2 ring-buffer 3D hole filler.
  - Absorb short (<5-voxel) self-loop detours into their junction cluster (updating `touchesFov` and centroid), warn on mild affine shear, add Murray (1926) citation, switch registry runtime to `vite-wasm`, preserve table row semantics using a native ID cell button in the report tables, and validate file readability with a 4-byte slice.

- Updated dependencies [1d52e91]
- Updated dependencies
- Updated dependencies [a36e837]
- Updated dependencies [4c78b4b]
- Updated dependencies [35cd7c3]
  - @neurodesk/vesselcharter@0.2.20261219
