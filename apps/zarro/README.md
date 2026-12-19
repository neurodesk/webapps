# ZARRo

ZARRo streams multiscale microscopy and medical-imaging volumes from
public object storage directly into NiiVue. The browser fetches only the Zarr
chunks needed for the current field of view; it does not download or upload the
complete dataset.

## Features

- The source menu offers **DANDI Archive** search, the complete curated
  **NextBrain human hemisphere** OME-Zarr v3 archive hosted on Hugging Face
  (the 0.2 mm 3D probabilistic atlas with argmax labels, all five 0.2 mm whole
  hemispheres with aligned H&E, LFB, ex vivo PD MRI and 333-region NGFF 0.5
  labels, five 0.4 mm ex vivo T2-weighted MRI scans, all 215 microscopic ~8 µm
  tissue blocks across Cases 1–5, and 212 3D RGB block-face photograph volumes),
  and direct OME-Zarr URLs.
- True-colour 3-channel `uint8` RGB OME-Zarr v3 stores (`omero.channels` R/G/B,
  `rdefs.model: "color"`) and NGFF 0.5 `image-label` volumes render in colour
  (RGB or LUT colours) in the NVSlide axial-focus layout, fall back to luminance
  or raw label IDs in 3D/NiiVue layouts, and export as RGB24 (`datatype 128`) or
  exact integer label NIfTI volumes.
- Public OME-Zarr assets can be searched by path directly from any Dandiset and
  selected without copying S3 identifiers by hand. The browser defaults to
  dandiset `000108`, version `draft`.
- Matching DANDI assets are grouped as subject, sample session, stain, and
  numerically ordered chunks. A complete stain group can be added in one click,
  while its individual chunks remain available for selective loading.
- Custom OME-Zarr v2 and v3 stores can be opened from `https://`, `http://`, or
  `s3://` store-root URLs when the host permits browser CORS requests.
- Multiple stores can be added to one viewer. ZARRo composes them on a shared
  voxel grid using their OME-NGFF translation coordinates and preserves the
  resulting physical world origin in the rendered volume and NIfTI export.
- Zoom selections are applied explicitly, avoiding expensive pyramid replanning
  while the slider is still moving; pan retains coarser context automatically.
- The Zarr level menu can keep zoom-adaptive detail on Auto or lock the visible
  field of view to an explicit pyramid level.
- The default NVSlide axial-focus layout streams independent axial, sagittal,
  and coronal panes with synchronized crosshairs. Multiplanar, single-slice,
  and cropped 3D NiiVue layouts remain available.
- Window level/width and a synchronized dual-thumb visible min/max control,
  colour maps, pane-specific physical scale bars, crosshairs, and distance
  measurements are handled in the browser. NVSlide measurements use the same
  world-space model as NiiVue measurements.
- The active stain's current physical field of view can be exported as NIfTI
  at either the displayed Zarr level or any other pyramid level. ZARRo shows
  the mapped voxel dimensions, spacing, approximate complete file size, and
  NIfTI version before export. The selected level is fetched directly from the
  OME-Zarr store; it does not have to pass through the viewer or GPU first.
- Large exports use bounded tiles and the browser's streaming file writer.
  Tile, slice, byte, percentage, and estimated-time feedback stays visible
  while data is fetched and written, and the export can be cancelled. Full-row
  strips are written contiguously to avoid excessive file-system write calls.
  Dimensions beyond NIfTI-1's signed 16-bit limit are written as NIfTI-2.
- Share links reopen the selected store or translated store collection and
  restore layout, camera, crosshair, pan, zoom, Zarr level, scroll zoom speed,
  contrast, colour map, and overlay visibility.

## Opening data by URL

The **Copy share link** button is the recommended way to generate a link. Store
roots use repeatable `url` parameters, so a minimal direct link also works:

```text
https://webapps.neurodesk.org/zarro/?source=custom&url=https%3A%2F%2Fdandiarchive.s3.amazonaws.com%2Fzarr%2F<zarr-id>%2F
```

Repeat `url` to open translated stores together. Optional viewer parameters are
added automatically by **Copy share link** and remain human-inspectable in the
query string.

## Development

From the repository root:

```bash
pnpm install
pnpm --filter zarro dev
pnpm --filter zarro test
pnpm --filter zarro build
pnpm --filter zarro preview
```

Open <http://127.0.0.1:5173/zarro/> for the live Vite development server.
The dev server injects the same shared green Neurodesk palette as the deployed
app. To verify the exact standalone artifact—including the Neurodesk app bar,
theme switcher, analytics adapter, and source links—run `build` followed by
`preview` and open <http://127.0.0.1:4173/zarro/>. Do not use a bare `vite`
command from the repository root; it does not select ZARRo's app configuration.

The app uses the shared `@neurodesk/webapp-components` imaging workspace and
theme tokens. OME-Zarr metadata, chunk selection, caching, and export logic stay
app-owned because they are specific to cloud-native multiscale volumes.

## Data flow

`zarrita.FetchStore` reads OME-NGFF metadata and fetches native Zarr chunks.
NiiVue's chunked-volume API requests visible viewer bricks and uploads completed
bricks to the GPU under bounded cache and residency budgets. Spatial Z/Y/X axes
are mapped to viewer X/Y/Z, and source units are converted to millimetres.

### Opening slices

For a public DANDI layer of up to 12 stores, the viewer checks the status and
checksum of each store on open. A draft can replace its image data while keeping
the same URL and dimensions. An incomplete store, missing checksum or failed
verification falls back to normal streaming. The NextBrain catalogue supplies
immutable commit URLs. Local files, custom URLs, RGB, labels and agent-confined
stores bypass this cache.

NVSlide saves only complete unsigned grayscale planes of up to 8 MiB each.
IndexedDB holds up to 64 planes and 32 MiB per origin and evicts the least
recently used entries first. Clear the site's data to remove them. Cache keys
include ordered source revisions, sampling convention, pyramid geometry, axis,
slice and sample width. Contrast remains adjustable on the GPU. Detail, 3D and
exports still come from the original Zarr stores.

The [opening assets](https://github.com/neurodesk/webapps/releases/tag/zarro-000108-lec-127-v1)
contain the axial, sagittal and coronal centre slices at levels 5 and 6 of
[DANDI 000108](https://dandiarchive.org/dandiset/000108/draft), sample 127, LEC
run 1. These slices are derived from *Light sheet imaging of the human brain*
by Kamentsky, Marx, Park, Su-Arcaro, Moukheiber and Zhao (2023), under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The generator
resamples translated strips and averages overlaps with the viewer's sampling
functions. The build verifies the release files against `opening.json` and
serves them from the app origin. The browser verifies the SHA-256 digest again
before decoding. A missing or damaged file falls back to native tiles.

To reproduce the inputs from the repository root, use Node 22.18+ and an
output directory outside the source tree or under the ignored `.tools` directory.

```sh
node apps/zarro/scripts/prepare-opening.mjs .tools/zarro/opening \
  zarro-000108-lec-127-v1 000108 '*sample-127_stain-LEC_run-1_chunk-*_SPIM.ome.zarr' 5 6
```

When updating the dataset or sampler, use a new asset tag, compare the raw
planes against native reads, publish the binaries with attribution and commit
only the generated manifest. Bump the sampling identity in `src/plane_cache.ts`
when the interpretation of stored voxels changes.
