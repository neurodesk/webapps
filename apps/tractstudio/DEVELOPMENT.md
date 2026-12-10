# TractStudio Development Log

## Status summary

- **Branch:** `feat/tractstudio`
- **Current milestone:** Phase 0 (Repository integration), Phase 1 (Interactive tractography viewer), Phase 2 (Minimum viable streamline editor), plus core Phase 3 (ROI selection, multi-bundle management, QuickBundles clustering, TRX support) and Phase 4 (Geometric QC, scalar MRI sampling, along-tract tractometry) capabilities implemented and verified.

## Completed functionality

### Phase 0 — Repository integration
- Verified active branch `feat/tractstudio` and confirmed zero obsolete `tractrefine` references in tracked or untracked repository files.
- Updated `registry/apps.yml`, `registry/app-information.yml`, `test/app-information.test.mjs`, `registry/standalone-exceptions.json`, `docs/architecture/offline-executables.md`, `apps/tractstudio/examples.json`, `apps/tractstudio/automation.json`, and synchronized `registry/offline-assets.sources.json` & `registry/offline-assets.lock.json` via `scripts/lock-example-assets.mjs`.
- Installed and audited `@niivue/niivue@1.0.0-rc.33`, `@neurodesk/runtime-support`, `@neurodesk/webapp-components`, and `fflate@0.8.3`.
- Built deterministic analytical synthetic validation dataset generator (`src/tractogram/synthetic.js`) producing known valid bundles (callosal, CST, arcuate), spatial outlier, closed loop, hairpin kink, sparse between-vertices test segment, and an oblique non-isotropic NIfTI-1 volume with an exact linear scalar field.

### Phase 1 — Interactive tractography viewer (`Visualize`)
- Pure-JS binary parsers and serializers in `src/io/`:
  - **MRtrix3 `.tck`** (`tck.js`): Float32LE/BE and Float64LE/BE parsing, binary Float32LE export with NaN/Inf delimiters and metadata preservation.
  - **TrackVis `.trk`** (`trk.js`): v1/v2/v3 parsing (little/big endian) with NiBabel-exact 4-step `getAffineTrackvisToRasmm` (`voxel_size` → `-0.5` voxel corner → `voxel_order` reorientation via Higham polar decomposition → `vox_to_ras`), preserving up to 10 per-vertex scalars (`dpv`) and 10 per-streamline properties (`dps`), and TrackVis v2 export.
  - **TRX `.trx`** (`trx.js`): uncompressed ZIP archive reading (`float16`/`float32`/`float64` positions, `uint8`/`uint16`/`uint32`/`uint64` offsets, `dpv/`, `dps/`, `groups/`) and writing (`offsets.uint64`, `level: 0`).
- NIfTI-1/NIfTI-2 and DICOM volume loading via `@neurodesk/webapp-components/file-io/nifti-volume` and `@neurodesk/runtime-support/dcm2niix-client`.
- Explicit RAS+ mm spatial alignment verification (`src/coordinates/affine.js`) with non-destructive explicit shift / LPS↔RAS transforms.
- NiiVue 1.0.0-rc.33 multi-layer viewer bridge (`src/viewer/niivue-bridge.js`):
  - Hero 3D + synchronized orthogonal slices (`3D + Slices`, `heroFraction = 0.68`, default when MRI + tractogram are loaded) alongside `3D`, `3-Plane`, `Axial`, `Coronal`, and `Sagittal` layouts.
  - Pure-black 3D viewport, anatomical camera presets (`A`, `P`, `L`, `R`, `S`, `I`, `Iso`, `Reset`), 3D orbit focus lock (`renderPivotMM` + `centerRenderOnMM`), toggleable 3D crosshair and orientation cube.
  - Selectable 3D render styles (*Pseudotubes (shaded)*, *Matte tubes*, *Flat DEC lines*, *Rim / silhouette*), 3D MRI backdrop modes (*Slices*, *Volume*, *MIP*, *Hidden*), and continuous **Volume alpha scale** (`0.00`–`1.00`, `computeVolumeAlphaTransfer()`): in `Volume` mode, scales the per-voxel colormap `A` LUT exponentially (`3..128`) so rays penetrate through the outer cortex to reveal internal brain structures while keeping 2D orthogonal slices at full brightness (`volumeIsColormapAlphaOn2D === false`), paired with proportional `meshXRay` so internal streamlines shine clearly through the translucent volume.
  - Non-destructive display-only **Crop to slab** (`src/geometry/slab.js`): exact parametric segment-slab clipping centered on the live crosshair slice along Axial (Z), Coronal (Y), or Sagittal (X) with configurable slab thickness in mm, preserving full-resolution source geometry for selection and export.
  - Adjustable radius (down to `0.05 mm` for ex-vivo), tract alpha, display LOD, 3D clipping planes, local/global direction RGB, bundle, review-state, length, and scalar colouring, endpoint markers, and bundle manager (visibility, rename, selection extraction, per-bundle TCK export).

### Phase 2 — Non-destructive streamline editor (`Edit`)
- Immutable source geometry (`sourceVertices`), stable 0-based `Uint32Array` streamline IDs, independent `Uint8Array` selection and review masks (`Unreviewed`, `Accepted`, `Rejected`, `Uncertain`).
- **Depth-aware 3D individual streamline picking** (`src/selection/picking.js`) using NiiVue's cached `mvpMatrix` and viewport rect from `getScreenTiles()`, displaying single-streamline geometric telemetry.
- **3D Spherical Brush** (`src/selection/brush.js`) with exact 3D line-segment-to-sphere intersection accelerated by a specimen-scaled segment-aware 3D spatial hash grid (`src/geometry/spatial-index.js`), submillimetre radii (`0.1 mm`), live translucent 3D sphere mesh rendered via `updateMeshPositions()`, view-ray depth adjustment, and continuous drag select/deselect/reject/restore modes.
- **2D Screen-Space Lasso** (`src/selection/lasso.js` + `src/viewer/overlay-canvas.js`) supporting all four explicit modes (*Visible intersecting*, *All intersecting*, *Endpoints inside*, *Fully contained*).
- **3D Volumetric ROI Selection** (`src/selection/roi.js`): Sphere, Box, and imported NIfTI binary/label masks with *Any*, *Either endpoint*, *Both endpoints*, and *Full containment* criteria and Boolean **AND / OR / NOT** evaluation.
- **Invert selection & Keep only selected** (`src/tractogram/model.js`): `invertSelectionMask()` (`I` shortcut + Edit strip/sidebar button) flips selection across currently visible streamlines while leaving hidden/rejected streamlines untouched; `getUnselectedVisibleIndices()` powers one-click **Keep only**, rejecting all unselected visible streamlines in one atomic reversible `EditHistory` step; rejecting selected streamlines clears their highlight automatically when rejected streamlines are hidden.
- **Undo / Redo & Deterministic Provenance** (`src/editing/history.js`): schema-versioned `tractstudio-history/1.0` JSON export with source SHA-256 checksum and deterministic `replayEditHistory()` engine.
- **Export pipeline**: Refined (retained), Accepted, Rejected, Uncertain, Selected, or Original subsets in `.tck`, `.trk`, or `.trx`, alongside JSON history and CSV per-streamline review masks.

### Phase 3 & 4 — Quality Control & Quantify
- **Geometric QC** (`src/geometry/metrics.js`): length, mean/max curvature (optional non-destructive resampled calculation), max turning angle, tortuosity, loop detection, flagging into selection for human review.
- **QuickBundles MDF clustering** (`src/clustering/quickbundles.js`): configurable MDF threshold, cluster list sorted by size, small-cluster flagging, and cluster-to-bundle promotion.
- **Quantitative Tractometry** (`src/tractometry/quantify.js` + `src/ui/charts.js`): real-time Original vs Refined bundle statistics, length distribution histogram SVG, occupied voxel count & bundle volume (MRI grid or explicit isotropic resolution), trilinear & nearest-neighbour MRI scalar sampling with explicit out-of-bounds accounting, flip-aligned along-tract profiles (mean, SD, median, IQR), and CSV export.

## Technical decisions & alternatives evaluated

1. **NiiVue 1.0.0-rc.33 as primary visualization engine (no engine replacement needed):**
   - Verified via installed dist source that NiiVue 1.0.0-rc.33 exposes `getScreenTiles()` (returning a cloned snapshot of each tile's exact cached `mvpMatrix` and `leftTopWidthHeight`), `setTractOptions()` (re-tessellating tract geometry in place without resetting the 3D camera pivot `_setupPivot3D`), `updateMeshPositions()` (60fps in-place vertex updates for the 3D spherical brush), and `VOLUME_RENDER_MODE.SLICES` (orthogonal MRI slices inside 3D render without opaque skull occlusion).
   - **Why custom parsers instead of relying on NiiVue's internal readers:** NiiVue's built-in TCK reader only supports Float32LE, and our selection/export pipeline requires 100% coordinate identity across parse, pick, brush, lasso, scalar sampling, and export. TractStudio parses TCK/TRK/TRX directly into canonical RAS+ mm `Float32Array` buffers and constructs NiiVue `kind: 'tract'` meshes from the same source of truth.
2. **Multi-layer mesh architecture for fast interactive editing:**
   - Separating `Selected` streamlines into a dedicated overlay tract mesh (Slot 2) avoids re-tessellating the full base tractogram during interactive clicking and brushing, while keeping camera orientation and scene extents completely locked.
3. **Strict Neurodesk design-system compliance:**
   - Reused `@neurodesk/webapp-components` (`mountImagingWorkspace`, `createViewerToolbar`, `createConsole`, `createInfoDialog`, `createExampleSelector`, `createResultList`, `ProgressManager`, `.nd-mask-editor` tool strip) with a 24-line token-only stylesheet (`src/styles.css`, 0 colour literals).
4. **Locked example dataset:**
   - Selected the already commit-pinned CC-BY-4.0 ENIGMA symmetric white matter atlas (`enigma_display.trx`) paired with `MNI152_T1_1mm_brain.nii.gz` from `neurodeskorg/webapps`, providing real aligned human tractography + MRI while keeping offline lockfiles verifiable without external unpinned URLs.

## Test & validation results

### Baseline vs post-implementation repository checks
- **Baseline (pre-implementation):**
  - `pnpm check:integration`: 96 pass / 2 fail (`tractstudio` missing example sha256 pin; `tractstudio` missing `REQUIRED_METHODS` entry).
  - `pnpm test:contracts`: 1395 pass / 5 fail (the 2 above, plus `tractstudio` scaffold `keywords: [TODO]`, `tractstudio` scaffold comment duplicating `nd-btn-primary`, and 1 unrelated pre-existing environment failure in `test/beads.test.mjs:1088` caused by host global git identity).
- **Post-implementation:**
  - `pnpm --filter tractstudio test`: **20/20 pass** (including parametric slab cropping, Invert/Keep-only, and per-voxel volume alpha transfer unit tests).
  - `pnpm --filter tractstudio lint`: **31 files checked, 0 findings**.
  - `pnpm --filter tractstudio build`: **PASS** (2.8 s).
  - `pnpm --filter tractstudio test:e2e`: **6/6 Playwright browser tests pass** — covering COOP/COEP, `3D + Slices` Hero layout, volume alpha translucency, camera presets, render styles, non-destructive slab crop, interactive pick/invert/keep-only/brush/lasso/reject/undo/redo/restore, QC, scalar tractometry, TCK/TRK/TRX + history downloads, WebMCP automation, hosted `enigma-mni` example, HTTP 503 retry, and mid-read cancellation.
  - `SMOKE_APPS=tractstudio pnpm audit:interfaces`: **PASS** at both `1440px` desktop and `390px` phone (single shared navigation, 0 legacy disclosures, 0 long hints, hosted `enigma-mni` example imported and rendered cleanly).
  - `SMOKE_APPS=tractstudio pnpm test:mobile`: **PASS** across all viewports (`320px`, `390px`, `768px`, `844px`), light/dark themes, and Privacy/Standalone dialogs.
  - `pnpm check:integration`: **98/98 pass, 0 fail** (1 skipped `REPROIN_RELEASE_DIR`).
  - `node --test test/design-system.test.mjs test/registry.test.mjs test/webmcp-examples.test.mjs`: **50/50 pass, 0 fail**.

### Cross-software numerical validation (`scripts/validate-external.mjs`)
Validated against installed **MRtrix3 3.0.8**, **NiBabel 5.3.3**, **DIPY 1.12.1**, and **trx-python 0.4.0**:
- `tckinfo -count` & `tckconvert` round-trip: **PASS**
- NiBabel TRK export max RAS+ mm error (oblique non-isotropic affine): **`1.34e-5 mm`**
- NiBabel-authored LPS oblique TRK imported by TractStudio max RAS+ mm error: **`7.63e-6 mm`**
- `trx-python` TRX export max RAS+ mm error: **`0.00e+0 mm`**
- DIPY vs TractStudio streamline length max difference: **`1.79e-7 mm`**
- Deterministic JSON provenance replay: **PASS**

### Performance benchmarks (`scripts/validate-external.mjs`, 20 pts/streamline, Node 24)
| Streamlines | TCK Parse | Spatial Index Build | 3D Brush Query (`r=10mm`) | TCK Export | QuickBundles (10k subset) | Trilinear Sampling (10k × 50 nodes) | Heap |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 10,000 | 8 ms | 55 ms | 1.4 ms (503 hits) | 5 ms | 100 ms | 500 ms | 48.6 MB |
| 100,000 | 46 ms | 585 ms | 6.3 ms (5,030 hits) | 26 ms | 92 ms | 444 ms | 144.5 MB |
| 500,000 | 184 ms | 3,273 ms | 19.9 ms (25,150 hits) | 74 ms | — | — | 333.8 MB |

## Known limitations & next implementation priorities

1. **Web Worker offloading for very large tractograms (>200k streamlines):** Parsing, spatial indexing, QuickBundles clustering, and along-tract sampling currently run synchronously on the main thread; offloading these to a dedicated Web Worker will keep UI interactions non-blocking on 500k–1M streamline datasets.
2. **Additional input formats:** DSI Studio `.tt` and VTK/VTP `.vtk`/`.vtp` import/export are not yet implemented in `src/io/`.
3. **Slice-based freehand ROI drawing & ordered waypoint traversal:** Current ROI selection supports 3D Sphere, 3D Box, and NIfTI binary/label masks with AND/OR/NOT logic; slice-drawn freehand ROIs and ordered waypoint sequence traversal remain planned.
4. **Phase 5 scientific modules (not yet implemented):**
   - FOD spherical-harmonic orientation agreement and local unsupported segment highlighting.
   - Multi-evidence heuristic plausibility framework \(Q_i = f(A_i, G_i, F_i, N_i, E_i)\) with per-component inspection and explicit missing-evidence representation.
   - Inter-rater reproducibility module (streamline/voxel Dice, Jaccard, consensus bundles, disagreement density maps, blinded review sessions).
   - Registered histology mask integration and dedicated ex-vivo high-resolution specimen validation examples.
5. **Scientific validation:** Cross-software numerical parity is established for I/O, coordinate transforms, and length metrics; systematic human/phantom accuracy and inter-rater validation experiments remain to be executed before publication claims.
