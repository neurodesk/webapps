# calmar

## 0.13.20261230

### Patch Changes

- e91d7b8: Disclose in the Privacy dialog that Google Analytics sets cookies to recognise returning browsers, and drop inaccurate "anonymous page views" wording.
- bd18727: Save CALMaR lesion masks and HTML reports on static and offline sites without downloading an error page or leaving the workspace.
- efca98b: Harden lesion, tumour and ARIA reporting workflows against edge-case inputs:

  - **Brain Tumour Report**: Clear a previously loaded tumour mask whenever a new T1c scan replaces the current scan, even when voxel grids match; detect multi-label integer masks (including BraTS/GlioMODA and >16-label instance masks), require an explicit label selection (`--mask-labels` in CLI / `maskLabels` in automation), and refuse requested labels absent from the mask instead of silently returning 0 mL.
  - **Disconnectome (`@neurodesk/nii2tvx`)**: Ignore NaN background voxels, threshold non-binary [0, 1] spline/probabilistic lesion maps at > 0.5 with a visible warning and TSV header note, accept >16-label integer instance masks while refusing continuous anatomical scans and 4D files before downloading atlases, accept all standard NIfTI-1 scalar datatypes and big-endian headers, automatically reorient RAS-stored MNI152NLin6Asym masks to match the atlas grid, and pair two-file inputs by voxel content with a Swap button.
  - **ARIA Report**: Order longitudinal FLAIR and T2\*/SWI pairs chronologically from sidecar timestamps, ISO/14-digit dcm2niix dates, session numbers (leaving ambiguous 8-digit non-YYYYMMDD sessions unassigned), or visit/week/month tokens with multi-key fallthrough, prioritizing dates over ambiguous `pre`/`post` tokens and recording inferred ordering in exported reports; suppress false-positive Severe ARIA-E reports from oblique head-pitch reslicing and partial-FOV edges while preserving lesion sensitivity via full baseline FOV support, symmetric two-pass intensity matching, baseline-only local gradient edge normalization, and an explicit detection-limit caveat when ARIA-E is graded None.
  - **BLAST-CT**: Check that loaded scans are in Hounsfield units using a full min/max pass and coprime sampling stride (accepting thin-slice 512×512×391 scans and interior head crops, and accepting skull-stripped or clipped CTs without air with a warning when interior tissue median lies in the soft-tissue HU band) while refusing shifted (HU + 1024), 8-bit windowed, or MRI inputs.
  - **GlioMODA**: Recognize post-contrast T1 filename conventions (`T1_GD`, `T1_CE`, `T1+C`, `T1w_post`, `T1_w_contrast`, `ce-gad_T1w`) as T1c while keeping `ses-post`, `post_op`, and negated-contrast T1 scans (`no/non/without/wo/ohne`) as native T1.
  - **CALMaR**: Threshold uploaded and atlas-grid lesion masks at >= 0.5 for [0, 1] maps and at >= 50 / >= 127.5 for 0–100 / 0–255 probability maps (ignoring NaN and spline ringing), surfacing threshold warnings in status, the report view, HTML export, and technical log, and refuse empty or non-overlapping masks before review confirmation or reporting.

- c35b57d: Explain damaged or oversized gzip inputs and handle rotated PNG images. BISON and CALMaR load the shared reader in their denoising and report workers. Page drops in registration workflows now replace scans without filling optional fields. Region statistics skip missing intensities, and saved warnings omit filenames even when the message was cut short.
- 1638b6c: Fix immediate post-load visibility, workspace entry, and UX bugs across 20 neuro webapps from the catalog-wide audit:

  - **DICOM & BIDS:** open `dicompare` directly into `/workspace` (preserving handoff hashes and showing idle status notes); display discovered DICOM series immediately on load and auto-render the first converted NIfTI after conversion in `reproin`; render an immediate BIDS inventory and 3-plane slice preview on dataset load in `fastprep`; await first-series conversion and display before resolving example `onLoad` in `dicomview`; gate `Download BIDS ZIP` with a clear readiness hint and show an interactive 3-plane MRI preview alongside `Series review` in `dcm2niix`.
  - **Registration, preprocessing & DWI:** disable `#robustFov` until both images load and stop toggling it from auto-launching registration in `edgereg`; probe `navigator.gpu?.requestAdapter()` asynchronously before enabling `#useGpu` in `fireants`; compute robust percentile display windows after processing in `n4` and `degibbs`; use a transparent `clipPlaneColor` for the 3D brain cutaway in `disconnectome`; clarify the non-WebGPU MindGrab masking notice and match the `"Mask + fit tensor"` prompt in `dwi2trx`.
  - **Lesion & segmentation:** disable `#runLesionPreparationButton` and `#runFullPipelineButton` while a pipeline run is active and update `footer#status` on example/input load in `calmar`; switch back from the `Report` tab to the MRI viewer on new scan loads and hide the overlay opacity slider while viewing `Report` in `openads`; clear stale `#location` coordinates on series/slice/axis switches in `medsam2`; await `show()` before marking imports ready in `brain-extraction`; start `Advanced settings` collapsed in `white-matter-lesions`.
  - **QC, qMRI & privacy:** clear stale `#location` text, remove numbered sidebar headings/subtitle, and wire `ProgressManager` elapsed timer and cancel control in `deface`; clear stale `#location` text and add a live 10 s review countdown hint that requires both 10 s inspection and user interaction before unlocking `#rateSave` in `browserqc`; update `footer#status` on example load, make `Start QSM` the sole primary sidebar action, and surface single-echo `Start T2* & R2*` errors visibly in `#statusText` in `qsmbly`; tighten sidebar field grouping so `Fit pRF model` fits above the fold at 1440×900 in `samsrf`.

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [cf29a26]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [efca98b]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [149b107]
- Updated dependencies [c35b57d]
- Updated dependencies [22f0496]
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
  - @neurodesk/calmar@0.13.20261230
  - @neurodesk/nii2tvx@0.4.20261230

## 0.13.20261219

### Minor Changes

- f8d8b3d: Add the Liu et al. (2023) 1 mm MNI152 arterial territories atlas (30 sided supra- and infratentorial territories, lateral ventricles zeroed) to CALMaR as a selectable direct-overlap atlas, with strict finite-affine upload validation, MNI160 registration field-of-view clipping disclosure in the report and QC view, consistent overlap voxel-cutoff handling across table and CSV export, and stale patient-space atlas QC projection cancellation on atlas switches.
- 781ac80: Head CT in the web app. The structural input now takes a non-contrast head CT as well as a T1: a CT is recognised by its Hounsfield units, shown and analysed through a 0 to 100 HU window, brain-extracted with skull and air trimmed by density, and segmented by a CT lesion model (the SynthStroke baseline fine-tuned on AISD; test Dice median 0.65 on AISD's 52 test scans). The CT model is for non-commercial research use only, and the app says so where a CT is chosen, in About, in the log and in the method summary. Two CT examples from the UCLH Stroke EIT Dataset (CC BY 4.0, face removed) join the input menu with the context that dataset publishes.
- Add Wave-4 MRI scanner console bindings (`scanner.json` + CLI `--report`) for `calmar`, `niimath`, `topofit`, and `vesselcharter`, and fix single-series `input.4d-dwi` scanner descriptors for `dwi2trx`, `hmc`, and `noddi` so all 32 scanner apps install cleanly in Philips PRIDE v0.3.1 and GE SIGNAWorks v0.2.1.

### Patch Changes

- 88508a2: Knowledge base moved to the snapshot the CALMaR notebook uses: KB repository snapshot 3de528c, exported from dde0e8d on 2026-11-05 (approved digest f417e0fcedb777bd; approved + drafts digest 8f31b590da5e004e). Approved findings are unchanged (247 from 53 papers); the drafts export gains two findings (605 from 156 papers). `sync_kb.py --committed` pins the exports as committed in the knowledge-base repository.
- 88508a2: Show which knowledge-base snapshot the app carries without generating a report: a line under the knowledge-base evidence choice gives its source commit, content digest and export date for the evidence selected, and About lists the approved export and links to its source commit.
- Updated dependencies [f8d8b3d]
- Updated dependencies [781ac80]
- Updated dependencies [88508a2]
- Updated dependencies
  - @neurodesk/calmar@0.13.20261219

## 0.12.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/calmar@0.12.20261124
  - @neurodesk/nii2tvx@0.3.20261124

## 0.12.20261119

### Patch Changes

- 3db69e4: `ViewerController` loads given `assertCurrent` now decode their `File` with `NVImage.loadFromFile` instead of an object URL. A partly loaded 4D image (`limitFrames4D`) that leaves the viewer and is added again can still load its remaining frames, and a superseded load no longer leaves an object URL or a pending fetch behind. A file NiiVue cannot decode is still logged with the reason. Loads without `assertCurrent` are unchanged.
- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/calmar@0.12.20261119
  - @neurodesk/nii2tvx@0.3.20261119

## 0.12.20261113

### Patch Changes

- 3ae3eb4: CALMaR preserves the drawing and Undo history of an open lesion-mask review when a superseded image, seed or viewer stack finishes loading. Superseded loads are decoded away from NiiVue and refused before insertion, so they cannot replace the review's image or drawing. Late failures also leave replacement inputs, layers and results untouched.

  `ViewerController.loadBaseVolume`, `loadOverlay` and `loadVolumeStack` accept `assertCurrent` for two-phase loading. The controller checks ownership immediately before synchronously inserting and recording decoded images, ending with `onCommit`. Each decode owns its object URL. Failed or superseded stacks release decoded members without waiting for pending members. `replaceStage` replaces an overlay during the commit. Calls without `assertCurrent` retain their previous behavior.

  Start over and Clear results release the viewer queue immediately, even when an older decode never settles. A partial clear reloads the retained input and preserves layer visibility. Repeated layer loads and threshold previews keep one tracked overlay per stage.

  An open mask review keeps its native image and grid. Registration QC, subject-atlas and blend controls stay disabled until review ends; prealignment is refused unless confirmation requests it. Deferred threshold previews resume when the review ends. A failed review releases its base lock and can be retried, including failures during seed preparation.

  Review preparation and confirmation now run through one ownership gate before every asynchronous continuation, including failure handlers. Replaced reviews cannot enable drawing tools, publish wand restrictions, launch preparation work, save an old drawing or open a review on a replacement subject. The same owner follows nested prealignment, segmentation, viewer preparation and worker commands. Replacing a review cancels its preparation worker and settles pending waits.

  Worker waits are released on preparation failure and cancellation, including before dispatch and during initialization. Commands recheck ownership after initialization, and initialization waits cannot borrow readiness from a replacement worker. Replacing unfinished review preparation releases its base and render locks immediately. Cleanup removes only its own waits and preserves a still-current shared worker. QC, layer, patient-atlas and automation preparation continuations keep their original owner through rendering.

  Checked viewer commits release uninserted decoded images and unused object URLs even when synchronous NiiVue insertion or configuration throws.

  Replacing unfinished review preparation also detaches its viewer queue, so a drawing decode that never settles cannot block a replacement review of the same subject.

  Cancellation releases unfinished review locks and prevents its late drawing from opening. Superseded result computations cannot publish after cancellation or overwrite replacement download progress, and late evidence metadata cannot undo a newer selection. Removed or unsuccessfully inserted checked viewer images are also released from NiiVue's URL map.

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/calmar@0.12.20261113
  - @neurodesk/nii2tvx@0.3.20261113
- c76c40c: CALMaR no longer applies a superseded structural image, lesion mask or uploaded manual mask: an import that is still being read or converted from DICOM is discarded when a newer file in the same input, an example or a full clear replaces it. An uploaded manual mask is also discarded when a new structural image, a blank mask or Clear results replaces it. A late viewer load is discarded as well: an older lesion overlay no longer lands above a newer one, a structural image or mask drawing that finishes loading after Clear is removed again, and a diffusion stand-in no longer cancels a structural image that is still being read. A failed DICOM conversion is logged once.

  Replacing the structural image or clearing the results now stops the analysis that was running on the previous image: the worker job is cancelled, a brain mask, lesion seed or registration that arrives afterwards is dropped, and the status bar returns to "Cancelled". A structural example that is cancelled while the viewer loads it is not kept, and neither is a structural image replaced by a file that could not be read. A viewer load that never finishes no longer blocks later loads after a clear or a new structural image. A replaced review or run is no longer logged as a failure.

  - @neurodesk/calmar@0.12.20261113

## 0.12.20261112

### Patch Changes

- 27c5e4f: CALMaR no longer attaches a superseded diffusion scan to the subject loaded after it: a DWI/TRACE, ADC or b0 import that is still being read or decoded is discarded when an example, a newer file in the same input or a new structural image replaces it. This holds for a cancelled acute example and for the user's own files.
- 6faab22: Serve NiiVue from CALMaR's own origin. The page loaded NiiVue from unpkg with a classic script tag, so one failed request to that host left the app without its viewer and startup stopped with `niivue is not defined`. The build now fetches the same pinned NiiVue 0.68.2 file, checks its SHA-256 and ships it with the app.
  - @neurodesk/calmar@0.12.20261112

## 0.12.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/calmar@0.12.20261111
  - @neurodesk/nii2tvx@0.3.20261111

## 0.12.20261110

### Minor Changes

- dd310c4: Fill the behavioural form from every example with what its dataset publishes for that case, linking the pinned source file.

  - Replace the SOOP acute example `sub-1`, which has no row in the dataset's participants table, with `sub-2`: age 78 (at the scan), male, NIHSS 17, with the admission diagnosis and aetiology in the notes.
  - Fill the ISLES 2022 acute example from the case's DWI and ADC sidecars: age 88 (at imaging), female.
  - Add a second chronic example from the Aphasia Recovery Cohort, `sub-M2001` ses-1076: age 38 at stroke, female, WAB-R Aphasia Quotient 87.1 at day 895. The two chronic entries are now labelled by participant.
  - Remove the alternating "Acute DWI + ADC — next case" entry. Each menu entry now names the scan it loads, so the participant and the behavioural context on screen are never ambiguous.

  Neither acute dataset publishes time since onset for individual cases, so that field stays blank for both. The new scans are checksum-pinned on the mirror with their sidecars, notices and provenance records, and the Aphasia Recovery Cohort is cited.

### Patch Changes

- @neurodesk/calmar@0.12.20261110

## 0.11.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/calmar@0.11.20261109
  - @neurodesk/nii2tvx@0.3.20261109

## 0.11.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/calmar@0.11.20261108
  - @neurodesk/nii2tvx@0.3.20261108

## 0.11.20261104

### Minor Changes

- Add checksum-pinned SOOP and ISLES 2022 DWI/ADC examples to CALMaR, preserving original release terms, attribution and provenance in the offline bundle. Add an acute-example choice that alternates cases after successful imports, while keeping each scan directly selectable. Clear prior subject results and demographic context when replacing inputs, and verify real segmentation and native-mask downloads for both datasets.

  Support optional example rotations in the shared selector. Loading messages identify the actual case, failed or cancelled imports retain the same next case, and replacing a catalogue resets its rotation.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/calmar@0.11.20261104
  - @neurodesk/nii2tvx@0.3.20261104

## 0.10.20261103

### Patch Changes

- Support complete structural and diffusion example bundles through the normal image inputs, clearing previous subject data and unknown demographics. Add a reproducible, checksummed preparation tool for paired public OpenADS DWI, ADC and b0 examples.
  - @neurodesk/calmar@0.10.20261103
- Run CI browser cases serially to avoid contention between ONNX inference and software WebGL. Wait for the asynchronous scan-and-mask viewer load before checking that the report is hidden; retain the mask voxel and rendered-image assertions.
  - @neurodesk/calmar@0.10.20261103
- Allow the full lasso and behavioural reporting browser workflow the same CI time budget as other drawing tests, retaining all drawing, confirmation, sorting, export and subject-reset assertions.
  - @neurodesk/calmar@0.10.20261103
- Prevent registration QC views from being exported as lesion screenshots, retaining an explicit omission warning in the report. Cancel KB downloads and tract scoring without publishing late results, and allow reporting to restart afterward. Run browser regression tests against the production shell to match deployed controls and layout.
  - @neurodesk/calmar@0.10.20261103

## 0.10.20261102

### Minor Changes

- Add a native magic-wand tool for lesion-mask review. Grow connected, similar-intensity voxels across slices with adjustable tolerance and a physical radius, or confine growth to one slice. Preserve existing edits, native Undo and explicit mask approval; clear hover previews and restore normal drawing/navigation on leaving the tool. Explain that intensity growth does not identify stroke-specific boundaries.

### Patch Changes

- Fix edited lesion masks flipping or changing orientation when downloaded or confirmed for reporting. Convert the viewer's RAS drawing back to native voxel order before writing scan geometry; reject a mismatched base image. Cover signed axis permutations and structural/diffusion input routes with asymmetric-mask regressions.
  - @neurodesk/calmar@0.10.20261102
- Populate the stroke example with source-verified demographics and WAB-R context, distinguish assessment day 705 from MRI day 284, and retain pinned source attribution in the report. Clear example context when loading another subject.
  - @neurodesk/calmar@0.10.20261102
- Add optional age at stroke, sex, time post-onset with units, and per-symptom descriptive severity to behavioural context and report exports. Preserve simple observed ratings and mark severity beside matching KB symptom evidence without reweighting findings.
  - @neurodesk/calmar@0.10.20261102
- Constrain magic wand growth to the native brain mask by default when available. Give behavioural information its own sidebar heading and mark KB evidence matching explicitly selected observed difficulties.
  - @neurodesk/calmar@0.10.20261102
- Fix magic-wand tolerance collapsing around dark, zero or negative lesion seeds. Use the image's robust contrast range for a brightness-independent interval and convert calibrated NIfTI bounds to the raw units used by native flood fill. Keep the native radius, connectivity, preview, Undo and review behavior through an opt-in shared adapter. Add browser comparisons against the old seed-relative rule, including signed and scaled images.
  - @neurodesk/calmar@0.10.20261102
- Move the sidebar's primary action from lesion segmentation to reporting once the mask is confirmed, leaving segmentation as a secondary action. Restore segmentation emphasis when review reopens or the subject changes, and emphasize reporting directly for supplied atlas-space lesion masks. Keep exactly one primary action using the shared button styles.
  - @neurodesk/calmar@0.10.20261102
- @neurodesk/calmar@0.10.20261102

## 0.9.20261102

### Minor Changes

- Add a filled freehand Lasso tool for slice-based lesion review, with native Undo and restoration of brush settings. Make overlap tables sortable by label, voxel count, lesion percentage and ROI coverage, preserving folded rows and printable headers. Add optional session-only behavioural observations and assessment results/dates to selectable report exports, clearing them when the subject changes and keeping them separate from lesion-based analysis.

### Patch Changes

- Host the commit-pinned JHU white-matter tractography atlas used by the KB mapping. Show direct tract overlap, lesion share and tract-ROI coverage in white-matter evidence even when ENIGMA disconnection is unavailable. Distinguish anatomical overlap from streamline disconnection, explain limited atlas coverage, and include JHU-mapped findings through the existing lesion-location evidence logic.
- Updated dependencies
  - @neurodesk/calmar@0.9.20261102
- @neurodesk/calmar@0.9.20261102

## 0.8.20261102

### Patch Changes

- Keep T1 lesion-segmentation windows inside the image instead of padding the prealigned scan to 256 cubed. Apply the same manifest-controlled correction in the browser and command line, preserve native-space mask review, and record the padding mode in command-line provenance. Add window-context regression tests and a checksummed nine-scan development comparison.
- Updated dependencies
  - @neurodesk/calmar@0.8.20261102
- Keep approved and draft KB snapshots current with an hourly, tested source sync on the fork. Record the exact source commit, invalidate changed exports by checksum, and refresh both snapshots from the latest KB revision.
  - @neurodesk/calmar@0.8.20261102

## 0.8.20261030

### Minor Changes

- c97bb7e: CALMaR Results view gains the knowledge-base report: cited literature findings for the regions the warped lesion damages (HarvardOxford and AAL label atlases through the aphasia knowledge base's curated atlas mapping; JHU and XTRACT when hosted), white-matter disconnection from the ENIGMA tractography atlas scored with nii2tvx, and the therapies whose evidence targets the implicated impairments. The evidence logic is a JavaScript port of the Python participant report, checked against fixtures the Python code writes.
- Make knowledge-base findings optional, fold method and region-level evidence, explain overlap denominators and normative connectivity with figures, expose finding directions and scan confirmation, and add combined Harvard–Oxford cortical/subcortical direct overlap with ROI coverage percentages.

### Patch Changes

- Separate lesion segmentation and mask acceptance from reporting, open scan confirmation in the live viewer with the confirmed mask loaded, remove the percentage tutorial, keep help beside headings through shared layout helpers, and right-align report tables with Damaged coverage labels.
  - @neurodesk/calmar@0.8.20261030
- Updated dependencies [c97bb7e]
- Updated dependencies
  - @neurodesk/calmar@0.8.20261030

## 0.7.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/calmar@0.7.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/calmar@0.7.20261103

## 0.7.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/calmar@0.7.20261031

## 0.7.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/calmar@0.7.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/calmar@0.7.20261027

## 0.7.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/calmar@0.7.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/calmar@0.7.20261024

## 0.7.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/calmar@0.7.20261022

## 0.7.20261020

### Patch Changes

- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/calmar@0.7.20261020
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/calmar@0.7.20261020

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/calmar@0.7.20261020

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [3329c39]

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/calmar@0.7.20261020

- Updated dependencies [d9718cd]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/calmar@0.7.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/calmar@0.7.20261020

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/calmar@0.7.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/calmar@0.7.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/calmar@0.7.20261020

- Updated dependencies
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/calmar@0.7.20261020
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/calmar@0.7.20261020
- Updated dependencies [14db080]

## 0.7.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]
  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/calmar@0.7.20261019

## 0.7.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/calmar@0.7.20261018

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/calmar@0.7.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [b67e4e9]

  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/calmar@0.7.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/calmar@0.7.20261018

- 45ae49a: Remove verified dead code from the unused-code report (#256): dicompare's unused technical-log helpers, QSMbly's duplicate `QsmEchoViewer` export and Deface's unused `@neurodesk/webapp-components` devDependency. The calmar and SCT task tests now import the modules they check by literal path.

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

- Updated dependencies [67a5a8f]

  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/calmar@0.7.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/calmar@0.7.20261018

## 0.7.20261017

### Minor Changes

- dd64cf6: Segment acute stroke lesions on diffusion data. With DWI/TRACE plus ADC or b0, Run analysis seeds the lesion with DeepISLES SEALS (the ISLES'22-winning nnU-Net, fold 0, 59.5 MB) instead of the T1 model; without ADC it is computed from the b0. Without a T1, the b0 or DWI/TRACE is used for brain extraction and registration. A new b0 input sits beside DWI/TRACE and ADC. The benchmark-only NVAUTO candidate is removed.

### Patch Changes

- Updated dependencies [dd64cf6]
  - @neurodesk/calmar@0.7.20261017

## 0.6.20261017

### Patch Changes

- cedc83a: Show a DWI/TRACE or ADC image in the viewer when it is loaded: as the base when nothing else is loaded, otherwise as a colour overlay on the T1 or lesion, so analysis overlays stay on the T1.

- b547d52: CALMaR shows its result tables in a Results view in the viewer instead of the sidebar, so the Lesion % and Map % columns are no longer cut off. The Results tab opens once an analysis finishes and stays disabled until there is an atlas overlap, during lesion-mask review and after Start over. The separate Analysis log is gone: every message now appears once, in full and with its level, in the technical log. Captions above shared data tables are styled as muted, left-aligned notes. Loading a new T1 or lesion mask, confirming a mask, re-warping the lesion or changing the atlas now clears the previous results and their downloads, and a calculation that finishes after such a change is discarded instead of shown.

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/calmar@0.6.20261017

## 0.6.20261016

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/calmar@0.6.20261016

- 311a3fa: Use the shared info icon, so help icons stay round on phones instead of stretching to the 44 px touch height, and keep the Run analysis icon inside the sidebar.

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/calmar@0.6.20261016

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/calmar@0.6.20261016

## 0.6.20261015

### Patch Changes

- dd65e6a: Visual refresh: Inter, neutral greys with the Neurodesk logo green for action,
  focus and selection only, a compact 48px app bar, sentence-case section titles
  and a quieter status bar. The example menu is now the input control: examples,
  then Choose files… and Choose folder…. The whole window, the viewer included,
  accepts dropped files; a drop mid-session replaces the inputs with Undo in the
  status bar. Before any input the status reads "Drag and drop files". MuscleMap
  drops its separate drop box and Add File(s) button.

  Page drops fill empty image slots in order while keeping DICOM series together.
  New selections supersede unfinished drop traversal, and registration apps load
  each dropped image in order. The shared drop handler also respects the different
  native input and file-field event contracts.
  Failed imports leave only successfully loaded slots occupied, and Undo can
  restore loaded examples.

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/calmar@0.6.20261015

## 0.6.20261014

### Patch Changes

- 498263f: Cite always opens the shared citation list, which ends with the Neurodesk
  paper; the app's own Citations dialog is removed. That dialog still named
  ADHD-200 as the connectivity source, which the development fMRI packs replaced.

- 850e642: Remove code that nothing calls, found by the unused-code report and checked by
  repository-wide reference searches. The shared preview module no longer carries
  a second NIfTI parser and writer; NiftiUtils remains the only one. Outputs and
  behaviour are unchanged.

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/calmar@0.6.20261014

## 0.6.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/calmar@0.6.20261012

## 0.6.20261010

### Minor Changes

- c6e4804: Add a portable CALMAR CPU command line that shares preparation and reviewed-lesion mapping with the browser. Include immutable offline models and both connectivity packs, explicit candidate review, strict grid guards, and independent browser/scientific archive validation.

### Patch Changes

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/calmar@0.6.20261010

- Reuse the shared NIfTI-1 reader in the CALMAR command line. Honour both byte orders and disable intercept scaling when the slope is zero; preserve source byte order in derived images.

  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/calmar@0.6.20261010

- Updated dependencies [c6e4804]

- Updated dependencies

  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/calmar@0.6.20261010

- Updated dependencies
  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/calmar@0.6.20261010

## 0.5.20261009

### Patch Changes

- 9a0f4ae: Make the DeepISLES DWI/ADC seed route runnable once its asset is validated: its helpers were declared inside the registration step and the affine reader was never imported, so the route would have stopped with a ReferenceError. Zero background voxels now stay zero under the nonzero z-score, as in MONAI's `NormalizeIntensity(nonzero=True)`. The atlas loader's fallback import of the bundled NIfTI parser now points at the file that exists.

- 501ea0c: Load every model, atlas, template and connectome from a fixed revision instead of `main`: `sbollmann/lnm-webapp-models` at commit `6fd71cdb`, the Schaefer400 2 mm atlas from CBIG commit `d1454a61` instead of a movable tag, and the Schaefer400 connectome index from `neurodeskorg/webapps` commit `4cc5b1a5`, a copy whose shard URLs are pinned to the same `lnm-webapp-models` commit. The bytes of every model, atlas and shard are unchanged.

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]
  - @neurodesk/webapp-components@0.12.0

## 0.5.20261007

### Patch Changes

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0

- 70f2770: Space the technical log's Copy and Clear buttons apart by grouping them in the shared `nd-console-actions` row; they had run together as "CopyClear". Remove the unused legacy `.console-clear` styles.

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2

## 0.5.20261004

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

## 0.5.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0

## 0.5.20260930

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

  - @neurodesk/webapp-components@0.7.0

## 0.5.20260928

### Patch Changes

- 93381e8: Remove the static bottom bar (version, privacy sentence, duplicate More Apps and GitHub links) from the six inference-workspace apps. The shared app bar already shows the version and links, and Privacy has its own dialog. The unused `.app-footer` and `.nd-app-footer` rules leave the shared stylesheets and the hosted theme.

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

## 0.4.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0

## 0.4.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5

## 0.4.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.

## 0.4.20260920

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

## 0.4.20260918

### Minor Changes

- Keep ONNX Runtime thread workers inside Calmar's isolation service-worker scope. This fixes SynthStrip hanging after normalization on GitHub Pages when shared runtime worker responses lack isolation headers.

## 0.3.20260918

### Patch Changes

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies

  - @neurodesk/webapp-components@0.4.0

  - @neurodesk/webapp-components@0.3.1

- Load only the structural T1 in the stroke example so Run analysis computes the lesion mask for review before network mapping.

- Updated dependencies

  - @neurodesk/webapp-components@0.4.1

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1

  - @neurodesk/webapp-components@0.4.1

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

- Add optional TopoFit mid-surface normals and flat cortical patches, matching OpenRecon's atlas eligibility, geodesic search, plane-fit criteria and local ribbon geometry. Export native-grid patch-and-normal QC, individual patch surfaces, paired geometry JSON, normals CSV and measurements; support hemisphere, radius, count, quality and native-grid ROI settings. Pin the fsaverage atlas on Hugging Face. Compare the geometry with OpenRecon on both full-resolution validation hemispheres.

  Keep anatomical surfaces in 3-Plane view and give registration sphere files the FreeSurfer parser extension for display. Remove the repeated sidebar warning and single-option contrast selector. Suppress consecutive duplicate technical-log messages across apps, including QSMbly and CALMaR, and report model-download progress when its percentage changes.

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

## 0.1.9

### Patch Changes

- Apply the shared design system and the registry-driven About and Cite dialogs. Every app now states that it is developed and hosted by the Neurodesk team, lists the packages under the hood, names the lightning.org ecosystem, and cites one paper per implemented method plus the Neurodesk platform paper. SynthSR, SYNcro, Deface, BrowserQC and NiiMath use the shared workspace vocabulary (compact sections, one scan picker, shared toolbar, status bar and dialogs).

- Updated dependencies
  - @neurodesk/webapp-components@0.1.3

## 0.1.8

### Patch Changes

- cd790d5: Finish shared imaging convergence by centralizing worker sessions, input handling, app-specific controllers, workspace styles, and runtime clients. Strengthen shell contracts and regression coverage.

## 0.1.7

### Patch Changes

- 5560336: Consolidate imaging workers, pipeline execution, viewer behavior, NIfTI serialization, runtime wrappers, shared styling, and hosted shell controls. Fix CALMaR analysis startup and layout, and remove horizontal overflow from Deface controls.

## 0.1.6

### Patch Changes

- 90762b0: Fix ONNX Runtime WASM URLs in composite-site builds so inference loads the shared runtime without duplicating the `/_runtime/` path.

## 0.1.5

### Patch Changes

- 46be48e: Add a persistent light and dark theme switch to the webapp catalog and every hosted or standalone webapp bundle.

## 0.1.4

### Patch Changes

- Standardize the Neurodesk app shell and add DNT/GPC-respecting page-view analytics with aggregate per-app usage statistics.

## 0.1.3

### Patch Changes

- Align the application interfaces with the Neurodesk design system and point app source links at the webapps monorepo.

## 0.1.2

### Patch Changes

- 4a4dd72: Apply the Neurodesk designer-guide theme to hosted and standalone webapp bundles.
