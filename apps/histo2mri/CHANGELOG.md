# histo2mri

## 0.2.20261230

### Patch Changes

- e91d7b8: Disclose in the Privacy dialog that Google Analytics sets cookies to recognise returning browsers, and drop inaccurate "anonymous page views" wording.
- 3b74b63: - Show processor mode instead of a missing-GPU warning when connected to a compute server started with `--cpu`.
  - In Docker Standalone setup steps, pull the container image before checking the machine with `doctor`, and explain how to run NeSVoR without a GPU.
  - Remove compute-job and placeholder-result text from the PACS connection panel in Brain Extraction and Easy MP2RAGE.
  - Reject NeSVoR submissions that supply masks for only some stacks.
- 3384950: The compute server panel shows the GPU of the app's own tool. When the host NVIDIA driver is too old for the Histology to MRI container, its jobs ran on the CPU while the app still showed the GPU. An updated compute server now reports GPU availability per tool, and the app says when jobs run on the CPU. For Spinal Cord Toolbox, which uses no GPU, the panel says so.
- 813b07e: The compute server steps also work for a cloud machine: open port 8765 in the provider's firewall for your own address, and use the machine's public address, which the server often cannot print. The guide in the server archive names the certificate options before the server is started. The download step has a terminal command for a machine without a browser. The steps name the disk space an image needs, the NVIDIA driver Histology to MRI needs for its GPU, and the first minutes of a NeSVoR job without visible progress.
- 769d02d: Connect to your own `neurodesk-compute` server from the hosted apps. The isolation service worker re-sent the page's requests to the server, so the browser ignored the certificate you had accepted and never asked for local network access. The page now makes these requests itself.
- 4980af0: Make compute server set-up clear from the app to a working connection. Spinal Cord Toolbox gains server steps in its Standalone dialog, and the connection panel of every app that uses a server has a "Download and set up compute server" button that opens them. The steps for NeSVoR, Spinal Cord Toolbox and Histology to MRI cover a trusted certificate for clinical use, how to check the server's own certificate, the browser's local network permission, the pairing code the server prints after "pair code:", and how to keep results: closing the tab ends access to its jobs, and finished jobs are deleted after one hour by default. In the desktop suite they explain which servers and certificates it accepts. Cryo-EM says that its projects and Slurm jobs outlive the tab.

  NeSVoR calls the server option "Remote compute server" instead of "Remote NVIDIA GPU", keeps its Processing section open after connecting and warns when the server has no GPU; the copy of its page that a server hosts explains connecting and keeping results. Histology to MRI is listed with a compute server option, and its buttons now say "Run on compute server" and "Preprocess MRI on compute server". The PACS connection of Brain Extraction and Easy MP2RAGE no longer describes the server's processing tools or its GPU.

- 7889509: - Run an independent `GET /api/v1/jobs/{id}` check alongside compute job event streams, enforce monotonic status and check-bounded progress across stream and snapshot updates, bound `cancel()` and error-body reads with timeouts/abort signals, isolate async callback failures, wake watchers on `cancel()`, and recover from brief interruptions (up to about two minutes) and server restarts for Slurm jobs (jobs running directly on the server computer are not resumed).
  - Coalesce `ConsoleOutput` auto-scrolling to one animation frame and avoid per-line `toLocaleTimeString` overhead so bursts of thousands of log lines do not freeze the page.
  - Distinguish lost contact, invalid pairing (401), deleted jobs (404), and unconfirmed cancellation in Cryo-EM, Spinal Cord Toolbox, and Histology to MRI so running or unconfirmed jobs are not misreported as failed or cancelled, and avoid repeating the step name in Cryo-EM's live progress status line.
- eff34e5: Fix edge-case bugs across Zarro, Cryo-EM, and Histology to MRI:

  - **Zarro**: Reorder non-C-contiguous Zarr views (Zarr v2 F-order and Zarr v3 transpose codecs) into canonical `[z, y, x]` order for both display and NIfTI export; map dimensions and transforms by declared NGFF axes (including NGFF 0.3 string axes, RFC-5 `coordinateSystems`, and transposed spatial orders such as `c,x,y,z`), falling back to the last three dimensions for unrecognised axis names and refusing stores with fewer than three spatial axes (`y,x`, `c,y,x`, `t,y,x`) or duplicate spatial axes; derive pyramid level spacing from level shape ratios for NGFF 0.1–0.3 stores lacking per-level scale transforms; and replace the `'Loading the volume…'` overlay with an actionable URL/CORS error message when a load fails.
  - **Cryo-EM**: Open dropped or picked local MRC/MRCS maps, micrographs, and stacks directly in the viewer with a status summary, even when no compute server is connected.
  - **Histology to MRI**: Warn before running when a section paired with its own tissue mask (without `--cleanslide`) has dark tissue on a bright background and offer to turn on `--cleanslide`; record and surface low-confidence registration notices (inlier count, sheet correlation, and engine plane warnings) next to the result, in the status bar, and in the exported run log while staying silent on ordinary registrations.

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 3771a99: - On the Histology to MRI page, **Compute server** now starts open so you can spot GPU execution without hunting for a closed section, and the server address is filled in automatically when the page is served at a compute server's origin root or carries its server marker (hosted sites and subpath `--www` pages without the marker are not probed).
  - On the Histology to MRI page, the example menu now keeps showing the loaded example's name after it finishes loading while still letting you choose it again to reload; clearing, replacing inputs, switching to BIDS, or running automation restores `"Choose an example…"`.
  - Late same-origin compute server auto-detection answers no longer overwrite a server address or pairing code you started typing, an active or finished connection, a restored saved address, or a removed panel.
- 7889509: Pin the CUDA 12 Histology to MRI container image (`vnmd/histo2mri_0.2.0:20261228`) and lower the compute server's minimum CUDA requirement for Histology to MRI from 13.0 to 12.0 so it can use NVIDIA GPUs of the Turing generation (2018) or newer with Linux driver 525.60.13 or newer (tested with 535; Blackwell cards such as the RTX 50 series need 570.26 or newer, and individual models may need a newer driver); older GPUs without compiled kernels in PyTorch are detected by a short GPU calculation in the probe and continue to fall back to the CPU. Update the Standalone setup text and protocol documentation to match.

  When a Histology to MRI compute-server job fails with an uncaught Python or PyTorch exception (such as a CUDA out-of-memory or ONNX Runtime error) and the exception line is among the last lines of the log, the server now includes it in the job's error message shown to the user instead of only reporting the exit status.

- e5bb8a1: Histology to MRI no longer ignores a file dropped while another one loads. The file is queued, and the status bar says so. If a file before it could not be read, that error stays visible afterwards. Undo now also takes out a file dropped into an empty field, Clear all withdraws Undo, and an example or MRI that is interrupted leaves nothing behind. Undo of a page drop stays available for as long as a load takes, also in apps whose file inputs stay open meanwhile (`data-queues`).
- 283ee6c: Histology to MRI highlights one run button at a time: **Run on compute server** while a server that offers histo2mri is connected, and **Run in browser** otherwise. When this browser cannot preprocess the raw MRI, one short line says why and what to do instead; the measurements and limits are in its info icon and the technical log.
- d408a43: Histology to MRI keeps the page responsive while reading tissue masks and explains what to check when few points match.

  MR-spectroscopy retries interrupted basis downloads on the command line and reports damaged or oversized basis sets in the browser. Spinal Cord Toolbox retries temporary download failures during validation. SynthSeg is less likely to mistake masked phase images or padded MRI scans for CT.

- 915a7cf: Report ignored and cancelled file drops in the status bar and technical log, and fix Histology to MRI drop/Undo leftovers:

  - **Shared drop handling (`@neurodesk/webapp-components`)**: Report dropped files or folders by name with the reason in `footer#status` (pinned through an active run without disturbing the progress bar, elapsed time, or cancel `×`) and the technical log when all inputs or the target field are disabled, when a pending folder drop is cancelled via `cancelPending: true`, or when an input becomes disabled during traversal. Also log unreadable drop errors to the technical console and notify apps via `nd-drop-error` / `nd-drop-ignored`.
  - **Histology to MRI (`histo2mri`)**: Route status messages through `ProgressManager`, preserve unreadable-viewer-drop errors and cancelled-folder notices across load and clear completions, withdraw Undo when a run starts, keep Undo visible during slow mask loads, restore an example's pixel size on Undo, deduplicate multi-field Undo so "Queued files removed" is logged once, and keep the example menu disabled while a cancelled example cleans up.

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
- Updated dependencies [dad41e6]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [283ee6c]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [d408a43]
- Updated dependencies [11013bd]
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
  - @neurodesk/histo2mri@0.2.20261230
  - @neurodesk/synthseg@0.12.20261230
  - @neurodesk/n4@0.8.20261230

## 0.2.20261219

### Minor Changes

- Replace Histology to MRI (`histo2mri`) with the curved-surface `histo2mri` (v0.2.0) and `cleanslide` (v0.2.0) registration pipeline:

  - New DOM-free Rust/WebAssembly engine (`@neurodesk/histo2mri`, `exes/histo2mri`) running full section preprocessing, patch matching, robust TPS, curved-sheet refinement, and version 5 transform grid export in Web Workers.
  - Section mounting setup, 3D NiiVue histology-on-MRI overlay, zoomed full-resolution MRI-on-histology viewer (`NVSlide`), sheet and full-resolution TIFF exports, ZIP export, and optional remote `neurodesk-compute` container execution.
  - Retire the previous Greedy-based implementation and its portable Node CLI builds under `histo2mri` (preserving historical releases), pointing Standalone to the `histo2mri` Neurodesk container and `neurodesk-compute`.
  - WebMCP `automation.json`: replace the previous `register` operation with `export-command` (breaking change for browser-agent callers expecting `register`).
  - Discover subjects and microscopy sections in a BIDS folder and register the selected raw or cleaned section.
  - Optionally preprocess a raw MRI in the browser using the histo2mri 0.2.0 recipe, with N4 in WebAssembly and SynthSeg 2.0 on WebGPU. The model downloads on demand and a size and WebGPU check points to local compute or the exported command when needed. Download the prepared MRI, brain mask, provenance and QC image from Output.
  - Shared imaging workspace styles: `.nd-field` columns and `.nd-file` drop-zone labels now wrap long values and file names instead of widening the sidebar.

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.
- Add portable standalone command-line packages (via `exes/node-cli`) for six microscopy apps:
  `lightsheet-atlas`, `calcium-imaging`, `neuromorph`, `stitching`, `microscope-qc`, and `histo2mri`,
  sharing each app's scientific core between the web application and CLI.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
- Updated dependencies [7ebdb11]
  - @neurodesk/synthseg@0.12.20261219
  - @neurodesk/n4@0.8.20261219
  - @neurodesk/histo2mri@0.2.20261219

## 0.1.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [01e85d7]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/greedy@0.10.20261124

## 0.1.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/greedy@0.9.20261119

## 0.1.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/greedy@0.9.20261113

## 0.1.20261111

### Minor Changes

- 3beb743: Add Histology to MRI, a browser app that registers 2D histology sections (RGB or greyscale TIFF, PNG or JPEG) to an MRI volume. The user gives the slice axis and an approximate slice; the app samples the MRI on that plane, chooses the section's orientation, registers it rigidly and affinely with Greedy's NMI metric, optionally searches the plane's offset and tilt, and finishes with a Greedy stationary-velocity warp, all in one worker per run. It downloads the section warped onto the MRI plane (RGBA NIfTI), the sections drawn into the MRI grid, and Greedy-compatible affine and warp files in world coordinates, and overlays the result on the MRI with adjustable opacity. On a synthetic test (an MRI slice deformed by a known affine and smooth warp and re-coloured as H&E) the mean landmark error falls from 7.5 mm (12.5 voxels of 0.6 mm) to 0.21 mm (0.35 voxels); on the AHEAD example it falls from 6.8 mm (11.3 voxels) to 1.8 mm (3.0 voxels) at six manual landmarks, where the plane search and warp did not reduce it (the affine alone gives 1.7 mm).

  `@neurodesk/webapp-components/file-io/tiff` gains `readTiffImage`, which reads one greyscale or colour image (RGB with alpha dropped, white-is-zero inverted, palette, YCbCr, CMYK and CIELab converted to RGB) and refuses stacks, channel stacks and over-budget images before decoding. The new `@neurodesk/webapp-components/file-io/raster-image` reads PNG and JPEG sizes from their headers (walking JPEG segments) and decodes them to RGBA without EXIF rotation.

  `@neurodesk/greedy`'s `registerAffineGreedy` and `registerRigidGreedy` take an optional `initial` matrix, and the package exports its single-threaded build as `@neurodesk/greedy/wasm-single` for bundled workers.

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/greedy@0.9.20261111

## 0.0.20261109

### Patch Changes

- Reject unflagged extra TIFF images and restore the previous viewer when MRI import fails or is cancelled.
