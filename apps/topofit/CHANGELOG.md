# topofit

## 0.18.20270101

### Patch Changes

- 47afc0c: Update the model exporter to PyTorch 2.13.0 and ONNX 1.22.0. Reduce peak memory by disabling gradient recording during export and reusing the runtime output for error measurements. The published models and accuracy thresholds are unchanged.
- Updated dependencies [47afc0c]
  - @neurodesk/topofit@0.18.20270101

## 0.18.20261230

### Patch Changes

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
  - @neurodesk/topofit@0.18.20261230

## 0.18.20261219

### Minor Changes

- Add Wave-4 MRI scanner console bindings (`scanner.json` + CLI `--report`) for `calmar`, `niimath`, `topofit`, and `vesselcharter`, and fix single-series `input.4d-dwi` scanner descriptors for `dwi2trx`, `hmc`, and `noddi` so all 32 scanner apps install cleanly in Philips PRIDE v0.3.1 and GE SIGNAWorks v0.2.1.

### Patch Changes

- c9681fd: Upgrade TopoFit to `@niivue/niimath@1.4.20261114` and export printable binary STL surfaces through the fluent `Niimath` worker API instead of calling Emscripten `callMain` directly and round-tripping mz3 through `readMz3`/`writeStl`.
- Updated dependencies
  - @neurodesk/topofit@0.18.20261219

## 0.17.20261124

### Minor Changes

- 07006ac: A named search region can now be viewed two ways. View on a hemisphere's parcellation draws the mapped atlas on its mid-surface, the search region in its atlas colours, the other areas faded, found patches white, and turns the 3D view to face the region. A new output, `topofit_region_mask.nii`, holds the region filled between the white and pial surfaces on the source grid (unsigned 8-bit, left 1, right 2); View overlays it on the original image's slices. The app and the `topofit` command line write the same mask, automation returns it as the `region-mask` artifact, and `readAnnotation` reads a written parcellation back. Searches of the whole cortex or an ROI are byte-identical, manifest included. In a named-region search every earlier file is byte-identical except the processing manifest, which lists every output and so gains the mask's SHA-256 entry. QC, patch QC and region-mask volumes written for a NIfTI-2 scan now have valid NIfTI-1 headers on the scan's grid; until now their headers were NIfTI-2 bytes copied into a NIfTI-1 layout. Outputs for NIfTI-1 scans are unchanged.

### Patch Changes

- fbd3081: Resolve NIfTI-1 and NIfTI-2 world affines through one shared `resolveWorldAffine` function that applies `sform_code`/`qform_code` precedence, `qfac`, 180° quaternion normalization (`nifti_quatern_to_dmat44`), and `xyzt_units` millimetre scaling while refusing non-finite or singular affines. Align loaded NiiVue volumes onto that same millimetre grid without copying voxels so surfaces, QC overlays, region masks, and crosshair coordinates agree with the anatomy for qform-only NIfTI-2 scans and micrometre or metre scans in both formats, and guard viewer loads against stale completions after cancellation. NIfTI-1 millimetre outputs remain byte-identical.
- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [fbd3081]
- Updated dependencies [07006ac]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/topofit@0.17.20261124

## 0.16.20261119

### Minor Changes

- 61fbd59: The flat-patch search region can name a cortical area: a Wang et al. 2015 visual area (V1, V2, V3 to IPS5, SPL1 and FEF, the union of the visual areas, or a ventral or dorsal half), a Desikan-Killiany lobe or one of its 34 regions. The fsaverage label maps (`fsaverage-regions.bin`, pinned in `cortex-regions.manifest.json`) are carried to the subject through the registration spheres by the same nearest-vertex lookup as the cortex mask, and are downloaded only when a named region is chosen. Every patch vertex lies in the region; the analysis records the region and atlas, the manifest records the asset's SHA-256, and each searched hemisphere gets the mapped parcellation as a FreeSurfer annotation (`lh.wang2015.annot`). Automation takes the region as `patchRegion`. Searches of the whole cortex or an ROI give the same files as before.

### Patch Changes

- Updated dependencies [3db69e4]
- Updated dependencies [61fbd59]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/topofit@0.16.20261119
  - @neurodesk/runtime-support@0.9.27

## 0.15.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/topofit@0.15.20261113

## 0.15.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/runtime-support@0.9.25
  - @neurodesk/topofit@0.15.20261111

## 0.15.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/runtime-support@0.9.24
  - @neurodesk/topofit@0.15.20261109

## 0.15.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/runtime-support@0.9.23
  - @neurodesk/topofit@0.15.20261108

## 0.15.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/runtime-support@0.9.22
  - @neurodesk/topofit@0.15.20261104

## 0.15.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/runtime-support@0.9.21
  - @neurodesk/topofit@0.15.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/runtime-support@0.9.20
  - @neurodesk/topofit@0.15.20261103

## 0.15.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/topofit@0.15.20261031

## 0.15.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/runtime-support@0.9.18
  - @neurodesk/topofit@0.15.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/runtime-support@0.9.17
  - @neurodesk/topofit@0.15.20261027

## 0.15.20261025

### Patch Changes

- Updated dependencies [74b9c63]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/topofit@0.15.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/topofit@0.15.20261025

## 0.15.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/runtime-support@0.9.9
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/runtime-support@0.9.14
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/runtime-support@0.9.13
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/topofit@0.15.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/topofit@0.15.20261024

## 0.15.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0
  - @neurodesk/runtime-support@0.9.8
  - @neurodesk/topofit@0.15.20261022

## 0.15.20261020

### Patch Changes

- The FreeBrowse viewer's eye button now hides a volume through NiiVue's own `visible` flag, which NiiVue draws from 1.0.0-rc.24, instead of a shim that set the volume's opacity to 0. A hidden volume keeps its opacity, so the Opacity slider shows the real value while it is hidden. Spinal Cord Toolbox's Results eye buttons hide a stage the same way, keeping its opacity, so either eye can show what the other hid, in the main viewer and in Compare. TopoFit's 3D anatomy clip and its patch QC result follow the flag: hiding the QC volume with FreeBrowse's eye clears its measurements as before.
- Updated dependencies
  - @neurodesk/runtime-support@0.9.7
  - @neurodesk/topofit@0.15.20261020
- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/topofit@0.15.20261020
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/topofit@0.15.20261020

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/topofit@0.15.20261020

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
  - @neurodesk/topofit@0.15.20261020

- Updated dependencies [d1fa022]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/topofit@0.15.20261020

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.9.4
  - @neurodesk/topofit@0.15.20261020

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/topofit@0.15.20261020

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0
  - @neurodesk/runtime-support@0.8.1
  - @neurodesk/topofit@0.15.20261020

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0
  - @neurodesk/runtime-support@0.8.2
  - @neurodesk/topofit@0.15.20261020

- Updated dependencies
  - @neurodesk/runtime-support@0.9.5
  - @neurodesk/webapp-components@0.17.1
  - @neurodesk/topofit@0.15.20261020
- Updated dependencies [4b40da1]

- NiiVue moves to 1.0.0-rc.26 in Brain Extraction, Carotid Flow, SYNcro, SynthSeg, White Matter Lesions, and, through the shared FreeBrowse viewer, Spinal Cord Toolbox, DICOM View and TopoFit. From rc.25, NiiVue places a loaded drawing on the right voxels of a sagittal or otherwise permuted image (niivue/mono#251), so the mask editor no longer probes and reverses NiiVue's load on opening a mask. Opening a mask for editing now takes one load instead of up to five on such images. MuscleMap, SeedSeg and VesselBoost run NiiVue 0.68, which already loaded drawings correctly; they pick up the simpler editor.

  From rc.22 NiiVue renders with WebGL2 by default, so the five apps that pinned rc.11 or rc.14 draw their viewer with WebGL2 even where WebGPU is available; segmentation and other processing keep their own WebGPU backends.

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
  - @neurodesk/runtime-support@0.9.6
  - @neurodesk/topofit@0.15.20261020
- Updated dependencies [14db080]

## 0.15.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3
  - @neurodesk/runtime-support@0.9.3
  - @neurodesk/topofit@0.15.20261019

- Updated dependencies [da2584b]
  - @neurodesk/runtime-support@0.9.2
  - @neurodesk/topofit@0.15.20261019

## 0.15.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2
  - @neurodesk/runtime-support@0.9.1
  - @neurodesk/topofit@0.15.20261018

- Updated dependencies

- Updated dependencies [46935f7]

  - @neurodesk/runtime-support@0.9.0
  - @neurodesk/webapp-components@0.16.1
  - @neurodesk/topofit@0.15.20261018

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [a07f659]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0
  - @neurodesk/runtime-support@0.8.0

- Updated dependencies [b67e4e9]

  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/topofit@0.15.20261018

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0
  - @neurodesk/runtime-support@0.7.1
  - @neurodesk/topofit@0.15.20261018

- b8b37d6: DICOM View shows the selected series in FreeBrowse instead of a bare NiiVue canvas. Its Volumes panel sets the contrast range (window and level), opacity and colormap, and its header switches between axial, coronal, sagittal, 3D and multiplanar layouts and between contrast and pan for right-drag. The panel starts open where it leaves the image uncovered and closed on narrow screens. The Image, Header and Protocol tabs above the viewer replace the 3-Plane, Axial, Coronal and Sagittal tabs. The image is listed under its download name, which carries no study date.

  The shared FreeBrowse viewer now runs FreeBrowse's development build (commit eae80a127f, vendored because it is not on npm) on NiiVue 1.0.0-rc.17. Wand fills in the Drawing panel can be undone. A volume's name in the Volumes and Surfaces panels is a button that Enter or Space selects, and the contrast, opacity and frame sliders are named for assistive technology. The eye button still hides a volume through its opacity, and now restores the opacity it had, until NiiVue releases volume visibility (niivue/mono#224).

- Updated dependencies [67a5a8f]

- Updated dependencies [b8b37d6]

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/topofit@0.15.20261018

- Updated dependencies [67a5a8f]

  - @neurodesk/runtime-support@0.7.0
  - @neurodesk/webapp-components@0.14.4
  - @neurodesk/topofit@0.15.20261018

- Updated dependencies [b67e4e9]
  - @neurodesk/runtime-support@0.7.2
  - @neurodesk/webapp-components@0.15.1
  - @neurodesk/topofit@0.15.20261018

## 0.15.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3
  - @neurodesk/runtime-support@0.6.4
  - @neurodesk/topofit@0.15.20261017

## 0.15.20261016

### Patch Changes

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2
  - @neurodesk/runtime-support@0.6.3
  - @neurodesk/topofit@0.15.20261016

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/topofit@0.15.20261016

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1
  - @neurodesk/runtime-support@0.6.2
  - @neurodesk/topofit@0.15.20261016

## 0.15.20261015

### Patch Changes

- Updated dependencies [c74b26f]

  - @neurodesk/runtime-support@0.6.1
  - @neurodesk/topofit@0.15.20261015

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
  - @neurodesk/topofit@0.15.20261015

- Updated dependencies [dcc74e7]
  - @neurodesk/runtime-support@0.6.0
  - @neurodesk/webapp-components@0.14.0
  - @neurodesk/topofit@0.15.20261015

## 0.15.20261014

### Patch Changes

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/runtime-support@0.5.0
  - @neurodesk/webapp-components@0.13.0
  - @neurodesk/topofit@0.15.20261014

## 0.15.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3
  - @neurodesk/runtime-support@0.4.3
  - @neurodesk/topofit@0.15.20261012

## 0.15.20261010

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/topofit@0.15.20261010

  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/topofit@0.15.20261010

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2
  - @neurodesk/runtime-support@0.4.2
  - @neurodesk/topofit@0.15.20261010

- Updated dependencies
  - @neurodesk/runtime-support@0.4.1
  - @neurodesk/webapp-components@0.12.1
  - @neurodesk/topofit@0.15.20261010

## 0.15.20261009

### Minor Changes

- 66bf9e9: Add the `brain2print` command line: `brain2print IMAGE OUTPUT_DIR` runs the web app's create-mesh operation in Node, with MindGrab on the CPU and the same niimath WebAssembly, and writes the web app's three downloads under the same names. Its options are the app's automation parameters: `--model`, `--backend` (the command line always runs on the CPU), `--simplify`, `--smooth`, `--[no-]largest-only` and `--[no-]fill-bubbles`. Portable archives for Linux x64 and Windows x64 and a signed macOS installer run offline. Their release check runs the app's pinned example, the template of the app's CPU e2e test and the right- and left-handed test fixtures, and requires every file to match the web pipeline's output in Chromium byte for byte; the app's CPU e2e test is held to the same pins.

  The app's pipeline moves into `@neurodesk/brain2print`, which the app and the command line share. The app now gives MindGrab NIfTI files as stored rather than as NiiVue rewrites them, and uses MindGrab 0.1.20260925. Breaking for `@neurodesk/topofit`: `readMz3`, `writeMz3` and `writeStl` are no longer exported from `@neurodesk/topofit/results`; import them from `@neurodesk/webapp-components/file-io/mesh`. The package is not published to npm and no workspace consumer imports them from TopoFit any more.

### Patch Changes

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]

- Updated dependencies [64ffefa]
  - @neurodesk/topofit@0.15.20261009
  - @neurodesk/webapp-components@0.12.0
  - @neurodesk/runtime-support@0.3.0

## 0.14.20261007

### Minor Changes

- f470c7b: Reconstruct cortical surfaces about twice as fast with byte-identical results: 73 s instead of 153 s on the validation scan. ONNX Runtime uses a fixed two threads, the conformer and intensity quantiles do the same arithmetic with less work, and both hemispheres reconstruct at once. Parallel hemispheres need about 3 GB more memory; an Advanced setting runs one hemisphere at a time, and TopoFit switches to it after a failed or crashed parallel run. Mesh models download once per run. The parity gate now also requires every output to match the pinned production bytes.

### Patch Changes

- 273fab7: Make the deployed app cross-origin isolated through the shared service-worker fallback, as the other threaded apps are. GitHub Pages cannot send isolation headers, so TopoFit had always run ONNX Runtime on one thread there; it now gets the two-thread speedup. The processing manifest reports one thread when a browser cannot isolate the page.

- Updated dependencies [f470c7b]

- Updated dependencies [22aa4bf]
  - @neurodesk/topofit@0.14.20261007
  - @neurodesk/webapp-components@0.11.1
  - @neurodesk/runtime-support@0.2.1

## 0.13.20261007

### Minor Changes

- 6be20aa: Add the `topofit` command line: CPU reconstruction with ONNX Runtime Node, offline model installation with SHA-256 checks on every load, portable Linux x64 and Windows x64 archives, and a Developer ID signed, notarized macOS arm64 installer package that installs `/usr/local/bin/topofit`. Each bundles Node and the T1-weighted models, and each must match the OpenRecon end-to-end reference before release. SYNcro's portable archives are now built by the shared `exes/node-cli` packager; their contents and behaviour are unchanged apart from the launcher binary.

### Patch Changes

- SpinalCordToolbox now uses the FreeBrowse viewer (NiiVue 1.0) that TopoFit uses, through one shared mount helper in `@neurodesk/runtime-support/freebrowse-viewer`. Zoom and pan work in 2D and 3D with the wheel, right-drag and two-finger pinch, and a reset restores the view. FreeBrowse supplies layout, intensity window, opacity, colormap and image download, so SCT's duplicate toolbar controls are gone; the viewer is served from the app, not a CDN.

  The log below the viewer can be enlarged by dragging its top edge or from the keyboard, and keeps an Analysis log (tasks, parameters, result summaries, warnings) apart from the Technical log. The shared `nd-console` gained `resizable` and `channels`.

  Compare shows up to four loaded images side by side with linked layout, zoom, pan and crosshair (matched in scanner millimetres), which can be unlinked for unregistered follow-up scans. Each image keeps its own results, edits and analysis inputs when you switch between them.

  The shared mask editor now edits results on the FreeBrowse viewer; edited files are named `_edited` and the approximate browser lesion metrics are withdrawn when a mask they used is edited. The vertebral-labeling port and its PAM50 templates are removed; TotalSpineSeg provides disc labels. The SCT app is prepared for the MS lesion model (`lesion_ms`), which stays unavailable until the converted model is hosted.

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0
  - @neurodesk/runtime-support@0.2.0
  - @neurodesk/topofit@0.13.20261007

- Updated dependencies [70f2770]

- Updated dependencies [6be20aa]

  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/topofit@0.13.20261007

- Updated dependencies [6be20aa]
  - @neurodesk/webapp-components@0.10.2
  - @neurodesk/topofit@0.13.20261007

## 0.12.20261005

### Patch Changes

- Load every output surface into FreeBrowse when results arrive. Keep surfaces loaded and preserve their visibility when selecting other surfaces or QC images, so FreeBrowse can control visibility.
  - @neurodesk/topofit@0.12.20261005

## 0.12.20261004

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1
  - @neurodesk/topofit@0.12.20261004

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0
  - @neurodesk/topofit@0.12.20261004

- Restore upstream-compatible cubic preprocessing for cortical reconstruction. Preserve oblique rotation and shear, bypass identity 1 mm grids, and require passing numerical evidence when activating model releases. The production comparison improves mean anatomical vertex distance from 0.795–1.564 mm to 0.046–0.068 mm, below the 0.25 mm gate.

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/topofit@0.12.20261004

  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/topofit@0.12.20261004

- Updated dependencies [257192b]

  - @neurodesk/runtime-support@0.1.3
  - @neurodesk/topofit@0.12.20261004

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0
  - @neurodesk/topofit@0.12.20261004

## 0.12.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0
  - @neurodesk/topofit@0.12.20261003

## 0.12.20260930

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/topofit@0.12.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/topofit@0.12.20260930

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2
  - @neurodesk/topofit@0.12.20260930

  - @neurodesk/webapp-components@0.7.0
  - @neurodesk/topofit@0.12.20260930

## 0.12.20260928

### Patch Changes

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/topofit@0.12.20260928

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/topofit@0.12.20260928

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0
  - @neurodesk/topofit@0.12.20260928

  - @neurodesk/webapp-components@0.6.1
  - @neurodesk/topofit@0.12.20260928

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.11.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0
  - @neurodesk/topofit@0.11.20260928

## 0.11.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5
  - @neurodesk/topofit@0.11.20260924

## 0.11.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.
  - @neurodesk/topofit@0.11.20260923

## 0.11.20260920

### Minor Changes

- 4882b95: Preserve the selected viewer layout when viewing or toggling surfaces. Selecting a surface in ACS now shows its boundaries on the slices instead of switching to 3D.

  Record surface analysis measurements and the processing manifest in the technical log instead of offering them as downloadable results.

  Honor explicit anatomy visibility changes in FreeBrowse and retain that choice when selecting another surface.

  Add optional outward mid-surface normal arrows with physical spacing and length controls, following visible surfaces and using the same area-weighted normals as the CSV export.

### Patch Changes

- Updated dependencies [4882b95]
  - @neurodesk/topofit@0.11.20260920

## 0.10.20260920

### Minor Changes

- 4959500: Add an individual 3D View action for cortical surfaces, hide the MRI volume in surface scenes, and draw thin surface boundaries on the 2D slices. Keep visibility checkboxes for comparisons and STL export.

### Patch Changes

- Updated dependencies [4959500]
  - @neurodesk/webapp-components@0.4.4
  - @neurodesk/topofit@0.10.20260920

## 0.9.20260920

### Minor Changes

- Replace TopoFit's bare NiiVue viewer with FreeBrowse 2.5.0-next.1 and its matching NiiVue rc.13 event model. Keep mid-surface overlays, detected-patch RAS measurements, and STL exports synchronized with FreeBrowse's volume and surface controls. Add shared embedding styles for the existing application bar, theme, and phone layout.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.4.3
  - @neurodesk/topofit@0.9.20260920

## 0.8.20260920

### Minor Changes

- Add bilateral mid-surface viewing and FreeSurfer downloads, available without optional analysis. Show detected flat patches' mid-surface points and outward fitted-plane normals in scanner RAS, with full-precision copying and a CSV export. Include the center vertex index and coordinate definitions in the analysis metadata, preserve mid-surface hashes during reanalysis, and clear stale patch readouts when the scan or view changes.

### Patch Changes

- Keep Advanced settings and Surface analysis visible as fixed groups instead of collapsible sections.

- Updated dependencies
  - @neurodesk/topofit@0.8.20260920

## 0.7.20260920

### Patch Changes

- a213c53: Export cortical surfaces as printable STL from TopoFit: a dialog sets the triangle fraction to keep (10 to 100%, default 25) and Humphrey smoothing iterations (0 to 20, default 0), niimath simplifies and smooths each surface, and the app writes a binary STL per surface.

  STL export uses the shared busy and cancellation controls so replacement input cannot receive stale downloads.

- Updated dependencies [a213c53]

  - @neurodesk/topofit@0.7.20260920

- Style dialog inputs with the shared field controls and give them 44 px touch targets and 16 px text on phones. Verify TopoFit's STL settings at desktop and phone widths.

- efd8af3: Show the Example control before the file picker in every app, replace the registration apps' stale "Loading the default images" empty state, give FireANTs a CPU time budget and progress messages, ship BrowserQC's CPU MindGrab bundle with a longer segmentation budget, select CPU processing in SynthSR and brain extraction when no WebGPU adapter exists, start MuscleMap at 50 % overlap without WebGPU, and run VesselBoost's hosted example workflow in its browser tests.

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/topofit@0.7.20260920

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2
  - @neurodesk/topofit@0.7.20260920

## 0.7.20260919

### Patch Changes

- Restore full cortical surface overlays in the 3-Plane view. The September 14 flat-patch fix applied 1 mm slice clipping to every mesh; limit that clipping to flat patches and restore full overlays when switching back to cortical surfaces. Add browser pixel checks for all three slices and the patch-to-surface transition.
  - @neurodesk/topofit@0.7.20260919

## 0.7.20260918

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1
  - @neurodesk/webapp-components@0.4.1
  - @neurodesk/topofit@0.7.20260918

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.0
  - @neurodesk/topofit@0.7.20260918

## 0.7.20260917

### Patch Changes

- Place Reconstruct cortex above the surface analysis settings. Allow flat-patch radii from 2 mm and up to 50 patches per hemisphere. Document that patches are ranked by flatness, not area.

- Updated dependencies
  - @neurodesk/topofit@0.7.20260917

## 0.7.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0
  - @neurodesk/topofit@0.7.20260916

## 0.7.20260915

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/topofit@0.7.20260915

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/topofit@0.7.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/topofit@0.7.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2
  - @neurodesk/topofit@0.7.20260915

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0
  - @neurodesk/topofit@0.7.20260915

  - @neurodesk/webapp-components@0.2.1
  - @neurodesk/topofit@0.7.20260915

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.6.20260914

### Minor Changes

- Add a Run surface analysis action after cortex reconstruction. Retain the current scan's surface geometry and run normals or flat-patch analysis in a separate cancellable worker without repeating neural inference. Allow new patch settings and native-grid ROIs, replace prior analysis outputs and manifest metadata on success, and preserve reconstruction and existing outputs on cancellation or failure.

### Patch Changes

- Show selected flat patches as yellow, two-sided intersections in the three slice views. Preserve slice clipping so patches disappear when scrolling away from their location.

- Updated dependencies
  - @neurodesk/topofit@0.6.20260914

## 0.5.20260914

### Patch Changes

- Updated dependencies

  - @neurodesk/topofit@0.5.20260914

- 3cd773f: Greedy and EdgeReg show all three viewer panels on phones. TopoFit conforms axis-aligned and oblique scans through the pinned npm niimath WebAssembly worker. SYNcro now matches the native three-input workflow, offers four checksum-pinned tutorials, defaults to MindGrab and Greedy with SynthStrip and ANTs alternatives, uses niimath for lesion and masking operations, and switches one NiiVue viewer between images with automatic lesion overlays. SynthSR lets adapter limits govern its largest activation buffer, so validated 256×256×192 scans and larger volumes on capable GPUs are attempted while other shared U-Net callers retain their existing limit. Add the standalone ANTS registration demo.

- 4add8da: Let TopoFit users show multiple cortical meshes together and reveal them inside the 3D volume with an adjustable X-ray control.

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/topofit@0.5.20260914
  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2

- Updated dependencies [4add8da]

  - @neurodesk/topofit@0.5.20260914
  - @neurodesk/webapp-components@0.1.5
  - @neurodesk/runtime-support@0.1.2

### Minor Changes

- Remove registration spheres from the browser output list and label cortical patches by side and number, such as "Left flat patch 1". Clip meshes to the current slice so scrolling away from a patch does not project it onto unrelated anatomy. Remove the motion-clearance and prescription wording from the application, processing manifest and QC image header.

## 0.4.20260914

### Minor Changes

- Add optional TopoFit mid-surface normals and flat cortical patches, matching OpenRecon's atlas eligibility, geodesic search, plane-fit criteria and local ribbon geometry. Export native-grid patch-and-normal QC, individual patch surfaces, paired geometry JSON, normals CSV and measurements; support hemisphere, radius, count, quality and native-grid ROI settings. Pin the fsaverage atlas on Hugging Face. Compare the geometry with OpenRecon on both full-resolution validation hemispheres.

  Keep anatomical surfaces in 3-Plane view and give registration sphere files the FreeSurfer parser extension for display. Remove the repeated sidebar warning and single-option contrast selector. Suppress consecutive duplicate technical-log messages across apps, including QSMbly and CALMaR, and report model-download progress when its percentage changes.

### Patch Changes

- Updated dependencies
  - @neurodesk/topofit@0.4.20260914
  - @neurodesk/webapp-components@0.1.4

## 0.3.20260912

### Minor Changes

- Reject unsafe conform allocations and pin prepared-input and asset hashes in both parity modes.

### Patch Changes

- Updated dependencies
  - @neurodesk/topofit@0.3.20260912

## 0.2.20260912

### Minor Changes

- Match OpenRecon cubic conforming, pin deterministic browser inference, and add reproducibility hashes and repeat-run validation.

### Patch Changes

- Updated dependencies
  - @neurodesk/topofit@0.2.20260912

## 0.1.20260912

### Patch Changes

- Correct the TopoFit release-matrix toolchain declaration.

- Harden public release verification, limit the UI to the validated model, and correct interface and conforming details.

- Updated dependencies
  - @neurodesk/topofit@0.1.20260912

## 0.1.20260911

### Minor Changes

- Add local browser-based TopoFit cortical surface reconstruction with immutable ONNX assets and OpenRecon parity validation.

### Patch Changes

- Updated dependencies
  - @neurodesk/topofit@0.1.20260911
