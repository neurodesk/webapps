# @neurodesk/mri2vid

## 0.6.20270101

## 0.6.20261230

### Patch Changes

- 0bc3260: Improve DICOM conversion, inspection, comparison and de-identification across challenging scanner exports:

  - Support Explicit VR Big Endian (`1.2.840.10008.1.2.2`) DICOM headers, numeric VRs and pixel decoding (including normalizing uncompressed 8-bit `OW` payloads before dcm2niix WASM conversion without mutating input files) in the shared DICOM reader, runtime client, DICOM View and dcm2niix.
  - Skip stray non-DICOM or non-MR secondary capture files in dcm2niix when valid MRI series are present, flag truncated DICOM headers as unreadable while keeping complete non-image DICOM objects (such as DICOMDIR/SR) as non-DICOM, warn on both the status bar and series row when input files cannot be read (reporting how many files converted), and surface missing or unequal slice spacing warnings and resampled `_Eq` companions in dcm2niix and DICOM View.
  - Escape unescaped control characters (such as ISO 2022 escape sequences) in dcm2niix JSON sidecars, decode Japanese, Korean, Chinese (including ISO 2022 IR 58) and Thai DICOM character sets in Study De-identify, and map WebAssembly decoder traps to a clear user-facing error message.
  - Keep standard anatomical scan-type suggestions in dcm2niix while avoiding accidental `t1`/`t2` matches on words like `REST1`/`TEST1` and excluding 4D runs from anatomical `T1w`/`T2w`/`FLAIR` export.
  - Accept rescaled int16-to-float32 defacing output (such as Philips MRI) in Study De-identify, export plain gantry-tilted CT `_Tilt` volumes while preserving base sidecar metadata when dcm2niix omits a `_Tilt` JSON and refusing interpolated `_Tilt_Eq`/`_Eq` volumes as unequal slice spacing, drop `_ROI` overlays, record omitted overlays and tilt-corrected volumes in the report, avoid false residual collisions when an institution field repeats the manufacturer or dcm2niix's `"None"` placeholder, and name the colliding standard field when a residual identifier blocks export.
  - Keep the BIDS `sub-`/`ses-` layout when "Anonymize" is enabled in ReproIn while rewriting `Unknown/` stems before `sub-`/`ses-` labels, replacing subject/session labels with typed or neutral labels across paths, tables, `IntendedFor`, text files and logs, stripping provenance identifiers (>= 4 chars) from free-text BIDS entity values with collision disambiguation and companion consistency (warning on shorter patient IDs instead of corrupting valid labels), clearing NIfTI header text fields and extensions, filtering scan sidecars through a strict technical allowlist, scrubbing `participants.tsv`, `scans.tsv` and internal provenance, redacting UIDs and input filenames from both normal and failure logs, noting that Study Description folder names are kept, reporting unreadable sidecars, and warning when no `sub-*` folder is produced.
  - Extract shared functional group metadata from Enhanced MR DICOMs in dicompare (both web worker and `@neurodesk/dicompare` CLI) so Siemens XA, Canon and Philips Enhanced acquisitions evaluate acquisition parameters instead of reporting them as missing.

- 83597e6: Clear legacy NIfTI-1 header fields during privacy export while preserving dim_info and voxel data. Allow DICOM header readers to probe unknown Implicit VR values for nested sequences. Add count-only file input records to browser automation and desktop verification so sensitive studies can omit filenames and per-file hashes.

## 0.6.20261124

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
  - @neurodesk/node-drivers@0.4.0

## 0.6.20261119

## 0.6.20261113

## 0.6.20261111

## 0.6.20261110

## 0.6.20261109

## 0.6.20261108

### Patch Changes

- 2fecf25: Label the orientations Axis 1, 2 and 3 instead of axial, coronal and sagittal. They are array-axis reslices, so the plane names were only right for sagittal acquisitions. The orientation keys, command line values and automation parameters are unchanged. Downloads are named by axis.

  Raise the video bitrate to 1 bit per pixel with a 2 Mbps floor (was 0.12 with a 1 Mbps floor). This reduces compression smoothing, most of all for upscaled frames.

  Add licence notices for the bundled NiiVue and its dependencies, and the MIT text for the muxers.

## 0.6.20261104

## 0.6.20261103

### Patch Changes

- Updated dependencies [71881c8]
  - @neurodesk/node-drivers@0.3.2

## 0.6.20261031

### Patch Changes

- d8ac48c: Convert DICOM with @niivue/dcm2niix 1.4.20261029 in every app and command line. The shared client is a thin layer over its `convert`, which pairs sidecars and gradients, times out and terminates its worker; bundler-less apps stage the same JPEG build (JPEG-LS and JPEG 2000) from npm instead of a committed 1.3 copy, and all apps share one WASM. A conversion that yields some images now keeps them; dcm2niix's last log line is reported when none are produced. Output names drop the `input_` prefix and never include the input folder, whose name can identify a patient.
- Updated dependencies [d8ac48c]
  - @neurodesk/node-drivers@0.3.1

## 0.6.20261027

## 0.6.20261024

### Minor Changes

- ba38bd9: Decode DICOM with dcm2niix (`@niivue/dcm2niix`) in the app and the command line. Compressed series (JPEG, JPEG-LS, JPEG 2000, RLE) now open, and Siemens mosaics are split by dcm2niix. Videos from DICOM that already worked are unchanged: dcm2niix's volume is laid back out in `MRI2vid.py`'s order, and the parity goldens still match bit for bit.
- ef05562: Rename dicom2vid to MRI2VID: the app now lives at `/mri2vid/`, the package is `@neurodesk/mri2vid` and the command line is `mri2vid`. Old `/dicom2vid/` links redirect to the new address.

### Patch Changes

- Updated dependencies [5b5ff35]
  - @neurodesk/node-drivers@0.3.0

## 0.5.20261024

## 0.5.20261022

## 0.5.20261020

### Patch Changes

- 14db080: DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

  A multiframe DICOM whose frames lie in different planes, such as a scanner's MPR head
  scout, which dcm2niix refuses, now shows each frame as its own correctly placed slice
  instead of failing with exit code 2. `readDicomFrames` in `@neurodesk/dicom2vid` reads a
  file's frames with their own position, orientation and pixel spacing.

  Dropping files or a folder on the image now opens them. FreeBrowse draws NiiVue inside a
  shadow root, so the page drop never saw the canvas and NiiVue swallowed the drop; the page
  drop now reads the event's composed path. It also no longer routes files to the
  automation contract's hidden input.

  DICOM View opens series in the ACS layout, without the 3D render, with FreeBrowse's
  panel closed.

- DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

  A multiframe DICOM whose frames lie in different planes, such as a scanner's MPR head
  scout, which dcm2niix refuses, now shows each frame as its own correctly placed slice
  instead of failing with exit code 2. `readDicomFrames` in `@neurodesk/dicom2vid` reads a
  file's frames with their own position, orientation and pixel spacing.

  Dropping files or a folder on the image now opens them. FreeBrowse draws NiiVue inside a
  shadow root, so the page drop never saw the canvas and NiiVue swallowed the drop; the page
  drop now reads the event's composed path. It also no longer routes files to the
  automation contract's hidden input.

  DICOM View opens series in the ACS layout, without the 3D render, with FreeBrowse's
  panel closed.

## 0.5.20261019

## 0.5.20261018

### Patch Changes

- 67a5a8f: Read a whole DICOM header with `parseDicomHeader` (async): the file meta group and every element before the pixel data, nested sequence items included, for any little-endian transfer syntax. A Deflated Explicit VR Little Endian dataset is inflated first. `headerBytes` gives the file offset of the pixel data: Pixel Data, Float Pixel Data or Double Float Pixel Data, whichever comes first at the top level. Implicit VR elements can take their VR from a dictionary the caller supplies. Attribute tags (AT) now decode to numbers.

  A file without the 128-byte preamble that opens on its file meta group is now read in the transfer syntax that group names, by `parseDicom` too, instead of as Explicit VR Little Endian. A file with neither is read as Implicit or Explicit VR by its first element, the same way in both readers.

  A prefix cut inside the header of an Explicit VR long-VR element (OB, OW, SQ, UN, UT and the like) now ends the parse as truncated instead of throwing a RangeError.

## 0.5.20261017

## 0.5.20261016

## 0.5.20261015

### Minor Changes

- bf4a4ae: Add the `dicom2vid` command line for Linux x64, Windows x64 and macOS on Apple
  silicon. It reads NIfTI, MGZ and DICOM folders with the app's readers and
  series selection, renders the app's frames and encodes them with libvpx VP9,
  so its WebM matches the app's video in frame count, size, timing and key
  frames. The app's pipeline moved into the shared `@neurodesk/dicom2vid`
  package; its videos are byte-identical to before. The example volume now
  carries its SHA-256 pin.

### Patch Changes

- 744ecdf: Preserve distinct DICOM records with identical file names. Verify browser MP4 frame content and download checksummed video references from pinned Hugging Face URLs.
