# Interface consistency audit

## Acquired examples, 16 December 2026

The eight workflows restored in the [example review](../quality/verified-example-review.md)
passed the picker audit at 390 and 1440 px, the phone layout checks and browser
tests through report download. Reviewing PA Ceph revealed landmarks on a blank
canvas even though the exported measurements were correct. The detector image
now supplies both intensity and display pixels. Its test checks visible greyscale
coverage before running the analysis. Smile Design starts on a visible lip corner
and clears old downloads when a guide or the scale changes.

## Public examples and local file inputs, 15 December 2026

The 16 apps covered by the [example review](../quality/verified-example-review.md)
passed the interface audit at 390 and 1440 px and the mobile layout checks.
CBCT QA loads an acquired Catphan and exports seven insert measurements.
The other 15 apps expose local inputs only. Ceph Superimpose retains both
file fields. The remaining upload-only apps keep the shared file menu.
Each app retained its file inputs in the browser automation checks.

## Public table examples, 14 December 2026

All 51 Data Science apps passed the layout audit at 390 and 1440 px.
The 22 new study examples ran through the picker and downloaded CSV and
JSON results on desktop and phone. The phone runs allowed only local files
and each app's checksum-verified offline assets.

- Table Join selected the date in both inputs and matched all 731 days.
  Forecast Studio displayed 717 observations and 14 forecast steps.
- ROC Explorer selected the outcome and held-out score columns. Survival
  Analysis used days and event status with the optional Cox model off.
- Cancelling a download, retrying after a failed request and replacing
  the input after analysis worked across the 22 apps.

## Opening a result in another app, 13–14 December 2026

The production build covered 205 apps across eight catalogues. Across the
review, desktop and phone layout audits and mobile navigation passed for 108 apps,
including every edited app and every destination. All 74 applicable
workflow checks passed.
The site tests checked each page's destination list against its own catalogue.

- At 390 and 1440 px, ANTs DenoiseImage in the MSK catalogue offered
  MRI2VID and NiiMath for its denoised scan. The input scan kept its View
  and Download buttons and stayed out of the picker. Cancelling from the
  phone footer left the result available. After a failed connection check
  on desktop, focus returned to the app selector and retry worked.
- Table Cleaner offered the cleaned CSV and left the JSON summary out.
  Chromium, Firefox and WebKit opened the cleaned rows in Table Profile.
  The receiving app waited for the user to run it. The browser removed the
  transfer key after loading the file.
- Integrating the expanded Data Science catalogue exposed a duplicate CSV
  menu. Table Cleaner and Format Converter now show one picker with 46 other apps.
  Data Wrangler received values such as `+/-` and `@lab` unchanged, while
  CSV downloads kept their spreadsheet protection. Empty tables had no
  transfer action. Chart Studio kept the destination selected while exporting
  SVG, PDF, PNG and settings, and cleared it when the input changed.
- At 390 and 1440 px, all 16 measurement apps offered one picker for
  single-file results. Changing the preview kept the selected destination.
  Histogram appeared only for measurement tables with at least two rows.
  Table Profile and Histogram each read all four visits from Cohort Explorer.
  ROI Statistics kept a separate action to send the scan and labels together
  to Radiomics.
- ANTs, EdgeReg, elastix, FireANTs and Greedy had the registered image
  available but exposed only a label or name in the result list. Their
  registered image rows now carry the file. Greedy's registered NIfTI
  reached NiiMath with the same bytes as the individual download.
  Transform downloads are unchanged.
- In N4, selecting the bias field opened just that file in NiiMath.
  The picker also listed the corrected image and mask. Both selectors
  and the Open button measured 44 px high at phone width.
- In PhantomKit, finishing a scan import replaced the report picker and
  dropped its file from the list WebMCP could offer for confirmation. The
  picker now survives a redraw. At 390 and 1440 px, the session controls
  left the picker and Clear button unobstructed. Clearing reports removed
  the report from the list and kept the scan.
- In a local multi-app build, each of the 54 destinations received a sample
  NIfTI, CSV or PNG through its normal input. The SHA-256 digest matched the
  file sent and the transfer ID was removed from the URL. This checks file
  delivery only. Each app still validates its own data requirements.

## Agreement Analysis, 14 December 2026

The growth example paired years with millimetres. The replacement opens
[247 paired systolic readings](../quality/datascience.md) with both columns
in mmHg. The measurement names and units fit at 390 px and 1440 px.
The browser checks cover cancellation, retry and the exported differences.

## Public examples and result transfers, 13 December 2026

- Mixed example menus list public studies before labelled simulations. The
  original manifest order stays intact for apps that recognise calibrated
  phantoms by their file digests.
- At 390 px the serial cast viewer showed both visit years and filenames.
  The registration report now retains the names and hashes of both meshes.
- On the 51-app Data Science site, Table Cleaner's shared CSV menu passed
  27 participants at four visits to Cohort Explorer. Table Profile and
  Histogram each read the exported visit summary. On desktop and phone,
  the original ten table apps opened the Palmer Penguins study first.
- ROI Statistics passed the original PET volume and its labels to Radiomics.
  SynthSeg only offers that first measurement step for matching voxel grids.
- Cellpose sent two ordered label frames to Cell Tracker. Clearing a series,
  rejecting mismatched frame dimensions and invalidating a pending transfer
  are covered by component tests.

## Quantitative analysis workspaces, 13 December 2026

The [16 analysis apps](../quality/analysis-examples.md) share a results list
and a viewer. Three issues appeared after processing the research examples.

- ASL Perfusion and T2 Mapping gave the image and its summary the same name
  in the viewer menu. The table names now include “summary” and retain the
  measurement units.
- Selecting a result left every View button unpressed. The list now marks
  the current result both visually and with `aria-pressed` after a preview
  opens. Switching via the toolbar or the list updates both controls.
  Editing the inputs clears the result.
- At 390 px, Photo Follow-up split a visit number across two lines and
  Orthodontic Progress put each letter of “mm” on a separate line.
  Analysis tables now wrap text between words and scroll inside the viewer.

The [example tests](../../test-utils/analysis-workflows.mjs) check distinct
menu labels, the initial selection, a switch to an alternate result where
available, and the return to the summary through the list.
All 16 apps processed the pinned examples and exported results in Chromium
at 1440 × 900 in the light theme and 390 × 844 in the dark theme. At phone
width the tests also measured the rendered visit number and unit. Both
fit on one line.

## Deployment review, 13 December 2026

At this review, 131 of 139 apps used the shared workspace.
The other eight layouts also use the application bar and catalogue filters.
The review reproduced and checked the following cases.

- In SamSrf, a preset repaired invalid model JSON but left the warning and
  `aria-invalid` behind. The workspace now clears resolved native errors
  after related edits. Separate application errors remain until corrected.
- ANTs changes Cancel visibility directly. At 320 × 568 the active footer
  stayed in view at both ends of the page and returned to its normal layout
  when Cancel disappeared.
- BrowserQC opens About, Cite and Privacy through Menu at 320 px. DWIDenoise
  announces a successful retry separately from the input format guidance.
- Calcium Imaging displays the registered movie's TIFF format without
  encoding the movie. A browser test counted zero encodes while displaying
  results and one when downloading the movie.
- LST-AI loaded the paired T1 and FLAIR example, kept settings across
  disclosure changes and recovered from a failed download. A simulated
  worker supplied the results for the overlay and download checks.
- Each catalogue advertises its own input formats to result lists. For example,
  the genomics catalogue has no PNG reader for FASTQ QC's plot. Single-app
  bundles and the desktop suite omit links that would open new catalogue tabs.
- Reusing the checked build for deployment preserved the same 325 index pages
  and 33 shared scripts and stylesheets across the assembly, seven catalogues
  and the hub. Phone navigation, input filters and recent apps worked on all
  seven catalogues. Read Mapper, Plasmid Verify and Expression DE passed the
  desktop and phone interface checks.
- A failed N4 comparison releases the incomplete viewer before retry. ZIP
  downloads group streamed bytes into Blob parts to limit retained JavaScript
  buffers. Large archives still require browser storage.

## Shared UI review, 12 December 2026

The catalogue contained 116 apps at review time. The application bar and
catalogue changes are shared across hosts. The sidebar controls, full-screen
viewer and pinned phone progress bar apply to the 108 apps that mount the
shared imaging workspace. Apps with other layouts retain their own viewer
and scrolling behavior.

| Area | Change | Review focus |
| --- | --- | --- |
| Catalogue | Search within the first phone screen, four registry filters and a clearable list of recent app IDs | Combine filters with search, follow a result format link and clear history |
| Application bar | A compact Menu on narrow screens keeps theme and More Apps visible | Open and close dialogs by keyboard and touch, return focus to Menu |
| Imaging workspace | Sidebar toggle, adjustable width, full-screen viewer, file hints and image-only toolbars that appear on import | Resize and reset by keyboard, load an image, keep Cancel reachable when scrolling |
| N4 | Active result marking, grouped downloads and linked side-by-side or swipe views for aligned 3D images | Check the original against the corrected volume, switch back to single view, inspect the ZIP and cancel a phone run |
| Cellpose | Model size before download, settings errors at the field, active labels and grouped output | Restore defaults after an error, segment nine synthetic cells, change inputs |
| Dermoscope ABCD | Field errors, linked image and metrics rows, a download-only provenance file and grouped downloads | Correct a hidden setting on a phone, keep the image, inspect the report |
| QSMbly, DICOM View, dicompare and elastix | Shared navigation alongside each app's existing workflow | Preserve disclosures, information dialogs, image import and registration controls |
| ZARRo and SurfAnnotate | Adjustable sidebars that respect custom starting widths | Restore the original width, retain surface settings and check touch measurement in ZARRo |

The interface audit passed at 1440 × 900 and 390 × 844 for the nine apps
in the table, using fresh production bundles and checksum-verified examples.
They cover the imaging workspace, static HTML and React. The catalogue and
all nine apps passed mobile checks at 320 × 568, 390 × 844, 768 × 1024 and
844 × 390. The workflow suite passed for seven of these apps.

Separate checks exercised the Dermoscope report,
ZARRo touch measurement, DICOM import in QSMbly and elastix, and PNG import
in Dermoscope. Pipeline Builder and White Matter Lesions passed focused
browser tests for About and Cite across viewport changes.

Keyboard and pointer checks resized and collapsed the sidebar, then restored
the default desktop width of 320 px in N4, 372 px in SurfAnnotate and 376 px
in ZARRo. All three also entered and exited full screen.

The full catalogue build was interrupted. These checks used `SMOKE_APPS` and
the selected production bundles with the generated catalogue. The shared
component suite passed 862 tests. The source checks cover the registry, but
these results do not establish browser coverage for all 116 apps.

The catalogue stores only the five most recent app IDs for the current
origin. A result link sends a format to the catalogue without a file name
or scan.

Result highlighting and ZIP downloads require explicit adoption. This lets an
app mark a preview active only after it loads, identify original files and
keep multi-layer visibility controls. N4 leaves comparison off for time series
because the two viewers need matching time points.

## Original audit, 9 September 2026

All 16 registered apps were reviewed on 9 September 2026, starting from `e6ef75e`. The identified interface changes are implemented. Production workspaces were checked at 1440 × 900 and 390 × 844, with additional narrow-phone, landscape, and tablet checks.

## Data Science catalogue

The [ten table apps](../../packages/datascience-core/README.md) share the same
input, result and summary views. The desktop and phone review used each app's
pinned synthetic example. Group Summary now tolerates an empty input while a
file loads. Numeric results use the shared non-wrapping table cells so a phone
can scroll across a wide result without splitting the digits of one value.

The browser suite covers selecting an example, cancellation, a failed download
and retry, local and automated analysis, CSV and plot downloads, and clearing
results on file replacement. The phone workflow closes and reopens the input
and method sections before running the analysis and checking both downloads.

## Changes by app

| App | Implemented behavior |
| --- | --- |
| QSMbly | Native buttons replace mouse-only headings, including Refine Mask. Accordion grouping and workflow-driven expansion remain. The technical log starts collapsed and opens for errors or the mobile Console tab. Cite now uses the shared registry dialog (10 October 2026), including HD-BET, deep-learning inversion methods and single-step TGV; upstream DOI coverage is checked from the sync snapshot. |
| MuscleMap | Inference tuning and the technical log start collapsed. Section buttons support keyboard activation and retain inputs. Shared navigation replaces repeated footer links. |
| VesselBoost | Optional downsampling, bias correction, denoising, and brain extraction start collapsed. Segmentation remains available. Section controls and the technical log use the shared accessible binding. Footer navigation is consolidated. |
| Spinal Cord Toolbox | Task selection and Run remain available. Advanced segmentation settings start collapsed. Disabled steps are inert. Threshold values survive closing and reopening after import. Footer navigation is consolidated. |
| CALMaR | Empty Results start collapsed, open after analysis, and close on reset. Result tables open in the viewer's Results view instead of the sidebar. Section buttons support keyboard activation. Advanced settings and the single technical log remain collapsible. Footer navigation is consolidated. |
| SeedSeg | Compact inference defaults remain. Native section buttons replace mouse-only headings, the technical log starts collapsed, and footer navigation is consolidated. |
| dicompare | Runtime status occupies normal document space instead of covering the phone workspace. Loading details start collapsed. Workflow cards expose expanded state, and acquisition titles are keyboard-accessible buttons with truncated long names. Populated reference and test-data headers stack on phones and wrap their actions; real DICOM imports at 320 and 390 px verify that headings and buttons remain visible without overlap. |
| Deface | Shared input picker, workflow sections, information dialogs and a console below the viewer. Output opens when processing completes. App CSS is empty. |
| Easy MP2RAGE | Shared imaging workspace with Input, Processing and Output in the sidebar, persistent three-plane viewer, slice controls, collapsed histogram and technical console, and status footer. Sequence parameters, output settings and workflow help start closed. BIDS sessions use the same viewer. Results use shared View/Download rows; About and Privacy use the shared dialog. Browser coverage exercises ordinary scrolling, the pinned example, T1/B1 maps, downloads and desktop/phone layouts. |
| NiiMath | Input and Processing use native disclosures. Overlay appearance, Output, and Example images start closed. Processing reveals Output on success. The shared About action retains the scientific documentation handler. |
| MRI2VID / mri2vid | Compact input instructions keep file and folder pickers distinct. Extended credits and privacy text live in dialogs connected to the shared bar. Dialogs scroll and close on phones. |
| BrowserQC | Shared workflow sections, scan picker, information dialogs and console below the viewer. Results open on completion or QC failure. Only scientific metric styles remain. |
| SurfAnnotate | Surfaces stay open. Overlay, annotation, ROI, and export controls start collapsed. The first surface opens overlay and annotation controls; ROI creation or filling reveals export. Panels use shared spacing and full sidebar width. |
| ZARRo | Source selection stays open. Navigate, Display, and Measure & Export start collapsed. The first loaded volume opens Navigate and Display. Advanced settings remain collapsed, and touch measurement and export remain available. |
| SynthSR | Rebuilt on the shared design-system vocabulary (10 September 2026): three sidebar sections (Input image, Synthesis, Output), the shared `.nd-file` picker with a visible example selector, processing settings and model weights nested under one collapsed disclosure, one primary action, results as View/Download rows, shared layout tabs above the viewer, a collapsed technical log below it, the shared status bar with a × cancel, and one information dialog for About, Cite, Privacy and Standalone. The marketing empty state, eyebrow labels, result badge and all 44 hardcoded colours are gone; the app stylesheet is empty. |
| SYNcro | Rebuilt on the shared design-system vocabulary (10 September 2026): the bare file inputs became `.nd-file` pickers, section titles use the shared compact style, the primary action is visibly primary, results are View/Download rows in the sidebar instead of a toolbar select, layout tabs and the overlay opacity share the toolbar, help icons use the shared tooltip binding, and About, Cite, Privacy and Standalone open one shared dialog. The duplicated console, tooltip, dialog and citation CSS was deleted; the app stylesheet is empty. |

## Rules and enforcement

### Catalog badges, 15 October 2026

The catalog shows task categories without an Experimental badge. `support_status`
remains internal registry metadata. The landing-page test renders every support
status, and the mobile suite checks that the production catalog has no such label.
AGENTS.md records the rule for future changes.

The 31-app production build, 61 targeted unit and contract tests, and correctness
lint passed. Catalog browser checks passed at 1440 and 390 pixels, including all
seven apps with experimental metadata, search, category filtering and navigation
to elastix and back. Desktop and phone screenshots were reviewed in both themes.
The mobile suite passed for the catalog and elastix. The elastix interface audit
passed on desktop and phone using the checksum-verified example cache.
The elastix workflow check also passed.

The full mobile suite reported failures in unchanged MuscleMap, Spinal Cord
Toolbox, CALMaR, QSMbly and SeedSeg pages, including loading and screenshot
timeouts. The full interface audit encountered failed hosted example downloads;
a retry with verified cached examples still found missing MuscleMap example
controls. Both audit attempts were stopped. The full workflow suite passed for
13 apps and failed in SeedSeg, VesselBoost, QSMbly and Disconnectome because of
blocked controls or incomplete loading. These failures remain outside the catalog
badge change.

### Shared visual refresh, 14 October 2026

The shared shell and workspace now use Inter, neutral surfaces, the logo green
for actions and selection, and a 48px application bar. The input menu combines
examples, file selection and folder selection. Page drops fill empty image slots
in order, keep DICOM series together and offer Undo for replaced inputs.
ANTs, Greedy and elastix serialize multi-image imports and report loaded files
after clearing their native pickers. New selections supersede unfinished drop
traversal. The page drop accepts native input snapshots without treating the
shared file-field's promise-valued events as file arrays.

Remaining markup work includes the independent drop boxes and uppercase section
titles in QSMbly, the inference apps, ZARRo and SurfAnnotate. Those controls keep
their existing behavior during this shared foundation change.

About and Cite were reviewed across all 16 apps on 10 September 2026: no app stated who built the web application, none mentioned the lightNIIng ecosystem (lightniing.org), none cited the Neurodesk platform paper, and seven had no method citations at all. `registry/app-information.yml` now holds each app's packages, builder credits and one citation per implemented method (nnU-Net, SCIsegV2 and TotalSpineSeg for SCT; N4, non-local means and bilateral filtering for VesselBoost; DeepISLES, Neurosynth, the MNI152NLin2009cAsym template and the Nilearn development-fMRI dataset for CALMaR; MRIQC and Brainchop for BrowserQC; niimath, MindGrab and the ICBM template for Deface; and so on). The shared shell renders Cite from it for every app and appends the shared About block to every app dialog. `test/app-information.test.mjs` enforces completeness.

[The design system](design-system.md) records why the catalog drifted and defines the one vocabulary every `imaging-workspace` app is built from. `test/design-system.test.mjs` enforces it: vocabulary apps have token-only app CSS within a 40-line budget, no restyled shared selectors, no free headings, inline styles or app-owned dialogs, and use the shared console, toolbar and dialog builders; legacy shell apps (Deface, BrowserQC, SurfAnnotate, ZARRo) are ratcheted so their colour literals and CSS size can only fall.

Scan fields now accept NIfTI and DICOM through the same multi-file picker, including extensionless DICOM instances. SynthSR converts locally, provides a series selector, and supports cancellation and retry. NiiMath, Deface, and BrowserQC share the bundled image importer. Easy MP2RAGE routes its main picker through its existing DICOM parser and rejects mixed series instead of assembling unrelated scans. CALMaR's structural, lesion, DWI, ADC, and manual-mask fields and QSMbly's mask field support conversion. SeedSeg and QSMbly no longer filter out DICOM filename variants.

Static apps retain a checksum-verified DICOM runtime inside each app's service-worker scope. GitHub Pages does not supply isolation headers for workers outside that scope. The DICOM browser suite serves the site without isolation headers and waits for the service-worker reload, reproducing the deployed environment instead of masking this requirement with local-server headers.

Every file input declares its scientific purpose. Scan fields are checked by `audit:interfaces` for multi-file selection and unrestricted filenames. Surface and per-vertex overlays in SurfAnnotate, acquisition protocols in dicompare, and OME-Zarr datasets in ZARRo retain their specialized inputs. Model weights, BIDS directories, schemas, and gradient tables remain separate input types.

Root `AGENTS.md` requires [the interface standard](interface-standard.md) for existing and new apps. The standard defines navigation ownership, disclosure defaults, state preservation, touch controls, and completion checks.

The shared shell hides registered duplicate information triggers while retaining their handlers and standalone fallbacks. It provides consistent About, Cite and Privacy actions, plus an optional Standalone action for apps with a command-line distribution. Shared fallback dialogs are centered; rich app-owned dialogs remain responsible for matching the same QSMbly modal geometry. Shared native disclosures and `bindSectionDisclosures` preserve control identity, synchronize workflow expansion, and remove closed content from keyboard navigation. The canonical new-app template uses these components and a collapsed technical log; documentation links to that executable source instead of maintaining a copy.

`pnpm audit:interfaces` derives coverage from the canonical app registry. Every app must have one unclipped shared bar, no exact duplicate navigation actions, working disclosure keyboard controls, and zero mouse-only heading handlers. There are no per-app exceptions. CI also runs mobile and representative data-workflow checks and retains desktop and phone screenshots plus JSON.

## Verification

Release verification includes SynthSR and SYNcro. The catalog audit passes all 32 desktop and phone cases across 16 apps with zero legacy heading handlers. Repository and shared-component tests cover the registry, template, shell, native disclosures, and class-driven disclosure state. Mobile checks cover narrow phones, tablets, landscape layouts, navigation, dialogs, and imaging interaction.

Data workflows exercised for this change include:

- `pnpm test:image-uploads` imports a generated four-slice DICOM series through the main scan picker in SynthSR, NiiMath, CALMaR, VesselBoost, SCT, MuscleMap, SeedSeg, QSMbly, Easy MP2RAGE, and MRI2VID. It also checks CALMaR DWI/ADC inputs, QSMbly mask conversion, and Easy MP2RAGE mixed-series rejection. CI runs this suite alongside the interface audit.
- SynthSR's browser suite checks extensionless and `.IMA` DICOM, multiple converted series, return to NIfTI, invalid-input state preservation, cancellation, and retry.

- SynthSR compact input bounds, shared examples, failed-download state preservation, and real `chris_t1` loading at 188 × 256 × 190 voxels. All 19 shared example URLs returned HTTP 200.
- Easy MP2RAGE parameter-family selection, parameter retention, NIfTI denoising, downloads, and About.
- MRI2VID NIfTI import and the About and Privacy dialogs.
- SCT NIfTI import and threshold preservation across disclosure changes.
- SurfAnnotate surface loading, curvature overlays, ROI filling, and exported labels using cortical fixtures, plus initial panel states using a small OBJ file.
- ZARRo volume loading, measurement, contrast, share links, and large NIfTI export progress and cancellation.
- dicompare keyboard workflow cards and runtime status positioning.
- NiiMath processing and export of a generated 16 × 16 × 16 NIfTI. Every voxel changed from 20 to 40 after `-mul 2`, and the command survived keyboard collapse and reopen.

Deface and BrowserQC passed their unsupported-WebGPU and About workflows in the headless browser. Their GPU processing was not exercised. This review does not validate every scientific pipeline. QSMbly's external ecosystem navigation is stubbed in the local smoke server and is outside this audit.

After a fresh production build, reproduce the screenshots and measurements with `INTERFACE_ARTIFACTS="$TMPDIR/interface-audit" pnpm audit:interfaces`. Run `pnpm test:interface-workflows` for the small local-data workflows and `pnpm test:mobile` for layout and touch checks. CI retains the screenshots and measurements as the `interface-audit` artifact.

The September 10 pull-request review adds dwi2trx and SynthSeg on the shared vocabulary. dwi2trx retains vector-generator settings across dialog closure and exports a Siemens scheme in its browser test. SynthSeg tests cancellation ownership and keeps unabortable local parsing busy. Full GPU inference remains a separate hardware validation gate.

## Brain2Print review, 11 September 2026

Brain2Print uses the shared folder picker, viewer toolbar, console and information
shell, with one primary action. Loading a replacement invalidates the previous
segmentation and mesh, and selecting an image cancels the startup example download.
The review covers delayed downloads, failed replacements, DICOM conversion and
retained mesh settings. Desktop and phone layouts were inspected; the 19-app
interface, mobile and shared workflow suites pass. Full MindGrab-to-STL tests
remain hardware-GPU gates and are skipped on the software adapter.

## EdgeReg and Greedy review, 11 September 2026

Both registration apps use the shared download helper. Greedy exposes native
command-line instructions through the shared Standalone action. Method changes
hold the busy state while clearing results, and cancellation closes only the
worker belonging to that run. Real DICOM checks cover extensionless slices,
multiple converted series and selecting the second series in both apps. Browser
checks also exercise registration, downloaded NIfTI results and shell dialogs.

## TopoFit surface analysis and shared logging, 14 September 2026

TopoFit keeps anatomical surfaces in 3-Plane view and loads registration files
through NiiVue's FreeSurfer reader. Surface analysis is optional and collapsed.
Patch count, radius, hemisphere, quality thresholds and native-grid ROI settings
survive disclosure changes. Invalid settings reopen their section. The sidebar
omits the repeated warning and single-option contrast selector.

The shared console suppresses consecutive identical messages without suppressing
changed levels or later workflow stages. QSMbly uses that console; CALMaR applies
the same rule while retaining its level and source fields. Model downloads emit
changed percentages. The shared section grid lets long result labels shrink so
View and Download remain inside the sidebar.

TopoFit's 12 browser checks include the six surface products, parameter transfer,
invalid inputs, computed normals downloads, and the real full-resolution reference
surfaces with six selected patches. Desktop and phone screenshots were reviewed
in dark and light themes. Real patch QC opens at the first selected patch; a patch
row centers the viewer on its measured RAS location. The separate scientific
comparison is recorded in `packages/topofit/validation/surface-analysis.md`.

The fresh 22-app production build passed `pnpm audit:interfaces`,
`pnpm test:mobile`, `pnpm test:interface-workflows` and `pnpm test:image-uploads`.

## TopoFit output cleanup, 14 September 2026

The browser output list omits both registration spheres. Patch rows and the
viewer caption use labels such as "Left flat patch 1" and "Right flat patch 3".
Meshes are clipped to a 1 mm band around each slice. A rendered-pixel regression
check confirms a selected patch is visible on its own slice and disappears after
scrolling away. The processing manifest, QC header and About content no longer
include motion-clearance or prescription wording.

All 13 TopoFit browser checks passed, including the full-resolution surface replay.
Desktop and phone screenshots were reviewed in dark and light themes.
The fresh 24-app production build passed `pnpm audit:interfaces`,
`pnpm test:mobile` and `pnpm test:interface-workflows`.

## TopoFit analysis after reconstruction, 14 September 2026

A secondary **Run surface analysis** action becomes available after reconstruction.
It reuses the current scan's retained surface geometry in a separate worker.
Normals, patch settings and native-grid ROI inputs remain in the existing
collapsible analysis section. A successful run replaces analysis outputs;
cancellation or failure retains the previous results. Selecting another scan
clears the reconstruction and disables the action.

Selected flat patches use yellow, two-sided slice intersections. The default
shaded mesh could blend into the scan or be hidden by depth testing and back-face
culling after slice clipping was enabled. The patch keeps the 1 mm clipping band;
its highlight belongs only to slices that intersect it. Browser checks count
highlighted pixels on synthetic and real cortical patches and verify that the
highlight disappears when scrolling away.

All 14 production browser checks passed, including a new right-hemisphere patch
search on full-resolution reference surfaces, repeated normals analysis without
ONNX requests, cancellation, atlas failure recovery and scan replacement.
Desktop and phone screenshots were reviewed in dark and light themes.
The fresh 24-app build passed `pnpm audit:interfaces`, `pnpm test:mobile`
and `pnpm test:interface-workflows`.

## Standalone rollout, 15 September 2026

All 24 current apps use the shared Standalone control. The lightNIIng topbar link is removed; its ecosystem statement remains in About. One registry supplies released binary URLs, checksums and available upstream Neurodesk container options. The complete offline suite supplies apps without a separate native CLI, including VesselBoost. Source-build instructions are not shown in the shared dialog.

Production checks passed at desktop and phone sizes. The phone suite now opens Standalone at 320-pixel portrait and 844-pixel landscape widths. See [standalone validation](standalone-validation.md) for real offline workflows and release gates.

### Standalone download choices

All 24 apps share the simplified download dialog. Neurodesk Docker and official Apptainer downloads come first, then the webapp suite archive for each platform, then the optional model pack for offline use. Bordered shared sections separate the choices. Hashes and upstream preparation boilerplate are absent; multipart extraction commands are collapsed. TopoFit's Docker link is labeled as a candidate build because that is the only published Docker tag; its official Apptainer image is listed separately.

MuscleMap, QSMbly, Spinal Cord Toolbox, SynthSeg, TopoFit and VesselBoost also show an OpenRecon section between the Neurodesk containers and webapp downloads. It links to the official Siemens teamplay C2P exchange, the OpenRecon build repository and the app's recipe. QSMbly maps to the QSMxT container. Availability is explicit data in `registry/standalone.json`; apps without a registered scanner package omit this section. The deployed Standalone smoke test checks both links and visibility across the catalog.


## Universal examples migration (2026-09-16)

All 25 apps now declare examples and render the shared Example selector in their input workflow. Bundles preserve companion inputs for QSM, diffusion, registration, lesion review, and MP2RAGE. Examples no longer load or process automatically. The manifest validator has no legacy exemption. The template and interface audit enforce the same control for future apps.

The shared lifecycle replaces QSMbly's disabled-after-failure button and TopoFit's uncancellable fetch. SynthSR now offers curated FLAIR, T1, T2 and head CT examples. SYNcro's tutorial bundles and TopoFit's scan are registered in the offline inventories.

SeedSeg uses the public PROSTATEx diagnostic scan. The example checks the model workflow and native-grid download. Marker locations are unknown.

Verification results and remaining environment/data-source constraints are recorded in `docs/architecture/examples-verification.md`.

## Custom element migration, 18 September 2026

Shared consoles, file fields, result lists, viewer toolbars and example selectors
are light-DOM custom elements. All existing builder callers and the canonical
template use the returned element directly. Native controls, shared classes,
scientific pipelines and the application bar retain their existing owners.

Independent instances have separate generated control IDs. Example selectors
listen for replacement uploads within their workflow. Moving an element preserves
its controls; permanent removal releases observers/listeners and cancels example
loads. Static apps explicitly scope uploads to their `.app-container`.

Agent review found and corrected disconnected console state, toolbar calls before
mounting, viewer readiness guards, disabled-file-field state, HTML-label accessible
names, and strict TypeScript declarations. Behavioral tests cover these cases.
The package's [element reference](../../packages/components/docs/components/elements.md)
describes registration, events and migration from the removed builders.

Validation passed after a fresh production build of all 25 apps: 50 desktop/phone
interface checks, mobile layouts and touch navigation for the catalog and every
app, shared interface workflows, and real DICOM upload checks. Deface's example
import was skipped on both viewports because the browser lacked a usable WebGPU
adapter. The separate component browser test passed on desktop and phone,
including native keyboard, clipboard, file selection and lifecycle behavior.

Desktop and phone screenshots were reviewed for the shared controls and loaded
examples. Remaining shared-theme findings: light-mode section headings have low
contrast, and Brain extraction's Choose folder label is dark against a dark
button. This migration does not change their existing shared color rules.

PR review follow-up: the audit now checks that each example selector's actual
upload-listener scope contains a replacement input:
a file picker, or Zarro's URL field. For DICOMpare, the audit opens From data
to mount the picker. Console and toolbar hosts also
retain block layout before registration; the browser regression check verifies
that their initialized flex layout remains intact.

## Example rerun and fixes, 19 September 2026

Every example was rerun end to end from a fresh build with hosted bytes; results
and the remaining open items are in `examples-verification.md`. The Example
control now precedes the file picker in every app and in the template, and
`scripts/audit-interfaces.mjs` fails when a selector follows its replacement
input. FireANTs gained a 45-minute CPU budget and real progress messages,
BrowserQC ships the CPU MindGrab bundle with a 15-minute segmentation budget,
SynthSR and brain extraction check for a WebGPU adapter rather than the API, and
MuscleMap starts at 50 % overlap without WebGPU. VesselBoost's hosted example
workflow now runs as part of its browser tests.

## NeSVoR review, 21 September 2026

NeSVoR uses the shared imaging workspace, connection panel, example control,
console and result list. Inputs are locked during processing and staged before
commit. The shared DICOM importer preserves multiple series. The execution
selector separates the remote container from an explicitly reduced, unvalidated
browser CPU reference. Server jobs can be reopened after tab reload and deleted
explicitly after saving downloads.

A fresh production build passed the NeSVoR-scoped desktop/phone interface audit,
mobile layout suite, retained-settings workflow and DICOM upload workflow.
Desktop, 390 px phone, 320 px phone, light-theme and DICOM-loaded screenshots were
reviewed. Scientific CUDA/parity validation remains separate and outstanding.
## Workspace status contract, 28 September 2026

A 20 September review of all apps found live status in the sidebar instead of the
bottom bar in six apps, no status bar in five, no technical log in five, start pages
before the workspace in seven, sidebar help paragraphs of up to 480 characters and up
to seven primary buttons in one sidebar. Every app now follows one contract:

- The workspace is the first screen. Start pages, landing overlays and the QSMbly
  welcome modal are removed from CALMaR, MuscleMap, QSMbly, Spinal Cord Toolbox,
  VesselBoost, SurfAnnotate and dicompare; their introductions moved to About.
- Live status appears only in `footer#status`, with a progress bar, elapsed time
  and a × shown while the run can be cancelled. The six `.app-container` apps place
  the same footer as their grid's last row. NiiMath, ZARRo, SurfAnnotate, MRI2VID and
  dicompare gained the footer. `ProgressManager` drives it. Per-step Abort buttons,
  sidebar spinners and static footers are gone.
- Every app has one technical log below the viewer, collapsed at load, with Copy and
  Clear. CALMaR's analysis log and SCT's sidebar log were folded into the
  technical log. SeedSeg gained Copy.
- Visible sidebar help is at most 90 characters. Longer text became `.nd-info-icon`
  tooltips or About content. Section subtitles and numbered step badges were removed.
- Each sidebar has one primary button.

`test/design-system.test.mjs` enforces the contract in source for every shell and
now runs in CI's workspace-contracts job; it previously ran only locally.
`pnpm audit:interfaces` enforces it in the rendered page on desktop and phone. The
hosted theme's phone rule for the status row now applies only to the shared
workspace grid, so it no longer covers QSMbly's mobile tab bar.

The fresh 27-app production build passed `pnpm audit:interfaces` (54 desktop and
phone cases), `pnpm test:mobile` and `pnpm test:interface-workflows`. Deface's
example import was skipped for lack of a WebGPU adapter.

NiiMath left the legacy ratchet: it now uses the shared layout tabs and the shared
About and Privacy dialog, with no app CSS, and meets the full vocabulary contract.
The shared example selector now shows one short line once an example loads, such as
"T1-weighted head MRI loaded." Its description and expected result sit in a tooltip
beside the Example label, and apps' status bars receive the same short line.

## elastix, 9 October 2026

The new elastix app follows the registration family's layout: moving, stationary
and registered panels with linked stationary and registered crosshairs, one Register
action, and the shared example selector, footer, console and dialogs. Unlike the
other registration apps it needs no WebGPU, because the viewers use NiiVue's WebGL2
backend. Image URLs sit in a collapsed "Open from URL" section. Resolutions, B-spline
grid spacing and elastix parameter files sit under Advanced settings. Parameter files
use the `protocol` input kind. A 2D stationary image switches the layout to Axial.
`pnpm build` built the full 31-app catalog. The interface audit and mobile checks
pass for elastix against the assembled production site; desktop, phone and light-theme
screenshots were reviewed. The shared workflow check retains edited settings across
disclosures and preserves the previous input after a rejected detached-header load.
The shared upload check covers extensionless DICOM and multiple-series selection.
Registration, output downloads and cancellation are exercised by the app browser suite.

## Registration image pair, 18 October 2026

ANTs, Greedy, FireANTs, EdgeReg, elastix and SYNcro load their images through the
shared `nd-image-pair`. Every app now says fixed and moving, in the interface, the
element IDs (`#fixedInput`, `#fixedInfo`, `#fixedSeries`, `#fixedTemplate`) and the
viewer panels; no app says stationary. The fixed card comes first with explicit
"Load fixed image…" and "Folder…" pickers. Swap, clear and a summary of size
and spacing are new in every app. Examples fill the slots by role through the same
path as a user's file. A failed load keeps the previous image in all six apps (before,
only elastix did). Brain extraction in ANTs, Greedy and FireANTs moved to its own
row of Fixed and Moving buttons below the pair. The fixed card offers the built-in
templates of `registry/templates.json`: FSL MNI152 1 mm brain and head, and the
ICBM152 avg152 2 mm head. elastix offers them for 3D images only and disables the
select for a 2D moving image. SYNcro's fixed card is the locked MNI152 template, and
its scan is the moving image.

## Catalog metadata, 18 October 2026

The landing-page audit in [catalog-metadata-audit.md](catalog-metadata-audit.md)
leaves these per-app changes open:

- Resolved: Deface, BrowserQC, EdgeReg, Greedy, ANTs and Brain2Print now open
  without WebGPU. The catalog marks EdgeReg "No GPU needed" and the other five
  "WebGPU optional". Their browser suites exercise startup without WebGPU.
- Resolved on 13 December 2026. SeedSeg loads a real T1-weighted prostate MRI through the shared selector and preserves the current model selection.

## Diffusion viewer cancellation, 18 October 2026

NODDI, Degibbs, N4 and Dwidenoise now use the shared volume-preview helper for
input images, completed results and View actions. It serializes native viewer
loads and restores the last committed source file and display range before a
cancelled operation releases its controls. Cancelling the first image clears the
viewer. Result controls remain inactive during loading and processing.

The real viewer-worker probes reproduced all six initial/replacement failures in
NODDI, Degibbs and N4. They pass after the shared migration, with the cancelled
canvas matching the prior canvas exactly and a completed retry still producing
the same distinct image as before. Dwidenoise retains its three production
regressions for initial, replacement and result-preview cancellation. Shared
unit tests cover queue recovery, rollback ordering, calibrated ranges and visible
failure when restoration cannot complete.

## BISON review, 24 October 2026

T1 and FLAIR inputs use the shared NIfTI and DICOM importer. Browser tests verify
extensionless DICOM conversion, downloaded voxel values, multiple-series refusal
and recovery. The phone workflow check preserves both inputs across disclosures
and clears the previous FLAIR when T1 is replaced.

The production workspace passed desktop and phone interface audits, mobile
navigation and disclosure checks. Desktop and phone screenshots were reviewed.
The shared layout, console and status bar need no app-specific styling.

The BISON model files are published at a pinned dataset revision, with the
permission of the BISON authors (2026-10-24). Both complete model tests are
untagged and need no data gate, so they run in the PR suite, and the examples
complete processing and downloads.

## File imports and dental reports, 12 December 2026

The shared importer preserves the order of dropped files, including mixed file
and folder drops. An unreadable entry now ends the import with an error. Clearing
the input cancels a pending folder selection. A failed or cancelled example no
longer loses the previous file selection, and Undo frees an emptied image slot
for the next drop.

In SimCortex a slow replacement could exhaust the eight-second Undo interval
before the new filename appeared. The shared control stays available while a
running import disables its input and restarts the interval when the app
reports the replacement. A phone workflow restored the original MRI after
the replacement preview finished.

MuscleMap used to start the same preview twice when the first file arrived.
It now marks the selected file before waiting for the mask editor to close.
Browser checks count one preview, clear the input during editor shutdown and
during preview rendering, and verify segmentation stays disabled after Clear.
The phone layout test waits for the selected image before measuring the canvas.

In BISON, Undo clears a first scan, removes a newly added FLAIR or restores the
original T1 and FLAIR after replacing T1. Browser tests check that the restored
inputs select the original segmentation mode.

CBCT QA, CBCT–IOS Fusion, Periapical CBCT, Root Resorption and Smile Design now
wait for files dropped onto individual fields. Periapical CBCT and Root
Resorption also clear a newly filled baseline on Undo. Tests process the
synthetic examples, download the results and check that replacing an image
removes the old report.

Those five apps and Arch Analysis, Ceph 3D, IOS Superimpose, Occlusion Map and
Prep Checker now respond to the shared toolbar's view changes. The browser
checks switch from the image to the report and back, then reopen the report
from the result list. They check visibility because hidden reports also
contained the expected text before the fix.

On phones the CBCT QA graph used to overlap the phantom slice and crop its
labels. It now sits below the slice when the canvas is narrow. Its title and
MTF values use separate lines when needed. The browser test measures the
rendered labels before and after analysis. PNG downloads from 320, 390 and
1440 pixel viewports were inspected with the synthetic QA phantom.

The production audit covered all 116 apps at 1440 and 390 pixels, using the
checksum-verified cache for the first example in each app that offers one.
Mobile layout and navigation passed across the catalogue, including focused
reruns. All 56 workflow checks and 20 upload checks passed. TractStudio's
phone screenshot needed a longer capture timeout on this host. The interface
checks also passed separately with the standard timeouts. The audit covers
the workspace and selected workflows. Scientific validation requires separate
reference tests.

## File picker follow-up, 13 December 2026

The input menu clears its format hint when the underlying field becomes
unavailable and restores it with the file actions. If the browser blocks
the picker, the file box reappears and the menu describes how to use it.
This also clears the old hint from the menu's accessible description.

On the 149-app build, Chromium checks simulated a blocked picker in Table
Profile and CBCT QA at 390 and 1440 pixels. Both showed the fallback and
exposed the instruction to assistive technology. Table Profile then accepted
a CSV and finished the analysis. All 16 selected workflows passed, including
the ten Data Science apps. The interface audit covered eight apps at both widths,
and the mobile checks covered nine apps and the catalogue.

## Data Science expansion, 13 December 2026

The projected catalogue listed 51 apps, including Cohort Explorer. The
interface audit loaded checksum-verified examples at 1440 and 390 pixels in
Table Profile, Table Join, Data Wrangler, Format Converter, Scatter Explorer,
Heatmap Studio, Logistic Regression, Power Calculator, Decision Trees,
Hierarchical Clustering, Cohort Explorer and Pipeline Builder.

Workflow checks covered all 51 apps and Pipeline Builder. Chromium ran the
first pinned example in each of the 40 new apps, checked the CSV and summary,
and exercised figure downloads where applicable. A separate transfer test
sent labels containing signs and formula-like text through Table Cleaner
to Table Profile and verified the original cells in the receiving workspace.

Reviewing the phone output exposed a missing horizontal axis label on grouped
scatter plots. The plot now reserves separate lines for the axis title and
legend. The revised view was checked at 390 and 1340 pixels. The
[validation guide](../quality/datascience.md) describes the numerical checks
and data handling limits.

## Data Science search, 14 December 2026

The search panel now leads with Data Preparation and shows all six task
categories without horizontal scrolling. At 12 widths from 320 to 1440 pixels,
Chromium found Format Converter by searching for Parquet, showed zero matches
in Machine Learning, and restored all 51 apps and keyboard focus on reset.
The category counts changed without moving the buttons.

The interface audit, mobile layout and workflow checks covered Table Profile,
Linear Regression, K-Means, Cohort Explorer, Scatter Explorer and Signal Explorer.

## Public study examples, 14 December 2026

The interface audit loaded the public examples at 1440 and 390 pixels in
Network Explorer, Reliability Analysis, Signal Explorer, Meta-Analysis,
Cell Atlas, Spatial Map, GWAS View, Coverage QC and Block Map. Mobile layout
and navigation passed at 320, 390, 768 and 844 pixels. The four table apps
also passed the workflow disclosure and settings checks.

All nine pickers showed the footer cancel control during a held download.
Chromium cancelled, triggered an HTTP error and retried each example. All
nine workflows produced the [expected results](../quality/public-studies.md)
from the public downloads and again on a 390-pixel viewport with external
requests blocked and only locked assets available. Chromium's WebMCP tools
also loaded, ran and exported the examples with live downloads and with
the cache. These checks used local production builds.
