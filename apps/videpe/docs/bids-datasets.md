# BIDS datasets

This guide is for developers working on how VIDEPE loads a dropped [BIDS](https://bids.neuroimaging.io/) dataset. It explains when the selection screen opens, what it offers and pre-selects, and why.

## How it works

A dropped folder or zip is first read into plain files (`expandDroppedFiles`). `useFileIntake` then indexes them as a BIDS dataset (`indexBidsFiles`), from their paths only: no file is read.

```
 drop ──► expandDroppedFiles ──► indexBidsFiles ──► needsSelection?
                                                      │ no ──► load everything, as for any drop
                                                      │ yes ─► BidsSelectionDialog ──► Load ──► the picked files, as for any drop
```

The selection screen hands back a list of files, which goes through the same routing as a drop (`sortDroppedFiles`). It only decides which files load, not how.

### When the screen opens

Any drop opens the screen, BIDS or not, folder or loose files, when it holds:

- competing files: more than one recording, electrode file, inverse solution or montage, as only one of each can be loaded;
- a [scene](scenes.md) (`*.videpe.json`) and data;
- a folder or zip with more than 4 images, or more than 500 MB of images (`MAX_DIRECT_IMAGES`, `MAX_DIRECT_IMAGING_BYTES`). A DICOM series counts as one image. Images dropped or picked directly as files, not inside a folder or zip, don't count towards this limit.

A BIDS dataset also opens it when its structure offers a choice:

- more than one subject or session;
- files under `derivatives/` or `sourcedata/`.

Otherwise everything loads at once.

Only a drop with a `sub-*` folder counts as BIDS. In the screen, the files of any other drop are in one group, "All files", instead of per subject. Electrodes, inverse solution and montage are then matched to the recording by folder: files next to it come first, and files next to another recording are offered but not pre-selected.

### What the screen shows

One subject and session at a time. On the left the scenes (if any), and below them the subjects, each with its sessions. Picking a scene selects its files (see [scenes-development.md](scenes-development.md)). On the right that session's files:

- **Recording**: one at most, or None. Grouped in folders per source and datatype folder (e.g. `prep · derivatives · eeg`, `raw · ieeg`); only the folder of the selected recording starts open.
- **Companions** of the chosen recording: electrodes, inverse solution and montage, each a dropdown with None. Only files of the recording's subject, session and datatype folder are offered.
- **Imaging**: a checkbox per image, in the same kind of folders, each with a checkbox that selects or deselects all its images. They start closed, except those with a scene's images. A folder of DICOM files (`.dcm`, or no extension) is one series and gets one checkbox, e.g. `T1_MPRAGE (DICOM, 176 files)`.

Files without a session (e.g. an `anat/` shared by all sessions) belong to every session of their subject. The footer sums up what Load will load: the number of EEG and imaging files and their total size.

The window can be moved, resized and maximized like the editor windows (`useFloatingWindow`), for long file names. It opens at its default size each time.

Left out of the screen: montages saved with a scene (only that scene uses them), dataset-level files (`README`, `participants.tsv`, `code/`), and every file that isn't a known EEG or imaging format (see [Imaging files are a whitelist](#imaging-files-are-a-whitelist)).

### What's pre-selected

The screen starts with the first scene, with that scene's files. Without scenes, it starts with the first subject and session:

- **Derivatives before raw**, in every list: they're usually the processed version (e.g. preprocessed EEG, coregistered electrodes). `sourcedata/` (the original data before conversion to BIDS, e.g. DICOM) comes last.
- **Recording**: the first one.
- **Companions**: the first of each. For the inverse solution, every `.mat` is offered, but only a `*_inversefilters.mat` is pre-selected.
- **Images**: none, unless a scene lists them.

Choosing another session resets all of this to that session's defaults. Choosing another recording resets the companions, and keeps the images as set.

### Navigate folder

The "Navigate folder" button, next to Back, opens the screen again for the last dropped folder or zip, without reading it again. It starts with the selection that was loaded last.

- **Load** empties both viewers first, so the new selection replaces what's loaded. After a new drop, Load adds to what's loaded, like any drop.
- **Cancel** changes nothing.
- The folder is kept on a reset. Dropping another folder or zip replaces it, or forgets it when that one loads directly, as there's nothing to choose then. Loose files leave it alone. It's only in memory, so a page refresh forgets it too.

The button isn't there when VIDEPE is launched by Shanoir or a host app, for the same reason as Back and Reset: it would discard the data the app handed over.

## Development decisions

### Subject and session first

Recordings could have led, with everything else following from the chosen recording. But a session can have no recording (imaging only), and the subject and session are what a user knows the data by. So the screen picks a subject and session first, then that session's files.

### Derivatives first, but visible

Derivatives are usually what a user wants, but not always. The screen pre-selects them and shows the raw files next to them, so the choice is never hidden.

### No images are pre-selected

An `anat/` folder often holds far more than a user wants to load at once, such as atlases at several levels or masks, and nothing in the names tells which ones matter. So the user picks the images, and a scene remembers that choice.

### Only `*_inversefilters.mat` is pre-selected

Derivatives also hold other `.mat` files, such as leadfields or ICA mixing matrices. Pre-selecting any `.mat` would often load the wrong one as an inverse solution, so only the conventional name is pre-selected and the rest can be picked.

### Imaging files are a whitelist

Pipelines such as FreeSurfer and fMRIPrep leave many files next to their images (transforms, labels, statistics, logs), so the screen only offers formats VIDEPE can show as a layer. `isDatasetImagingFile` in `imagingFormats.js` holds the list: volumes, surface meshes, tracts and `.jcon` connectomes. Left out, although their names look like images:

- **`.shape.gii`, `.label.gii`, `.func.gii` and CIFTI (`.dscalar.nii`, `.dtseries.nii`, …)**: values for a surface that's in another file.
- **Files without an extension in `derivatives/`**: in raw data and `sourcedata/` these count as DICOM, but pipelines write other files without one.
- **Headers of an image in a second file** (`.hdr`, `.mhd`, `.nhdr`, AFNI's `.HEAD`): VIDEPE loads one file per image.
- **Formats that are often something else** (`.asc`, `.npy`, `.npz`, `.ico`, …), though NiiVue reads them.
- **`.json`**: could be a connectome, but in a dataset nearly all of them are sidecars, and checking would mean reading each one.
- **Photos (`.jpg`, `.png`, …)**: typically figures (topo plots, leadfield pictures) that don't line up with the other layers.

A loose drop is wider: those files were put there on purpose, so anything NiiVue might read is tried, photos included.

### Large folders

A dataset on a network drive can take a minute to read, as the browser makes a request per folder (to list it) and per file (to get its size and a handle to it). `expandDroppedFiles` therefore leaves out what it can:

- **Hidden files and folders** inside a dropped folder, e.g. `.git`.
- **FreeSurfer's `label`, `scripts`, `stats`, `tmp`, `touch` and `trash` folders**, only next to `mri` and `surf`. They often hold most of a dataset's files, but no results to show. Connectome Mapper leaves images there too, but those are working files: the final atlases are in its own derivatives folder.
- **Files the screen never uses** (`skipUnusedFiles`), such as sidecars and tables: they're listed, but not requested. Only with files of more than one subject, as the screen always opens then. Anything else can load directly, where every file counts.
- **Zips inside such a dataset**: they're usually archived results, and finding out what they hold means reading and unpacking all of them. A zip dropped on its own, or next to the dataset, is still unpacked.

On a dataset of 26,000 files on a network drive, this took reading from about 50 to 15 seconds. Sending many requests at the same time was tried as well, but wasn't faster.

While a drop is read, its drop zone shows a spinner with the progress: the files found so far, how many are read, or the zip being unpacked. The other drop zones are dimmed, and drops and clicks on all drop zones are ignored until it's done.

With "choose a folder" the browser reads the whole folder itself before VIDEPE gets the files. This doesn't make that faster, and no progress can be shown during it.

### The image limits

Loading many or large images at once can crash the browser tab (e.g. 4 × 2 GB). Above 4 images or 500 MB, the screen opens so the user picks. The limits are for folders and zips, as those often hold more than the user wants to see. A user who drops 6 loose NIfTI files picked them on purpose, so they all load.

## Code

| File                                     | What it does                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/utils/indexBidsFiles.js`            | Indexes a drop as a BIDS dataset, the defaults per session and recording, and `needsSelection` |
| `src/components/BidsSelectionDialog.jsx` | The selection screen                                                                           |
| `src/hooks/useFileIntake.js`             | The shared intake of all drop zones: opens the screen or loads the drop directly               |
| `src/utils/imagingFormats.js`            | The imaging formats, with the whitelist for datasets                                           |
| `src/utils/sortDroppedFiles.js`          | Which dropped files go to the neuroimaging viewer, the EEG panel, or are skipped               |
| `src/loaders/expandDroppedFiles.js`      | Reads dropped folders and zips into plain files                                                |
