# TractStudio

**TractStudio** is an open-source, browser-native Neurodesk webapp for interactive visualization, non-destructive refinement, geometric quality control, and quantitative analysis of diffusion MRI tractography outputs.

All imaging data remains local in your browser and is never uploaded to external servers.

## Supported formats

### Tractography
| Format | Import | Export | Notes |
|---|---|---|---|
| **MRtrix3 (`.tck`, `.tck.gz`)** | Yes | Yes | Reads `Float32LE`, `Float32BE`, `Float64LE`, `Float64BE`; exports binary `Float32LE` in RAS+ mm with exact coordinates preserved. |
| **TrackVis (`.trk`, `.trk.gz`)** | Yes | Yes | Reads v1/v2/v3 (little- and big-endian) with NiBabel-exact `voxel_order`, voxel-corner `-0.5`, and `vox_to_ras` transforms; preserves up to 10 per-vertex scalars (`dpv`) and 10 per-streamline properties (`dps`). Exports TrackVis v2. |
| **TRX (`.trx`)** | Yes | Yes | Reads `float16`/`float32`/`float64` positions, `uint8`/`uint16`/`uint32`/`uint64` offsets, `dpv/`, `dps/`, and `groups/`. Exports uncompressed ZIP per the tee-ar-ex specification with `offsets.uint64`, scalars, and bundle groups. |

### Volumetric MRI & masks
- **NIfTI-1 / NIfTI-2** (`.nii`, `.nii.gz`) and **DICOM** series/folders (converted locally via WebAssembly `dcm2niix`).
- Arbitrary anatomical and scalar maps (T1w, T2w, FA, MD, AD, RD, NODDI, DKI, relaxometry, QSM, binary/multilabel ROI masks).

### Reproducibility & provenance
- **Editing history (`.json`, schema `tractstudio-history/1.0`)**: records SHA-256 checksum of the source tractogram, operation sequence, timestamps, affected streamline IDs, spatial parameters, thresholds, and explicit coordinate transforms. Drop a saved history `.json` onto a loaded source tractogram to deterministically replay the editing session.
- **Per-streamline review mask (`.csv`)** and **along-tract tractometry profiles (`.csv`)**.

## Coordinate convention

TractStudio represents all streamlines and volumes internally in **RAS+ millimetres (voxel-center origin)**, matching MRtrix3 TCK, TRX, NiBabel `RASmm`, and NiiVue world space.

- TractStudio never silently registers a tractogram to an MRI volume.
- When both a tractogram and an MRI volume are loaded, TractStudio checks bounding-box overlap in RAS+ mm and warns if the datasets are disjoint or only partially overlapping.
- Explicit, reversible transforms (translation in mm or LPS ↔ RAS X/Y sign flip) can be applied in **Visualize → Coordinate transform** and are recorded in the provenance history without modifying the immutable source coordinates.

## Workspaces

Switch freely between the four workspaces without reloading files or rebuilding the scene:

1. **Visualize** — Interactive 3D + orthogonal slice viewer (`3D + Slices` hero layout by default when MRI + tractogram are loaded, alongside `3D`, `3-Plane`, `Axial`, `Coronal`, and `Sagittal` views); **Volume alpha scale** slider (`0.00`–`1.00`) scaling per-voxel 3D volumetric opacity in `Volume` mode so rays pass through the outer cortex to reveal internal brain anatomy and streamlines while keeping 2D orthogonal slices at full brightness (and smoothly fading 3D MRI in `Slices` and `MIP` modes); anatomical 3D camera presets (`A`, `P`, `L`, `R`, `S`, `I`, `Iso`, `Reset`), 3D orbit pivot lock to crosshair, toggleable 3D crosshair & orientation cube; selectable 3D render styles (*Pseudotubes (shaded)*, *Matte tubes*, *Flat DEC lines*, *Rim / silhouette*); non-destructive display-only **Crop to slab** (Axial/Coronal/Sagittal slab centered on the live crosshair slice); adjustable streamline radius (down to `0.05 mm` for ex-vivo specimens), tract alpha, display LOD (selection and export always run at full resolution), 3D clipping plane, direction RGB / bundle / review-state / length / scalar colouring, endpoint markers, and bundle management (visibility, renaming, selection extraction, per-bundle TCK export).
2. **Edit** — Non-destructive streamline refinement:
   - **Individual Pick (`2`)**: depth-aware click selection of the front-most visible streamline (drag still orbits the 3D view; Shift+click toggles, Alt+click deselects), showing stable streamline ID, length, vertex count, max turning angle, tortuosity, and review state.
   - **3D Spherical Brush (`3`)**: adjustable radius (`0.1`–`50 mm` for ex-vivo and in-vivo imaging) with live translucent 3D sphere preview, adjustable view-ray depth (`Wheel` or Depth offset; `Shift+Wheel` adjusts radius), continuous drag selection/rejection/restoration, and exact segment-sphere intersection (detects streamlines crossing the brush between stored vertices).
   - **2D Screen-Space Lasso (`4`)**: freehand projected polygon selection with four explicit modes (*Visible intersecting*, *All intersecting*, *Endpoints inside*, *Fully contained*).
   - **3D Volumetric ROIs**: Sphere, Box, and imported NIfTI binary/label masks with *Any intersection*, *Either endpoint*, *Both endpoints*, and *Full containment* criteria combined via **AND / OR / NOT** rules.
   - **Invert Selection & Keep Only**: press `I` (or click **Invert**) to reverse selection across all currently visible streamlines so you can select streamlines of interest, invert, and reject (`R` / `Delete`) to leave only your selection; or click **Keep only** to reject all unselected visible streamlines in one reversible step.
   - **Review states & history**: independent selection and classification states (*Unreviewed*, *Accepted*, *Rejected*, *Uncertain*), Undo (`Ctrl/Cmd+Z`), Redo (`Ctrl/Cmd+Shift+Z`), and Restore.
3. **Quality Control** — Geometric flagging (min/max length, max turning angle, max tortuosity, closed-loop detection) and QuickBundles-style MDF clustering to inspect clusters, flag small outlier clusters, or promote clusters into named bundles. Automated checks propose candidates for review rather than silently deleting streamlines.
4. **Quantify** — Real-time Original vs Refined bundle statistics (streamline count, length mean/median/SD, length histogram, occupied voxel count & bundle volume at MRI or user-defined isotropic grid resolution), trilinear / nearest-neighbour MRI scalar sampling with explicit out-of-bounds accounting, and flip-aligned along-tract profiles with CSV export.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `1` / `2` / `3` / `4` | Switch tool: Navigate / Pick / Brush / Lasso |
| `A` | Mark selected streamlines Accepted |
| `R` / `Delete` / `Backspace` | Mark selected streamlines Rejected |
| `U` | Mark selected streamlines Uncertain |
| `E` | Restore selected streamlines to Unreviewed |
| `I` | Invert selection across all visible streamlines |
| `Esc` | Clear selection / cancel active lasso |
| `Ctrl/Cmd + Z` | Undo |
| `Ctrl/Cmd + Shift + Z` or `Ctrl/Cmd + Y` | Redo |

## Scientific limitations

- **Streamline count is not axon count.** TractStudio reports streamline counts and occupied volumes strictly as geometric descriptors of the loaded tractogram.
- **Refinement changes are descriptive, not validated anatomical accuracy.** Real-time shifts in mean scalar values or along-tract profiles reflect the manual or heuristic selection applied and must not be interpreted as validated improvements without independent ground-truth evaluation.
- **No silent geometry modification.** TractStudio does not smooth, resample, or truncate exported streamline coordinates; resampling is used only on temporary copies when computing curvature, QuickBundles MDF distances, or along-tract profiles.
- **Ex-vivo compatibility.** No whole-brain MNI orientation, bilateral symmetry, or in-vivo diffusivity assumptions are imposed; submillimetre radii (`0.05`–`0.1 mm`) are supported for isolated hemispheres and tissue blocks.
- **Planned later phases:** FOD spherical-harmonic agreement scoring, multi-evidence plausibility scores, inter-rater Dice/consensus comparison module, and histology-derived mask workflows are planned beyond the initial MVP.
