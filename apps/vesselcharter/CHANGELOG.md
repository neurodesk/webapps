# vesselcharter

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
