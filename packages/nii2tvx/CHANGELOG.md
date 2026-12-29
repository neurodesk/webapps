# @neurodesk/nii2tvx

## 0.4.20261230

### Patch Changes

- efca98b: Harden lesion, tumour and ARIA reporting workflows against edge-case inputs:

  - **Brain Tumour Report**: Clear a previously loaded tumour mask whenever a new T1c scan replaces the current scan, even when voxel grids match; detect multi-label integer masks (including BraTS/GlioMODA and >16-label instance masks), require an explicit label selection (`--mask-labels` in CLI / `maskLabels` in automation), and refuse requested labels absent from the mask instead of silently returning 0 mL.
  - **Disconnectome (`@neurodesk/nii2tvx`)**: Ignore NaN background voxels, threshold non-binary [0, 1] spline/probabilistic lesion maps at > 0.5 with a visible warning and TSV header note, accept >16-label integer instance masks while refusing continuous anatomical scans and 4D files before downloading atlases, accept all standard NIfTI-1 scalar datatypes and big-endian headers, automatically reorient RAS-stored MNI152NLin6Asym masks to match the atlas grid, and pair two-file inputs by voxel content with a Swap button.
  - **ARIA Report**: Order longitudinal FLAIR and T2\*/SWI pairs chronologically from sidecar timestamps, ISO/14-digit dcm2niix dates, session numbers (leaving ambiguous 8-digit non-YYYYMMDD sessions unassigned), or visit/week/month tokens with multi-key fallthrough, prioritizing dates over ambiguous `pre`/`post` tokens and recording inferred ordering in exported reports; suppress false-positive Severe ARIA-E reports from oblique head-pitch reslicing and partial-FOV edges while preserving lesion sensitivity via full baseline FOV support, symmetric two-pass intensity matching, baseline-only local gradient edge normalization, and an explicit detection-limit caveat when ARIA-E is graded None.
  - **BLAST-CT**: Check that loaded scans are in Hounsfield units using a full min/max pass and coprime sampling stride (accepting thin-slice 512×512×391 scans and interior head crops, and accepting skull-stripped or clipped CTs without air with a warning when interior tissue median lies in the soft-tissue HU band) while refusing shifted (HU + 1024), 8-bit windowed, or MRI inputs.
  - **GlioMODA**: Recognize post-contrast T1 filename conventions (`T1_GD`, `T1_CE`, `T1+C`, `T1w_post`, `T1_w_contrast`, `ce-gad_T1w`) as T1c while keeping `ses-post`, `post_op`, and negated-contrast T1 scans (`no/non/without/wo/ohne`) as native T1.
  - **CALMaR**: Threshold uploaded and atlas-grid lesion masks at >= 0.5 for [0, 1] maps and at >= 50 / >= 127.5 for 0–100 / 0–255 probability maps (ignoring NaN and spline ringing), surfacing threshold warnings in status, the report view, HTML export, and technical log, and refuse empty or non-overlapping masks before review confirmation or reporting.

- 149b107: NODDI and tensor fitting now keep small variations in a diffusion shell together. Head motion correction rotates FSL directions independently of voxel size and keeps them at unit length.

  Easy MP2RAGE now recognizes floating-point UNI scans in the native tool and rejects unclear intensity ranges or invalid acquisition times before writing T1 maps.

  Greedy warns when it uses the qform instead of a conflicting sform. The native Disconnectome mask reader accepts more NIfTI types and both byte orders, ignores non-finite background and thresholds probability maps above 0.5.

- c35b57d: Explain damaged or oversized gzip inputs and handle rotated PNG images. BISON and CALMaR load the shared reader in their denoising and report workers. Page drops in registration workflows now replace scans without filling optional fields. Region statistics skip missing intensities, and saved warnings omit filenames even when the message was cut short.
- 22f0496: - Add app-level `LICENSE` and `NOTICE` files for `zarro`, `disconnectome` (including HCP1065 CC BY-SA 4.0 and WU-Minn HCP acknowledgment terms), `me-ica`, `dwicorrect`, and `fastprep`, and commit the accompanying GPL-3.0 text beside `apps/spinalcordtoolbox/vendor/sct/LICENSE`.
  - Automatically stage app, non-MIT workspace dependency, runtime npm dependency, and copyleft corresponding-source license/notice files into composite sites, desktop suites, and standalone release ZIPs, backed by automated license consistency contract tests.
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

## 0.3.20261124

## 0.3.20261119

## 0.3.20261113

## 0.3.20261111

## 0.3.20261109

## 0.3.20261108

## 0.3.20261104

## 0.3.20261103

## 0.3.20261031

## 0.3.20261027

## 0.3.20261025

## 0.3.20261024

## 0.3.20261022

## 0.3.20261020

## 0.3.20261019

## 0.3.20261018

## 0.3.20261017

## 0.3.20261016

## 0.3.20261015

## 0.3.20261014

## 0.3.20261012

## 0.3.20261010

## 0.3.20261009

## 0.3.20261007

### Minor Changes

- f075aab: Add the `disconnectome` command line. It scores a NIfTI lesion against the ENIGMA Symmetric or HCP1065 atlas with the app's WebAssembly query core and writes the app's TSV download byte for byte. Atlases come from the pinned manifest with SHA-256 checks on every load and an offline mode. A lesion off the MNI152 1 mm grid is refused with the app's SYNcro advice. Portable Linux x64, Windows x64 and macOS arm64 archives bundle a private Node runtime and both atlases. Each archive must reproduce the native `nii2tvx` table for every example lesion and atlas before release. The app now takes its table name and grid refusal from `@neurodesk/nii2tvx/disconnectome`.

## 0.2.20261004

## 0.2.20261003

## 0.2.20260930

## 0.2.20260928

## 0.1.20260928

## 0.1.20260924

## 0.1.20260923

### Patch Changes

- c8a0be2: New app: Disconnectome scores which white-matter bundles a lesion disconnects, intersecting the lesion with a population tractography atlas in WebAssembly and drawing the damaged bundles coloured by a viridis ramp over their damage. Two atlases are selectable, the 65-bundle ENIGMA Symmetric atlas by default and the 87-bundle HCP1065 atlas; each downloadable TSV is byte-identical to the nii2tvx command-line tool for that atlas.

- Convert DICOM anatomy through the shared importer and preserve the previous inputs when an example is cancelled. Complete the offline atlas inventory. Reject truncated tract files and invalid TCK headers, honor TCK data offsets, and report allocation failures without corrupting WebAssembly memory. Add native, browser, and offline regression checks.
