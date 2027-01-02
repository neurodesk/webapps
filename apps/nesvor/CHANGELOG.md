# nesvor

## 0.4.20270101

### Patch Changes

- @neurodesk/nesvor@0.4.20270101

## 0.4.20261230

### Patch Changes

- e91d7b8: Disclose in the Privacy dialog that Google Analytics sets cookies to recognise returning browsers, and drop inaccurate "anonymous page views" wording.
- 3b74b63: - Show processor mode instead of a missing-GPU warning when connected to a compute server started with `--cpu`.
  - In Docker Standalone setup steps, pull the container image before checking the machine with `doctor`, and explain how to run NeSVoR without a GPU.
  - Remove compute-job and placeholder-result text from the PACS connection panel in Brain Extraction and Easy MP2RAGE.
  - Reject NeSVoR submissions that supply masks for only some stacks.
- 3384950: The compute server panel shows the GPU of the app's own tool. When the host NVIDIA driver is too old for the Histology to MRI container, its jobs ran on the CPU while the app still showed the GPU. An updated compute server now reports GPU availability per tool, and the app says when jobs run on the CPU. For Spinal Cord Toolbox, which uses no GPU, the panel says so.
- 813b07e: The compute server steps also work for a cloud machine: open port 8765 in the provider's firewall for your own address, and use the machine's public address, which the server often cannot print. The guide in the server archive names the certificate options before the server is started. The download step has a terminal command for a machine without a browser. The steps name the disk space an image needs, the NVIDIA driver Histology to MRI needs for its GPU, and the first minutes of a NeSVoR job without visible progress.
- 251730a: NeSVoR shows the reconstruction of a compute server started with `--cpu`, which has no `result.json`.
- 769d02d: Connect to your own `neurodesk-compute` server from the hosted apps. The isolation service worker re-sent the page's requests to the server, so the browser ignored the certificate you had accepted and never asked for local network access. The page now makes these requests itself.
- 4980af0: Make compute server set-up clear from the app to a working connection. Spinal Cord Toolbox gains server steps in its Standalone dialog, and the connection panel of every app that uses a server has a "Download and set up compute server" button that opens them. The steps for NeSVoR, Spinal Cord Toolbox and Histology to MRI cover a trusted certificate for clinical use, how to check the server's own certificate, the browser's local network permission, the pairing code the server prints after "pair code:", and how to keep results: closing the tab ends access to its jobs, and finished jobs are deleted after one hour by default. In the desktop suite they explain which servers and certificates it accepts. Cryo-EM says that its projects and Slurm jobs outlive the tab.

  NeSVoR calls the server option "Remote compute server" instead of "Remote NVIDIA GPU", keeps its Processing section open after connecting and warns when the server has no GPU; the copy of its page that a server hosts explains connecting and keeping results. Histology to MRI is listed with a compute server option, and its buttons now say "Run on compute server" and "Preprocess MRI on compute server". The PACS connection of Brain Extraction and Easy MP2RAGE no longer describes the server's processing tools or its GPU.

- 51f1cfc: Fix edge-case bugs across surface, tractography, vessel, fetal reconstruction and MRI-to-video apps:

  - **surfannotate**: Read FreeSurfer curv-format overlays (`.thickness`, `.sulc`, `.area`, `.curv`) in their original units without inversion or rescaling (using an inverted default greyscale colormap for `.curv`/`.sulc` so sulci stay dark) and keep finite ranges when NaN values appear; accept multi-map overlays (`.func.gii`, `.dscalar.nii` from both NiBabel and Workbench, multi-frame `.mgh`/`.curv`, FreeSurfer `glmin` NIfTI-1 overlays with >32,767 vertices, scaled NIfTI-2 overlays, and aligned 3D volumetric NIfTI overlays) using each file format's own declared dimensions while refusing mismatched meshes, unmatched CIFTI structures, and unsupported node-index/RGB GIfTI arrays; weld coincident vertices on STL surfaces with a typed-array hash table so ROI borders trace and close (note: sessions saved on an unwelded STL before this change cannot be reopened on the welded mesh); include hemisphere in surface topology keys and session checks (binding unnamed surfaces when a hemisphere-tagged session is imported and preserving reopened ROIs across adoption) so `fsaverage` left and right hemispheres stay separate while unnamed surfaces still share ROIs with a notice; and open FreeSurfer binary triangle surfaces that omit the optional volume-geometry footer.
  - **tractstudio**: Decode and export NiBabel/DIPY multi-value TRK scalar and property fields (`name\0N`) using the parsed slot layout without shifting column names, merging separate numbered scalars (`fa_0`, `fa_1`), or truncating 20-byte names; clear previous scalar summaries, along-tract charts and QC text and update the scalar selector before mounting a new tractogram; and preserve valid non-singular source reference voxel grids across TRX-to-TRK and TRK-to-TRX conversions without an MRI while synthesizing a bounding-box grid with a warning when no valid grid is available.
  - **vesselcharter** / **@neurodesk/vesselcharter**: Reject greyscale anatomical volumes when the default mask threshold (0) is untouched unless an explicit positive mask threshold is set, while accepting whole-number multi-label vessel masks (up to 32 distinct labels) with a notice that all positive labels were treated as one vessel mask.
  - **nesvor**: Classify skull-stripped stack names containing `masked` or `unmasked` as acquisition stacks rather than masks while continuing to recognise mask filenames.
  - **mri2vid**: Clear previous start and end slice bounds when switching to a different volume (while keeping the typed range when changing the 4D mosaic reduction on the same series) and keep any slice-range validation error visible.

- 1ba1091: NeSVoR warns before upload if the compute server could not start Apptainer, lacked temporary space or timed out during its startup check. You can retry after fixing the server. The compute server reports these warnings through the optional `startupWarning` field for paired clients. On a timeout, `doctor` now exits with status 1 if no tool is confirmed ready. Scripts using `doctor && serve` will stop before starting the server.

  Reopening a NeSVoR result now shows the isotropic resolution saved in its NIfTI header.

- 28864f9: NeSVoR no longer asks a compute server for the run record (`result.json`). NeSVoR 0.5.0 cannot write it, so every reconstruction on a GPU failed after its volume was written. The volume and the compute log remain; the log starts with the complete command line. The fix for GPU jobs is in the compute server, so update that too, but only after the app: older app versions, for example in an installed desktop suite, always fetch `result.json` and show an error with a newer server.
- 3384950: NeSVoR jobs with the default settings no longer run out of GPU memory at the end, when the volume is sampled. The compute server now tells NeSVoR to sample at most 8192 points at once, a quarter of what it took before. This is not a new setting and does not change the reconstruction. The fix is in the compute server, so update that.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [769d02d]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [0bc3260]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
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
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/nesvor@0.4.20261230

## 0.4.20261219

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- @neurodesk/nesvor@0.4.20261219

## 0.3.20261216

### Patch Changes

- Add a verified online example from the original publisher. Keep measured inputs separate from editable estimates and offline bundles.
  - @neurodesk/nesvor@0.3.20261216

## 0.3.20261215

### Patch Changes

- Use local files while a suitable, redistributable public example is unavailable. Keep simulated files in regression tests only.
  - @neurodesk/nesvor@0.3.20261215

## 0.3.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/nesvor@0.3.20261124

## 0.3.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/nesvor@0.3.20261119
  - @neurodesk/runtime-support@0.9.27

## 0.3.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/nesvor@0.3.20261113

## 0.3.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/nesvor@0.3.20261111
  - @neurodesk/runtime-support@0.9.25

## 0.3.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/nesvor@0.3.20261109
  - @neurodesk/runtime-support@0.9.24

## 0.3.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/nesvor@0.3.20261108
  - @neurodesk/runtime-support@0.9.23

## 0.3.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/nesvor@0.3.20261104
  - @neurodesk/runtime-support@0.9.22

## 0.3.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/nesvor@0.3.20261103
  - @neurodesk/runtime-support@0.9.21
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/nesvor@0.3.20261103
  - @neurodesk/runtime-support@0.9.20

## 0.3.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/nesvor@0.3.20261031

## 0.3.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/nesvor@0.3.20261027
  - @neurodesk/runtime-support@0.9.18
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/nesvor@0.3.20261027
  - @neurodesk/runtime-support@0.9.17

## 0.3.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/nesvor@0.3.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/nesvor@0.3.20261025

## 0.3.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.12
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.11
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.10
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.9
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.14
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.13
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.12
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.11
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/nesvor@0.3.20261024
  - @neurodesk/runtime-support@0.9.10

## 0.3.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/nesvor@0.3.20261022
  - @neurodesk/runtime-support@0.9.8

## 0.3.20261020

### Patch Changes

- Updated dependencies
  - @neurodesk/runtime-support@0.9.7
  - @neurodesk/nesvor@0.3.20261020
- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/nesvor@0.3.20261020
  - @neurodesk/runtime-support@0.8.2
- Updated dependencies [a36fde4]
- Updated dependencies
- Updated dependencies
  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/nesvor@0.3.20261020
  - @neurodesk/runtime-support@0.8.1
- Updated dependencies [ea2a6d2]
- Updated dependencies [3f1d770]
- Updated dependencies [14b8248]
- Updated dependencies [d9718cd]
- Updated dependencies [c1a4dda]
- Updated dependencies [1f4aecd]
- Updated dependencies [3329c39]
- Updated dependencies [46935f7]
- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0
  - @neurodesk/nesvor@0.3.20261020

- @neurodesk/nesvor@0.3.20261020

- Keep NeSVoR's exported application version synchronized with its dated package release instead of reporting 0.0.0.

  Remove the unused duplicate version field from White matter lesions.

  - @neurodesk/nesvor@0.3.20261020

- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/nesvor@0.3.20261020
  - @neurodesk/runtime-support@0.9.5

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/nesvor@0.3.20261020
  - @neurodesk/runtime-support@0.9.4

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [14b8248]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [1f4aecd]

- Updated dependencies [3329c39]

- Updated dependencies [46935f7]

- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/nesvor@0.3.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/nesvor@0.3.20261020
  - @neurodesk/runtime-support@0.9.4

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/nesvor@0.3.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/nesvor@0.3.20261020
  - @neurodesk/runtime-support@0.8.1

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/nesvor@0.3.20261020
  - @neurodesk/runtime-support@0.8.2

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/nesvor@0.3.20261020
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/nesvor@0.3.20261020
- Updated dependencies [14db080]

## 0.3.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/nesvor@0.3.20261019
  - @neurodesk/runtime-support@0.9.3

- Updated dependencies [da2584b]
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/nesvor@0.3.20261019

## 0.3.20261018

### Patch Changes

- Updated dependencies [b68209b]
  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/nesvor@0.3.20261018
- Updated dependencies [67a5a8f]
- Updated dependencies [b8b37d6]
- Updated dependencies [2ae93ae]
- Updated dependencies [ccb2970]
- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/nesvor@0.3.20261018

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/nesvor@0.3.20261018
  - @neurodesk/runtime-support@0.9.1

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/nesvor@0.3.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/nesvor@0.3.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/nesvor@0.3.20261018

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/nesvor@0.3.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/nesvor@0.3.20261018

## 0.3.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/nesvor@0.3.20261017
  - @neurodesk/runtime-support@0.6.4

## 0.3.20261016

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/nesvor@0.3.20261016
- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/nesvor@0.3.20261016
  - @neurodesk/runtime-support@0.6.2

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/nesvor@0.3.20261016

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/nesvor@0.3.20261016
  - @neurodesk/runtime-support@0.6.2

## 0.3.20261015

### Patch Changes

- Updated dependencies [c74b26f]
  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/nesvor@0.3.20261015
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

- Updated dependencies [0569da8]
- Updated dependencies [dd65e6a]
- Updated dependencies [dcc74e7]
  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/nesvor@0.3.20261015
- @neurodesk/nesvor@0.3.20261015

- Updated dependencies [c74b26f]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/nesvor@0.3.20261015

- dd65e6a: Visual refresh: Inter, neutral greys with the Neurodesk logo green for action,
  focus and selection only, a compact 48px app bar, sentence-case section titles
  and a quieter status bar. The example menu is now the input control: examples,
  then Choose files… and Choose folder…. The whole window, the viewer included,
  accepts dropped files; a drop mid-session replaces the inputs with Undo in the
  status bar. Before any input the status reads "Drag and drop files". MuscleMap
  drops its separate drop box and Add File(s) button.

- Updated dependencies [0569da8]

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]

  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/nesvor@0.3.20261015

- Updated dependencies [dcc74e7]

  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/nesvor@0.3.20261015

## 0.3.20261014

### Patch Changes

- Updated dependencies [27c9549]
- Updated dependencies [850e642]
- Updated dependencies [ad92e2f]

  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/nesvor@0.3.20261014

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/nesvor@0.3.20261014

## 0.3.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/nesvor@0.3.20261012
  - @neurodesk/runtime-support@0.4.3

## 0.3.20261010

### Patch Changes

- Remove FireANTs' unused scaffold configuration, NeSVoR's unused spacing formatter,
  and Zarro's unused backend availability and URL-switching helpers. Remove the
  obsolete shared UI parity test helper and register release-maintained version
  records as explicit Knip roots.
- Declare workspace dependencies without expanding SYNcro portable runtime installations. Mark dicompare type imports explicitly and separate the unchanged NeSVoR reference validator from worker orchestration to remove dependency cycles.
- Updated dependencies
  - @neurodesk/nesvor@0.3.20261010
- Updated dependencies
  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/nesvor@0.3.20261010
  - @neurodesk/runtime-support@0.4.2
- Updated dependencies

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/nesvor@0.3.20261010

- Remove FireANTs' unused scaffold configuration, NeSVoR's unused spacing formatter,
  and Zarro's unused backend availability and URL-switching helpers. Remove the
  obsolete shared UI parity test helper and register release-maintained version
  records as explicit Knip roots.

- Declare workspace dependencies without expanding SYNcro portable runtime installations. Mark dicompare type imports explicitly and separate the unchanged NeSVoR reference validator from worker orchestration to remove dependency cycles.

- Updated dependencies

  - @neurodesk/nesvor@0.3.20261010

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/nesvor@0.3.20261010
  - @neurodesk/runtime-support@0.4.2

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/nesvor@0.3.20261010

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/nesvor@0.3.20261010
  - @neurodesk/runtime-support@0.4.2

- Updated dependencies

  - @neurodesk/nesvor@0.3.20261010

- Updated dependencies
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/nesvor@0.3.20261010

## 0.3.20261009

### Patch Changes

- Updated dependencies [66bf9e9]
- Updated dependencies [501ea0c]
- Updated dependencies [64ffefa]

  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/nesvor@0.3.20261009

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [64ffefa]
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0
  - @neurodesk/nesvor@0.3.20261009

## 0.3.20261007

### Patch Changes

- Updated dependencies [22aa4bf]
  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
  - @neurodesk/nesvor@0.3.20261007
- Updated dependencies
  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/nesvor@0.3.20261007
- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/nesvor@0.3.20261007

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1
  - @neurodesk/nesvor@0.3.20261007

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/nesvor@0.3.20261007

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/nesvor@0.3.20261007

## 0.3.20261004

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/nesvor@0.3.20261004
- Updated dependencies [0204fe1]
- Updated dependencies [ec85a09]
  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/nesvor@0.3.20261004
- Updated dependencies [257192b]
  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/nesvor@0.3.20261004
- Updated dependencies

  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/nesvor@0.3.20261004

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/nesvor@0.3.20261004

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/nesvor@0.3.20261004

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/nesvor@0.3.20261004

  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/nesvor@0.3.20261004

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/nesvor@0.3.20261004

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/nesvor@0.3.20261004

## 0.3.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0
  - @neurodesk/nesvor@0.3.20261003

## 0.3.20260930

### Patch Changes

- Enable the shared cross-origin isolation fallback on static hosts such as GitHub Pages so N4 can use SharedArrayBuffer. Include NeSVoR in deployed isolation checks and verify its compute-server-first standalone download layout.

  - @neurodesk/nesvor@0.3.20260930

- Register stack loading and viewer inspection with the shared automation contract. Opening stacks replaces prior inputs and waits for the viewer; reconstruction remains an interactive operation.

  - @neurodesk/nesvor@0.3.20260930

- Updated dependencies
- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/nesvor@0.3.20260930

- Discover a same-host compute server only after remote processing is selected. Browser mode no longer requests a nonexistent API from the static website.

  - @neurodesk/nesvor@0.3.20260930

- Use a portable runtime cache when building NeSVoR outside the development workspace. Preserve ZARRo export progress and cancellation when volume loading completes after the export starts.

  - @neurodesk/nesvor@0.3.20260930

- Release the experimental NeSVoR browser and remote compute workflows. Package the required ONNX runtime with gzip compression and omit unused runtime variants. Include shared compute connection recovery, cancellation and Linux server setup instructions.
- Updated dependencies

  - @neurodesk/webapp-components@0.5.2
  - @neurodesk/nesvor@0.3.20260930

- Publish the experimental NeSVoR browser reconstruction with WebGPU brain masking, motion correction, N4 preprocessing, deformation and reconstruction, plus optional Linux NVIDIA remote compute. WebGPU is the default, progress is logged throughout processing, and acquisition thickness remains editable without a confirmation checkbox. Hardware GPU performance and full-acquisition CUDA parity remain unverified.

  - @neurodesk/nesvor@0.3.20260930

- Enable the shared cross-origin isolation fallback on static hosts such as GitHub Pages so N4 can use SharedArrayBuffer. Include NeSVoR in deployed isolation checks and verify its compute-server-first standalone download layout.

- Register stack loading and viewer inspection with the shared automation contract. Opening stacks replaces prior inputs and waits for the viewer; reconstruction remains an interactive operation.

- Discover a same-host compute server only after remote processing is selected. Browser mode no longer requests a nonexistent API from the static website.

- Use a portable runtime cache when building NeSVoR outside the development workspace. Preserve ZARRo export progress and cancellation when volume loading completes after the export starts.

- Release the experimental NeSVoR browser and remote compute workflows. Package the required ONNX runtime with gzip compression and omit unused runtime variants. Include shared compute connection recovery, cancellation and Linux server setup instructions.

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/nesvor@0.3.20260930

  - @neurodesk/webapp-components@0.5.2
  - @neurodesk/nesvor@0.3.20260930

## 0.3.20260924

### Patch Changes

- Run MONAIfbs brain masking through ONNX Runtime WebGPU while preserving the pinned model, eight augmentations and postprocessing. Report the masking backend and add GPU numerical and production worker verification.
- Updated dependencies

  - @neurodesk/nesvor@0.3.20260924

- Remove the mandatory slice-thickness confirmation. Allow reconstruction with inferred thicknesses, show a non-blocking spacing note, and retain editable values and numeric validation.

  - @neurodesk/nesvor@0.3.20260924

- Default to WebGPU, report measured training batch and preprocessing progress in the live and downloaded logs, and move detailed sidebar explanations into accessible help tooltips.
- Default to WebGPU, report measured training batch and preprocessing progress in the live and downloaded logs, and move detailed sidebar explanations into accessible help tooltips.

- Run MONAIfbs brain masking through ONNX Runtime WebGPU while preserving the pinned model, eight augmentations and postprocessing. Report the masking backend and add GPU numerical and production worker verification.

- Remove the mandatory slice-thickness confirmation. Allow reconstruction with inferred thicknesses, show a non-blocking spacing note, and retain editable values and numeric validation.

## 0.3.20260921

### Patch Changes

- Put compute-server installation first in the shared Standalone dialog for NeSVoR. Show Linux/NVIDIA prerequisites, archive extraction, doctor and container download commands, startup with the current webapp origin, and address/pairing instructions. Support verified preview downloads without presenting them as published releases.
- Updated dependencies

  - @neurodesk/webapp-components@0.5.1
  - @neurodesk/nesvor@0.3.20260921

- Implement browser MONAIfbs masking, ITK N4 bias correction and deformable reconstruction, including analytic Jacobian regularization and complete optimizer updates. Publish pinned model/runtime assets with attribution and integrity checks. Verify the combined objective against upstream PyTorch, fetal mask voxels against the original checkpoint, and N4 plus deformation through the production browser workflow. Add a hardware-only full-acquisition validation command. Full-budget performance and CUDA reconstruction parity remain unverified.
- Updated dependencies

  - @neurodesk/nesvor@0.3.20260921

- @neurodesk/nesvor@0.3.20260921

- Put compute-server installation first in the shared Standalone dialog for NeSVoR. Show Linux/NVIDIA prerequisites, archive extraction, doctor and container download commands, startup with the current webapp origin, and address/pairing instructions. Support verified preview downloads without presenting them as published releases.

- Implement browser MONAIfbs masking, ITK N4 bias correction and deformable reconstruction, including analytic Jacobian regularization and complete optimizer updates. Publish pinned model/runtime assets with attribution and integrity checks. Verify the combined objective against upstream PyTorch, fetal mask voxels against the original checkpoint, and N4 plus deformation through the production browser workflow. Add a hardware-only full-acquisition validation command. Full-budget performance and CUDA reconstruction parity remain unverified.

- Updated dependencies

  - @neurodesk/webapp-components@0.5.1
  - @neurodesk/nesvor@0.3.20260921

  - @neurodesk/nesvor@0.3.20260921

### Minor Changes

- Add experimental WebGPU reconstruction with upstream numerical fixtures, fitted-pose output masking, worker cancellation, and frozen SVoRT export and staging. Full acquisition validation remains outstanding.

## 0.2.20260921

### Minor Changes

- 94f7cac: Add the NeSVoR fetal slice-to-volume reconstruction app and the decoupled compute feature it needs. The app prepares stacks, thicknesses and protocol presets in the browser and sends the job to a `neurodesk-compute` server in the user's own network (`exes/compute-server`, Rust), which runs the pinned Neurodesk `nesvor` 0.5.0 container and streams progress back. The components package gains the remote compute client (`@neurodesk/webapp-components/compute`) and the `nd-compute-connection` sidebar panel; the desktop suite admits the origins listed in `NEURODESK_COMPUTE_ORIGINS`. The shared About statement is split into `builder` and a per-app overridable `execution` sentence.

  Fix paired job ownership, durable recovery and retention, content-checked idempotency, and cancellation that waits for runner termination. Keep credentials out of local storage, recover jobs after tab reload, import DICOM locally, and preserve examination identity during uploads, viewing and processing. Package the Linux backend with the production frontend and add a real CUDA validation command.

  Add an explicitly experimental browser CPU reference for small prealigned masked stacks, with per-case differentiable NeSVoR fitting, NIfTI output, provenance and worker cancellation. This is not the complete browser port: full SVoRT, WebGPU training, upstream numerical parity, and clinical-sized validation remain pending. Simulator tests do not establish scientific correctness.

### Patch Changes

- Updated dependencies [94f7cac]
  - @neurodesk/nesvor@0.2.20260921
  - @neurodesk/webapp-components@0.5.0
