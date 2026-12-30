# zarro

## 0.8.20261230

### Patch Changes

- eff34e5: Fix edge-case bugs across Zarro, Cryo-EM, and Histology to MRI:

  - **Zarro**: Reorder non-C-contiguous Zarr views (Zarr v2 F-order and Zarr v3 transpose codecs) into canonical `[z, y, x]` order for both display and NIfTI export; map dimensions and transforms by declared NGFF axes (including NGFF 0.3 string axes, RFC-5 `coordinateSystems`, and transposed spatial orders such as `c,x,y,z`), falling back to the last three dimensions for unrecognised axis names and refusing stores with fewer than three spatial axes (`y,x`, `c,y,x`, `t,y,x`) or duplicate spatial axes; derive pyramid level spacing from level shape ratios for NGFF 0.1–0.3 stores lacking per-level scale transforms; and replace the `'Loading the volume…'` overlay with an actionable URL/CORS error message when a load fails.
  - **Cryo-EM**: Open dropped or picked local MRC/MRCS maps, micrographs, and stacks directly in the viewer with a status summary, even when no compute server is connected.
  - **Histology to MRI**: Warn before running when a section paired with its own tissue mask (without `--cleanslide`) has dark tissue on a bright background and offer to turn on `--cleanslide`; record and surface low-confidence registration notices (inlier count, sheet correlation, and engine plane warnings) next to the result, in the status bar, and in the exported run log while staying silent on ordinary registrations.

- 18c0a35: Fix microscopy webapp audit defects across 14 apps: render an immediate strided stack preview on load and use `*_display-grid.nii.gz` for non-registered crops in `lightsheet-atlas`; replace prior stain layers when switching examples and suppress absent Zarr v2 metadata 404 probes in `zarro`; auto-switch `frap-kinetics` movies to `Movie & ROIs` with active ROI placement, stack narrow-viewport movie headers, and preview CSV/TSV recovery tables immediately on load; disable radiological MRI orientation text and 3D orientation cubes across microscopy NiiVue viewers, hide 3D plane tabs for 2D stacks, hide image-only toolbar controls on report/table tabs (`calcium-imaging`, `microscope-qc`, `stitching`), keep the `microscope-qc` field report legend inside its `<figure>`, suppress ONNX Runtime opset-13 deprecation warning spam in `stardist`, and render an offline tutorial manifest preview in `cryo-em` when no compute server is connected.
- 4913595: Sync pending NVSlide viewport and zoom-priority changes before resuming deferred tile downloads so slow frames or gesture deadlines do not dispatch tiles for the previous frame's view.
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

## 0.8.20261220

### Minor Changes

- Show a newly selected slice sooner when another view has already queued its data. Load independent byte ranges of the same Zarr shard in parallel and skip redundant metadata probes on confirmed v3 groups. Reuse nearby grayscale slices from large decoded chunks within the existing memory limit.

## 0.7.20261220

### Minor Changes

- Load detail near the pointer and the centre of the image first when zooming. Reuse recently viewed slices and their GPU textures within fixed memory limits so stepping back and forth is faster.

## 0.6.20261220

### Patch Changes

- Speed up slice navigation by reducing work on the hidden volume canvas, reusing tile geometry and skipping redundant redraws. Load the required Blosc, LZ4 or Zstandard decoder while the first compressed chunk is in flight.

## 0.6.20261219

### Minor Changes

- Open DANDI 000108 sample 127 (LEC, run 1) with lossless, precomputed centre slices at the two overview resolutions. Reuse complete public DANDI and NextBrain grayscale slices on later visits after checking the source revision. Keep native streaming for detail, other views and unavailable caches.

### Patch Changes

- Load uncached slices faster by reusing downloads and decoding work across adjacent slices, skipping intermediate views during rapid scrolling and combining adjacent reads in sharded stores. Adjust concurrency to network speed and server rate limits. Use regional endpoints of the same public DANDI bucket when the primary address is busy.
- Avoid downloading a cached opening image again when browser startup is busy. Give each IndexedDB read and checksum verification time to finish while keeping a timeout for stalled storage.
- 32e3b21: Allow right-clicking a newly committed measurement to remove it immediately before the next animation frame refreshes NiiVue's cached annotation screen shapes.

## 0.5.20261218

### Minor Changes

- bbc78ef: Browse local OME-Zarr folders and stream chunks directly from a folder selected in the browser.
- b2016ac: Rehost the complete published NextBrain / BUNGEE-TOOLS atlas archive on Hugging Face (`neurodeskorg/nextbrain-omezarr`) in OME-Zarr v3 (0.2 mm 3D probabilistic atlas + argmax labels, five 0.4 mm ex vivo T2w MRI scans, all 215 microscopic ~8 µm tissue blocks across Cases 1–5, and 212 3D RGB block-face photograph volumes) and add a two-level Collection → Specimen selector in ZARRo.
- b6a8147: Add the microscopic ~7.94 µm NextBrain Case 1 Block 33 (Hippocampus & Thalamus, 36 slices × `8576 × 7104` across 7 sharded OME-Zarr v3 levels for H&E, LFB, MRI, and NGFF 0.5 anatomical labels) to `neurodeskorg/nextbrain-omezarr` and ZARRo's NextBrain selector, replace the blurry 1.6 mm overview example with both a crisp 0.2 mm H&E ROI example (`nextbrain-he-roi-02mm`) and a microscopic ~8 µm hippocampal LFB example (`nextbrain-hippocampus-8um`), and fix NVSlide anisotropic `downsample` selection on 2D-in-plane pyramids.
- 364b9bf: Rehost all five NextBrain (BUNGEE-TOOLS) human brain hemispheres from OpenNeuro `ds007677` on Hugging Face (`neurodeskorg/nextbrain-omezarr`) as sharded OME-Zarr v3 (NGFF 0.5) volumes (H&E, LFB, histology-aligned and full-extent PD MRI, and registered `labels/aparc` segmentations), wire a curated NextBrain human hemisphere source and an offline RGB H&E overview example into ZARRo, add true-colour RGB and LUT-coloured `image-label` rendering in NVSlide with RGB24 and calibrated NIfTI export, and restore ZARRo to the `webapps.neurodesk.org` (`neuro`) catalogue alongside `microscopy` and `preclinical`.
- bbc78ef: Upgrade NiiVue to `1.0.0-rc.300` and add slice budget presets and 3D rendering modes, including cinematic rendering. Open calibrated electron microscopy volumes and stacks with nanometre rulers. Stream N5 and Neuroglancer Precomputed volumes and open OpenSlide, TIFF, SVS, DICOM-WSI, DICOMweb, IIIF, Deep Zoom and FITS slides.

### Patch Changes

- ed15bf4: Avoid streaming hidden 3D octree bricks while NVSlide 2D layout is active by mounting a 1-voxel geometry proxy until switching to a NiiVue layout, and coalesce concurrent Zarr chunk reads across distinct per-tile abort signals via ref-counted shared abort controllers.
- bbc78ef: Include ZARRo's licence and notices in the app and stage dependency licences and notices in hosted and standalone distributions.
- bbc78ef: Use NiiVue's `VectorAnnotation` for measurements and track active reads. Improve tile coverage in zoomed vertical views and mosaic planning with a 2 GiB budget.
- be43a80: Show the centre of OME-Zarr slices sooner by matching tiles to storage chunks and prioritising visible reads. Start loading the selected DANDI layer's metadata while the viewer opens and reuse overview data across panes. Group incoming tiles into fewer redraws while keeping navigation responsive. Skip obsolete downloads and keep the zoomed region in view when stepping through slices.
- bbc78ef: Reserve the viewer, sidebar, app bar and status bar space from the first paint so the sidebar stays in place while the viewer loads.

## 0.4.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0

## 0.4.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.4.20261113

### Patch Changes

- 8283ef3: Update NiiVue to 1.0.0-rc.186. NVSlide panes now load the stored uint8 or uint16 voxels and apply the intensity window on the GPU. A window change redraws the cached tiles without rebuilding the pane or fetching tiles again, and uint16 data is no longer reduced to 8 bits before display.
- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.4.20261111

### Patch Changes

- a73f0ae: Every hosted app page names its home page as canonical, so search engines index one page for an app that several catalogues serve. A copy keeps its own share link (`og:url`). When a catalogue's search finds no app of its own, its landing page lists the matching apps of other catalogues, each linking to the host that serves it.
- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.4.20261110

### Patch Changes

- 3877250: The musculoskeletal and microscopy catalogues are now titled "MSK Webapps" and "Microscopy Webapps", without "SciGet". The page title and the app bar's "More … web apps" link follow; the SciGet logo and hub link stay.
- 0745d63: Also served from the new Preclinical Webapps catalogue (preclinicalapps.sciget.org). dcm2niix, DICOM View, dicompare, MRI2vid, niimath, ANTs Denoise and elastix are also served from mskapps.sciget.org, where DICOM View hands off to MuscleMap, SeedSeg and Carotid Flow again; niimath and MRI2vid are also served from microscopyapps.sciget.org. QSMbly serves its deep-learning WebAssembly gzipped (6.5 MB instead of 24.8 MB) and inflates it in the browser.
- bed7941: On the Microscopy Webapps catalogue (microscopyapps.sciget.org), ZARRo opens with the OME-Zarr URL source instead of the DANDI Archive. A share link that names a source still opens on that source. Every other host, the standalone app and the desktop suite still open on DANDI.

## 0.4.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.4.20261108

### Patch Changes

- d02feb7: StarDist and ZARRo move to the SciGet Microscopy catalogue at https://microscopyapps.sciget.org/. Links to their old addresses on webapps.neurodesk.org redirect there with the rest of the path, the query and the fragment. Their app bar, page title and privacy text name SciGet.

  elastix is now also served at https://microscopyapps.sciget.org/elastix/, under the SciGet brand. It stays at https://webapps.neurodesk.org/elastix/ as well.

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0

## 0.4.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0

## 0.4.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4

## 0.4.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3

## 0.4.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.4.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2

## 0.4.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0

## 0.4.20261020

### Patch Changes

- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [3329c39]

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [d9718cd]

  - @neurodesk/webapp-components@0.16.3

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0

  - @neurodesk/webapp-components@0.16.3

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0

- Updated dependencies
  - @neurodesk/webapp-components@0.17.1
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
- Updated dependencies [14db080]

## 0.4.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]
  - @neurodesk/webapp-components@0.16.3

## 0.4.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.1

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [b67e4e9]

  - @neurodesk/webapp-components@0.15.1

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

- Updated dependencies [67a5a8f]

  - @neurodesk/webapp-components@0.14.4

- Updated dependencies [b67e4e9]
  - @neurodesk/webapp-components@0.15.1

## 0.4.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3

## 0.4.20261016

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1

## 0.4.20261015

### Patch Changes

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0

## 0.4.20261014

### Patch Changes

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0

## 0.4.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3

## 0.4.20261010

### Patch Changes

- Verify typed promise rules with the pinned TypeScript compiler and preserve existing ArrayBuffer stream types.

- Report rejected asynchronous viewer actions through the existing status bar, await tracked detail updates while keeping loading feedback immediate, and preserve queue rejection delivery. Add type-aware floating-promise and async-callback checks for Zarro's strict TypeScript project, including regression canaries and CI type checking.

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2

- Remove FireANTs' unused scaffold configuration, NeSVoR's unused spacing formatter,
  and Zarro's unused backend availability and URL-switching helpers. Remove the
  obsolete shared UI parity test helper and register release-maintained version
  records as explicit Knip roots.

  - @neurodesk/webapp-components@0.12.1

- Updated dependencies
  - @neurodesk/webapp-components@0.12.1

## 0.4.20261009

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]
  - @neurodesk/webapp-components@0.12.0

## 0.4.20261007

### Patch Changes

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2

## 0.4.20261005

### Patch Changes

- Fix duplicate crosshairs in the NVSlide viewer by hiding the NiiVue overlay inside the shared canvas wrapper. Preserve crosshair toggling and layout switching.

## 0.4.20261004

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0

  - @neurodesk/webapp-components@0.9.0

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0

## 0.4.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0

## 0.4.20260930

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

- Retry example downloads and OME-Zarr reads that the host rate-limits (HTTP 429), honouring Retry-After, instead of failing the example.

  - @neurodesk/webapp-components@0.7.0

- Preserve NIfTI export progress and Cancel when a pending viewer load finishes during the export.

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

- Updated dependencies
  - @neurodesk/webapp-components@0.6.2

## 0.4.20260928

### Patch Changes

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

  - @neurodesk/webapp-components@0.6.1

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.3.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0

## 0.3.20260924

### Patch Changes

- f6a7ca2: Run ZARRo on the published `@niivue/niivue@1.0.0-rc.14` and drop the local NiiVue patch. Measurements, crosshair panning, cancellable reads, field-of-view focus, plan-swap waits and streamed volume geometry now use NiiVue's own APIs. Right-clicking a measurement now also emits NiiVue's `measurementRemoved` event. The vertical equal-slices layout uses NiiVue's own equal-size column layout, which keeps all three planes at one scale.

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5

## 0.3.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.

## 0.3.20260920

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

  - @neurodesk/webapp-components@0.4.3

## 0.3.20260918

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1
  - @neurodesk/webapp-components@0.4.1

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.0

## 0.3.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0

## 0.3.20260915

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

  - @neurodesk/webapp-components@0.2.2

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

  - @neurodesk/webapp-components@0.2.1

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.2.20260914

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5

## 0.2.20260910

### Minor Changes

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.

## 0.1.20260910

### Changes

- Adopt MAJOR.MINOR.YYYYMMDD versioning, link every app to the lightNIIng ecosystem (lightniing.org) from the app bar and About dialog, and keep build scratch files off the shared /tmp volume.

## 0.1.24

### Patch Changes

- Apply the shared design system and the registry-driven About and Cite dialogs. Every app now states that it is developed and hosted by the Neurodesk team, lists the packages under the hood, names the lightning.org ecosystem, and cites one paper per implemented method plus the Neurodesk platform paper. SynthSR, SYNcro, Deface, BrowserQC and NiiMath use the shared workspace vocabulary (compact sections, one scan picker, shared toolbar, status bar and dialogs).

- Updated dependencies
  - @neurodesk/webapp-components@0.1.3

## 0.1.23

### Patch Changes

- Promote SurfAnnotate and ZARRo from experimental to active support.

## 0.1.22

### Patch Changes

- Compress share state into a Base64URL value and avoid extension-blocked clipboard writes.

- Restore compact links with the same NVSlide pane framing and active pane.

## 0.1.21

### Patch Changes

- Restore every NVSlide pane's field of view and the active export pane from share URLs.

## 0.1.20

### Patch Changes

- cd790d5: Finish shared imaging convergence by centralizing worker sessions, input handling, app-specific controllers, workspace styles, and runtime clients. Strengthen shell contracts and regression coverage.

## 0.1.19

### Patch Changes

- 5560336: Consolidate imaging workers, pipeline execution, viewer behavior, NIfTI serialization, runtime wrappers, shared styling, and hosted shell controls. Fix CALMaR analysis startup and layout, and remove horizontal overflow from Deface controls.
