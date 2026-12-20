# Scenes

A scene remembers which files you had open in VIDEPE and how they were shown, so you or a colleague can open the same view again later. This page explains how to save and open a scene, and how to edit one by hand. Working on the code? See [scenes-development.md](scenes-development.md).

A scene is a small text file that ends in `.videpe.json`. It lists your data files, but doesn't contain them: to open a scene, you need the scene and the data.

## Saving a scene

1. Load your files and set up the view the way you want it. It's best to drop the whole dataset folder and pick your files from there (see [Which folder to drop](#which-folder-to-drop)).
2. Click **Save Scene**, at the top right of the top bar. It's hidden while the top bar is collapsed, and disabled until you load your own files: a demo can't be saved.
3. Type a name and click **Save**. The window shows which files you'll get.
4. Move the downloaded files into your dataset, for example into `derivatives/videpe/sub-01/`.

You usually get one file. If you built or edited a montage, you get a second one: the montage, with the same name as the scene. **Keep the two in the same folder.** Your browser may ask once if VIDEPE may download multiple files.

## Opening a scene

Drop the whole dataset folder (or a zip of it) on VIDEPE. A window opens with your scenes at the top left, the first one already selected. Pick the one you want, check the files on the right and click **Load**. You can still leave files out or choose others before loading.

Dropping only the scene file doesn't work, as the data isn't in it. VIDEPE reminds you to drop the folder.

### Datasets and other folders

Scenes work best in a [BIDS](https://bids.neuroimaging.io/) dataset. You can rename or move the dataset folder, and the scene still finds its files. Where you put the scene in the dataset doesn't matter, but its folder decides under which subject it's listed. A scene outside the `sub-*` folders is listed first, unless its file name starts with a subject, such as `sub-01_onset`.

Other folders work too. Put the scene in the folder with your data and drop that folder. Here, renaming the folder after saving makes the files show up as missing.

### Which folder to drop

**To save a scene**, load your files by dropping the whole dataset folder. VIDEPE can't see where a file is on your computer, only where it is inside the folder you dropped, and that's the path it saves. If you drop loose files, only their names are saved. If you drop only a pipeline's folder, `derivatives/<pipeline>` is missing from the path.

A scene with such a short path usually still works, as VIDEPE looks for a file whose path ends the same. Only when several files fit, such as FreeSurfer's `T1.mgz` for every subject, it can select the wrong one. VIDEPE takes the one in the scene's own folder. If there's none, it takes the first one it finds, usually in alphabetical order, so `derivatives` comes before `sub-01`. The selection screen then warns that several files fit: check the selected ones before you click **Load**.

**To open a scene**, the scene and all its files have to be in the same drop. If it uses both raw data and derivatives, drop the dataset folder, not only `derivatives`. Files you add afterwards don't get the scene's settings.

## What's saved

- **Files**: the recording, electrode positions, inverse solution, montage and images.
- **EEG**: the time window, the clicked time point, range, number of channels, scroll position, stacking, bad channels, channel types and global filters.
- **Topography**: whether it's open, its tab, the 3D view, and the window's place and size.
- **Neuroimaging**: the slice view, crosshair, zoom, 3D view, clip plane, and every layer's settings and order, including the electrodes and ESI.
- **Panels**: which one is maximized, their sizes and whether they're swapped.

Not saved, because they depend on your screen or are personal choices: the plot and canvas heights you set with the resize handles, dark mode and the colorblind mode.

On a smaller screen a scene can look slightly different, for example with fewer channels at once.

A scene contains the names and folders of your files. Check that these don't identify a patient before you share it.

## When something isn't right

| What you see                                             | What to do                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Missing files** in red                                 | These files weren't in the folder you dropped, or have been moved or renamed. Drop the whole dataset, or correct the path in the scene. The other files can still be loaded.                                                                                                                                                       |
| **Not a valid VIDEPE scene file**                        | The text has a mistake, usually a missing or extra comma. The message says where.                                                                                                                                                                                                                                                  |
| The scene isn't in the list                              | Its name must end in `.videpe.json`. If you save twice, the browser makes `onset.videpe (1).json`: rename it to `onset (1).videpe.json`.                                                                                                                                                                                           |
| The old montage is shown after saving again              | The browser named the new one `onset (1).mtg`, while the scene looks for `onset.mtg`. Replace the old file with the new one, under the old name.                                                                                                                                                                                   |
| **Several files fit** in orange, or the wrong file opens | Several files fit the path in the scene, because it was saved without the full path: from loose files, a pipeline's folder, or a file picked with a button in the topography window or montage editor. Pick the right file before loading, or write the full path in the scene. See [Which folder to drop](#which-folder-to-drop). |

## Editing a scene by hand

You can open a scene in any text editor, for example to point it at another subject. Everything except `videpe` and `version` is optional: what you leave out gets VIDEPE's normal setting, and a value that can't be used is ignored.

```json
{
  "videpe": "scene",
  "version": 1,
  "name": "Seizure onset",
  "files": {
    "recording": "sub-01/eeg/sub-01_task-rest_eeg.vhdr",
    "electrodes": "sub-01/eeg/sub-01_electrodes.tsv",
    "inverseSolution": "derivatives/esi/sub-01/eeg/sub-01_inversefilters.mat",
    "montage": { "template": "LongBipolar_10-20" },
    "imaging": [
      { "path": "sub-01/anat/sub-01_T1w.nii.gz", "settings": { "colormap": "gray" } },
      {
        "path": "sub-01/pet/sub-01_pet.nii.gz",
        "settings": { "colormap": "inferno", "opacity": 0.5 }
      }
    ]
  },
  "view": {
    "recording": {
      "startTime": 40,
      "windowSize": 10,
      "snapshotTime": 42.5,
      "badChannels": ["T3"],
      "globalFilters": { "eeg": { "highPass": 0.5, "lowPass": 70, "notch": 50 } }
    },
    "topography": { "enabled": true, "tab": "mesh" },
    "esi": { "enabled": true, "isEsiVolume": true, "cal_min": 0.3 },
    "imaging": { "sliceType": "multiplanar", "crosshair": [12, -30, 8] },
    "eegPanelSize": 60
  }
}
```

**Important:** Watch the commas: one between items, none after the last. Write text in double quotes, and numbers, `true` and `false` without quotes.

### `files`

Paths start at the dataset folder and use `/`, also on Windows.

| Name              | Value                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recording`       | Path of the recording. For BrainVision, the `.vhdr` file                                                                                                    |
| `electrodes`      | Path of the electrode positions                                                                                                                             |
| `inverseSolution` | Path of the inverse solution                                                                                                                                |
| `montage`         | `{ "path": "..." }` for a file, or `{ "template": "..." }` for one of VIDEPE's own (see below)                                                              |
| `imaging`         | The images, in the order of their cards. Each has a `path` (for DICOM, the folder of the series) and its `settings` (see [Layer settings](#layer-settings)) |

The montage templates are `Downsampled_10-20`, `LongBipolar_10-20`, `TransBipolar_10-20`, `DoubleBanana_10-20` and `average` (Common Average Reference). The 10-20 ones only work when they fit the recording's channels.

### `view.recording`

Times are in seconds from the start of the recording.

| Name                  | In VIDEPE                          | Value                                                                                                                                        |
| --------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `startTime`           | Start of the plot                  | Seconds                                                                                                                                      |
| `windowSize`          | Window size (s)                    | Seconds                                                                                                                                      |
| `timeStep`            | Time step (s)                      | Seconds                                                                                                                                      |
| `snapshotTime`        | The time point clicked in the plot | Seconds. Used by the topography, electrode voltages and ESI                                                                                  |
| `range`               | Range (µV)                         | `50` shows -50 to 50 µV. Left out, it fits the data                                                                                          |
| `visibleChannelCount` | Number of channels displayed       | Whole number                                                                                                                                 |
| `firstVisibleChannel` | Scroll position of the channels    | The channel at the top, counted from 1                                                                                                       |
| `stacked`             | Stack EEG Plots button             | `true` or `false`                                                                                                                            |
| `badChannels`         | **Bad** in the Montage window      | List of channel names, as in the recording                                                                                                   |
| `channelTypes`        | **Type** in the Montage window     | `eeg`, `seeg` or `other` per channel name, e.g. `{ "ECG": "other" }`. Goes before the types in the montage                                   |
| `globalFilters`       | **Filters** button                 | Per type (`eeg`, `seeg`, `other`): `highPass`, `lowPass` and `notch` in Hz, and `notchHarmonics` (`true` or `false`). What's left out is off |

A montage's rows, colors and the rows' own filters are in the montage file, not in the scene.

### `view.topography`

| Name      | In VIDEPE                     | Value                                                                                                                        |
| --------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `enabled` | EEG Topograph Map button      | `true` or `false`                                                                                                            |
| `tab`     | The tab that's open           | `mesh` (the 3D head) or `matrix`. Without EEG channels it's always the matrix                                                |
| `camera`  | Rotation and zoom of the head | `{ "azimuth": 110, "elevation": 10, "zoom": 1 }`, with the angles in degrees                                                 |
| `window`  | Place and size of the window  | `x`, `y`, `width` and `height` in % of VIDEPE's window (all four are needed), and optionally `maximized` (`true` or `false`) |

### `view.electrodes` and `view.esi`

Both have `enabled` (`true` or `false`) for the button next to the EEG plot, plus the [layer settings](#layer-settings).

`view.esi` can also have a `position`: the place of the ESI volume's card among the images, counted from 1 at the top. Left out, it comes after the images.

### Layer settings

These are the controls on a layer's card. They go in `settings` for an image, and directly in `view.electrodes` and `view.esi`.

| Name                   | On the card         | For                 | Value                                                                                                                        |
| ---------------------- | ------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `visible`              | Eye button          | All layers          | `true` or `false`                                                                                                            |
| `expanded`             | Card open or closed | All layers          | `true` for one card; only one can be open                                                                                    |
| `opacity`              | Opacity             | Volumes             | 0 to 1 (`0.5` is 50%)                                                                                                        |
| `colormap`             | Colormap            | Volumes             | `gray`, `viridis`, `cividis`, `inferno`, `magma`, `mako`, `rocket`, `turbo`, `ct_skull`, `ct_head`, `random` or `randomised` |
| `invert`               | Invert              | Volumes             | `true` or `false`                                                                                                            |
| `showColorbar`         | Colorbar            | Volumes, electrodes | `true` or `false`                                                                                                            |
| `cal_min`, `cal_max`   | Threshold           | Volumes, ESI        | 0 to 1 (`0.3` is 30%), with `cal_min` the lower one                                                                          |
| `meshXRay`             | Mesh Xray           | Meshes, connectomes | 0 to 1. Shared by all of them                                                                                                |
| `nodeScale`            | Node Size           | Connectomes         | Above 0, up to 10                                                                                                            |
| `edgeScale`            | Edge Size           | Connectomes         | Above 0, up to 4                                                                                                             |
| `electrodeDisplayMode` | Node Metric         | Electrodes          | `none`, `voltage`, or the name of an extra column in your electrodes file                                                    |
| `isEsiVolume`          | Volume              | ESI                 | `true` for a volume, `false` for a connectome                                                                                |

The electrodes are a connectome, and so is the ESI when its Volume switch is off. With the switch on, the ESI has the settings of a volume.

### `view.imaging`

| Name                     | In VIDEPE                        | Value                                                                   |
| ------------------------ | -------------------------------- | ----------------------------------------------------------------------- |
| `sliceType`              | Ax, Co, Sa, MP and 3D buttons    | `axial`, `coronal`, `sagittal`, `multiplanar` or `3d`                   |
| `radiologicalConvention` | Radiological/neurological button | `true` for radiological                                                 |
| `camera`                 | Rotation and zoom of the 3D view | As for the topography. If only one of the two has a camera, both use it |
| `crosshair`              | Crosshair position               | `[x, y, z]` in mm                                                       |
| `slicePanZoom`           | Shift and zoom of the slices     | `[x, y, z, zoom]`, with the shift in mm and a zoom of 0.1 to 10         |
| `clipPlane`              | Clip plane button (3D view only) | `[depth, azimuth, elevation]`, e.g. `[0, 180, 0]`. Left out, it's off   |
| `performanceMode`        | Performance mode button          | `true` or `false`                                                       |
| `canvasExpanded`         | Expand canvas button             | `true` or `false`                                                       |

### Panels

These go directly in `view`.

| Name             | In VIDEPE                  | Value                                        |
| ---------------- | -------------------------- | -------------------------------------------- |
| `maximizedPanel` | The maximized panel        | `eeg` or `imaging`. Left out, both are shown |
| `eegPanelSize`   | Divider between the panels | The EEG panel's share in %, from 25 to 75    |
| `panelsSwapped`  | Panels swapped             | `true` or `false`                            |
