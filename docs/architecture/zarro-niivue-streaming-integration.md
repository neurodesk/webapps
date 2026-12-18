# Zarro NiiVue streaming integration

## Context

Zarro used to run a patched `@niivue/niivue@1.0.0-rc.11`. The patch edited the
minified bundle to add field-of-view protection, crosshair panning, cancellable
chunk reads, NVSlide coarse-tile fallback, a zoom-aware ruler and square cropped
layouts. Zarro also reached into NiiVue internals for measurements, plan swaps
and streamed volume construction.

[niivue/mono#160](https://github.com/niivue/mono/issues/160) tracked each of
those workarounds upstream. All of them landed on `main` and ship in
`1.0.0-rc.14`, so Zarro now uses the registry package without a patch.

Zarro now pins `@niivue/niivue@1.0.0-rc.300` alongside `@niivue/nv-ext-tile@1.0.0-rc.213`
and `@niivue/nv-ext-em@1.0.0-rc.300`. In addition to the upstream streaming APIs
that landed in `1.0.0-rc.14` and GPU scalar slide windowing (`1.0.0-rc.186`),
Zarro now uses:

- **Budget plans & cinematic tiled rendering** (`BUDGET_PLANS`, `slicesFloorLevel`,
  `NVChunkedVolume.setBudgetPlan`, `VOLUME_RENDER_MODE.CINEMATIC`,
  `nv.volumeCinematic`): `slices-256` / `slices-384` / `slices-512` keep a steady
  whole-volume 3D coarse floor while streaming 2D slice bricks, enabling
  path-traced cinematic rendering (`cinematic-faster` / `cinematic-better`) on
  tiled scalar volumes without flicker (`apps/zarro/src/budget_plan.ts`).
- **Electron microscopy support** (`@niivue/nv-ext-em`: `registerEmLoaders`,
  `stackSlices`, `naturalOrder`; plus NiiVue `rulerUnits: 'nm'` and
  `annotationCalibration`): loads MRC/CCP4/REC/MRCS/ST/ALI (gzipped or raw),
  Gatan DM3/DM4, and multi-slice EM stacks with automatic nanometre-scale
  rulers and measurements (`apps/zarro/src/em_support.ts`).
- **Multi-format tiled & streaming loaders** (`@niivue/nv-ext-tile/zarr` and
  `@niivue/nv-ext-tile/open`, rendered through `createSlideView` / `NVSlide`):
  adapts N5 and Neuroglancer Precomputed (`precomputed://`) 3D stores directly
  into Zarro's multiscale streaming pipeline, and opens OpenSlide/pyramidal
  TIFF/SVS, DICOM-WSI, DICOMweb, IIIF, Deep Zoom, and FITS slides lazily
  (`apps/zarro/src/multiformat_source.ts`, `apps/zarro/src/external_slide_view.ts`).
  `apps/zarro/vite.config.js` includes a small pre-transform plugin to keep
  Vite 6's `build-import-analysis` from stripping Rolldown's `.then(e => e.ns)`
  namespace accessor on `@niivue/nv-ext-tile/dist/` dynamic imports.

## What NiiVue owns

| Behavior | Upstream API |
| --- | --- |
| Crosshair panning | `DRAG_MODE.crosshairPan` |
| Cancellable volume reads | `ChunkedVolumeFetch.signal` |
| Cancellable slide tile reads | `SlideTileSource.fetchTileSamples(..., signal)` |
| NVSlide window on the GPU | `raw-gray` levels, `manifest.channelInfo`, `NVSlide.setChannel(0, { calMin, calMax })` |
| Uniform detail inside the visible field of view | `NVChunkedVolume.setFocus(frac, focusBounds)` |
| Waiting for a plan swap | `NVChunkedVolume.whenRefocusIdle()` |
| NVSlide coarse fallback while finer tiles load | `NVSlide.visibleTiles().fallback` |
| Measurements | `addMeasurement`, `removeMeasurement`, `getMeasurements`, `pickMeasurement`, `clientToCanvas` |
| Streamed volume geometry | `createStreamingNVImage` |
| Ruler under 2D zoom, micrometer steps | built in |

Zarro owns OME-Zarr metadata, the encoded-byte and decoded-native-chunk caches,
translated mosaic composition, stain orchestration and exports.
`ChunkedVolumeSource.fetchChunk` remains the boundary between the two.
`ZarrReadSession` combines the renderer's abort signal with the lifetime of the
current read plan, so either a stale brick or an obsolete plan stops the read.

## Behavior that changed with the upgrade

The multi-LOD planner treats the budget floor as a hard cap. On a
slide-sized pyramid under a 2 GiB budget, the brick under the focus is the
finest level the budget allows rather than level 0. Zarro always passes
`focusBounds`, so the visible field of view stays at one uniform level.

The vertical equal-slices layout is NiiVue's stock column multiplanar layout
with `isEqualSize`. It replaces a custom layout whose square crop came from the
patch. The tile geometry is unchanged, three equal squares, and all three
planes render at one common scale. Each plane is now letterboxed to its own
extent instead of cropped to the shortest one.

The planner loads the coarsest pyramid level as a floor when a volume opens.
Swaps to that level are served without a network read.

## Remaining local code

`cursor_zoom.ts` keeps pointer-anchored wheel zoom. NiiVue's
`wheelZoomAnchor: 'pointer'` applies only inside its own wheel handler, which
uses a fixed zoom step. Zarro's handler honors the Scroll zoom speed setting and
line and page delta modes, and the anchor helpers it would need
(`zoomPan2DAbout`, `screenSlicePick`) are not exported.

`volume_plane_source.ts` serves one orthogonal plane of the chunked volume as
NVSlide tiles. It returns the stored uint8 or uint16 voxels through
`fetchTileSamples` and states one grey channel with the initial window. A
window change calls `NVSlide.setChannel`, so the renderer re-fuses the cached
tiles on the GPU: the pane is not rebuilt and no tile is fetched again. It stays
local rather than using upstream's `VolumeSliceSource` because its manifest is
scaled by the in-plane voxel spacing, so anisotropic light-sheet planes keep
their physical aspect ratio. Upstream's manifest counts voxels.

`nvslide_measurement.ts` keeps measurement geometry for NVSlide panes. It maps
slide points to 3D millimetre coordinates on the pane's volume plane, so a ruler
drawn in an NVSlide pane is the same measurement as in the volume viewer.
NVSlide's own measurements are 2D distances on a slide and cannot do this.

`waitForStainLayerUploads` polls the public `chunkStreamStats()`.
`chunkStreamIdle` fires only on a busy-to-idle transition, so a wait that starts
while the stream is already idle would never resolve.

## Verification

The Zarro unit suite covers focus planning against the upstream planner,
mosaic cancellation, plane-source signal forwarding and raw sample tiles,
stain swap ordering and layouts. The Playwright smoke suite covers composite loading, multi-stain level
swaps, layouts, wheel zoom and exports against the production build. Its
uint16 NVSlide test changes the window and requires the drawn pixels to follow
while every pane keeps its generation (no rebuild, no refetch).
