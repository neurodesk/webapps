# Scenes: how they work in the code

This guide is for developers working on how VIDEPE saves and opens scenes (`*.videpe.json`). For what users can do with them, and for every setting in the file, see [scenes.md](scenes.md). How a dropped dataset is indexed is in [bids-datasets.md](bids-datasets.md).

## How it works

### Opening

```
 drop ──► indexBidsFiles ──► readScenes ──► BidsSelectionDialog ──► Load ──► useFileIntake
          (lists scenes)     (parses them)   (getSceneDefaults)               │
                                                                              ├─ files + getSceneImages ──► the usual loading
                                                                              ├─ getRecordingView ──► EegViewer
                                                                              ├─ getImagingView ────► NiiViewer
                                                                              └─ getPanelLayout ────► SplitPane
```

A drop with a scene and data always opens the selection screen, also when the folder isn't a BIDS dataset. The scene only pre-selects files there, so the user can still change the choice. The picked files then load like any other drop.

Scenes can be edited by hand, so every value is checked when it's read. A value that can't be used counts as left out. Only a file that isn't a scene at all gives an error.

How a component uses the scene's values depends on what they are:

- **Starting values.** Most settings only set the first state of a hook (e.g. `useEegPlotControls`, `useChannelSettings`). After that they're the user's.
- **Held values.** The imaging view can't be set once: layers appear one after the other (files, electrodes, ESI), and each can move the crosshair or change which views are possible. `useSceneImagingView` applies the view again after each of them, until the user changes something. The ESI volume's place among the cards works the same way (`useEsiLayer`).

A scene's recording view is only used when its own recording is loaded, because its times mean nothing for another one.

### Saving

```
 Save Scene ──► PatientView asks each part for its state ──► SaveSceneDialog ──► buildScene ──► download(s)
                 ├─ getEegSceneRef ──────► EegViewer (which asks EegTopoViewer, getTopographySceneRef)
                 ├─ getImagingSceneRef ──► NiiViewer
                 └─ getPanelLayoutRef ───► SplitPane
```

Each component puts a function in a ref with `useImperativeHandle`. PatientView calls it only when the user clicks Save Scene, so nothing has to be reported on every scroll or rotation.

`useFileIntake` remembers where each dropped file was (`getFilePath`), because a browser's `File` only knows its own name.

## File format

A scene is a JSON file whose name ends in `.videpe.json` (`SCENE_EXTENSION` in `indexBidsFiles.js`). Its first two keys mark it as a scene; the rest is split into which files to load and how to show them:

```json
{
  "videpe": "scene",
  "version": 1,
  "name": "Seizure onset",
  "files": {
    "recording": "<path>",
    "electrodes": "<path>",
    "inverseSolution": "<path>",
    "montage": { "path": "onset.mtg" },
    "imaging": [{ "path": "<path>", "settings": {} }]
  },
  "view": {
    "recording": {},
    "topography": {},
    "electrodes": {},
    "esi": {},
    "imaging": {},
    "eegPanelSize": 50,
    "panelsSwapped": false
  }
}
```

- `files` holds paths from the dataset's root, with `null` for a file that isn't there. The montage is a `path` or a `template`.
- `view` has one part per panel or layer. The electrodes and ESI layers are here and not in `files`, because they're made from the EEG.
- Only `videpe` and `version` are required. Anything else that's missing gets its default, and unknown keys are ignored.

Every key with its allowed values is in [scenes.md](scenes.md#editing-a-scene-by-hand). The comment at the top of `videpeScene.js` has the same format in short.

## Adding a setting

1. Choose its name and place in `view`. Use the layer card's setting name if there is one (see `getInitialLayerSettings`).
2. **Check it on reading**: in `videpeScene.js`, in `getRecordingView` or in `IMAGING_VIEW_CHECKS` for the imaging view. A layer setting goes in `SETTING_CHECKS` in `NiiViewer.utils.js`.
3. **Use it** in the component, as a starting value or a held value (see above).
4. **Save it** in the component's `useImperativeHandle`, or in `getSavedLayerSettings` for a layer setting. `undefined` leaves it out of the file.
5. **Test that it comes back the same**: open the component with a view, and expect the function in the ref to give that view. See `getEegSceneRef` in `EegViewer.test.jsx` and `getImagingSceneRef` in `NiiViewer.test.jsx`.
6. Add it to the format comment in `videpeScene.js` and to the tables in [scenes.md](scenes.md).

### When to raise the version

Only when an existing key gets another meaning or another kind of value. Adding a key doesn't need a new version: an older VIDEPE ignores keys it doesn't know, and a newer one uses its default for keys that are missing.

A file with a higher version still opens, and is read as version 1. So once there is a version 2, `parseScene` has to tell the versions apart and convert older scenes.

## Development decisions

### A scene refers to files instead of containing them

Recordings and images are large and often can't be copied freely. A scene stays small, and the data stays where it is.

### Scenes end in `.videpe.json`

- **`.json`**, because the contents are JSON: text editors open it and color it as such, which helps when editing a scene by hand.
- **`.videpe`** in front of it, because datasets are full of other `.json` files (BIDS sidecars, connectomes). VIDEPE indexes a drop by file name only, so it has to recognise a scene without opening it.

Just `.videpe` was considered too. It survives two cases that `.videpe.json` doesn't: renaming in Windows, which selects everything before the last dot and so also `.videpe`, and saving twice, where the browser makes `onset.videpe (1).json`. But then editors no longer see that it's JSON, and it might not be accepted by certain email clients due to being an 'unknown format'. The user page explains how to fix the name.

### Paths match on their ending

`isSamePath` also accepts a path that ends the same. So a scene still finds its files when only a part of the dataset is dropped, or when the root is found at another level. If several files fit, the exact path goes first, then the file next to the scene. Otherwise the first one is taken, and the screen warns about it (`ambiguous` in `getSceneDefaults`). First means in the order the browser listed the dropped files, which is usually alphabetical, so `derivatives/` comes before `sub-01/`.

### The montage is its own file

A montage can have hundreds of rows, which would make scenes hard to read and edit. The montage editor already loads and saves `.mtg` files, which AnyWave can read too. `getSavedMontage` decides what's saved:

- **An unedited bundled template, or Common Average Reference**: only its id. A different row order, color or row filter makes it an edited one.
- **Anything else**: a `.mtg` file with the scene's name. This includes montages that were loaded from a file or a TRC recording.

The scene only has the `.mtg`'s file name, since VIDEPE can't know where the user puts it. Two patients can each have an `onset.mtg`, which is why the one next to the scene is used. `indexBidsFiles` lists these montages apart (`sceneMontages`), so they're never pre-selected for a recording that's opened without the scene.

### Filters and channel types are split over both files

A `.mtg` holds each row's effective filters, so it can't tell which ones came from the global filters. Those are in the scene. On loading, a row's filter that equals the global one follows it again (`clearGlobalRowFilters`).

A `.mtg` also holds the channel type of each row. The scene only adds the types that the recording and the montage don't already give.

### The imaging view is read from NiiVue

NiiVue has hotkeys of its own (V, C and P) that change the slice type and clip plane without VIDEPE's buttons knowing. So `getSavedImagingView` reads NiiVue itself. The crosshair is saved in mm, because NiiVue's own position is relative to the first volume.

### Saving is a download

A page can only write into the user's folders in some browsers, and only after asking for access. A download works everywhere, and VIDEPE finds the scene anywhere in the drop.

### Resize handles aren't saved

The heights of the EEG plot and the imaging canvas depend on the screen. Sizes that do carry over, like those of the panels and the topography window, are saved in percent.

## Code

| File                                     | What it does                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `src/utils/videpeScene.js`               | The format, and the functions that read a scene                                         |
| `src/utils/buildVidepeScene.js`          | Builds the scene to save, and the file names                                            |
| `src/utils/savedMontage.js`              | What to save of the montage and channel types                                           |
| `src/components/SaveSceneDialog.jsx`     | The window that asks for the name                                                       |
| `src/components/BidsSelectionDialog.jsx` | The selection screen, with the list of scenes                                           |
| `src/hooks/useFileIntake.js`             | Loads the picked files, hands out the scene's views, remembers file paths               |
| `src/hooks/useSceneImagingView.js`       | Applies the imaging view, and reads it for saving                                       |
| `src/hooks/useSceneChannelScroll.js`     | Scrolls to the scene's first visible channel                                            |
| `src/hooks/useFloatingWindow.js`         | Opens the topography window in its saved place                                          |
| `src/utils/NiiViewer.utils.js`           | `cleanLayerSettings` (reading) and `getSavedLayerSettings` (saving) for the layer cards |
| `src/pages/PatientView.jsx`              | Connects it all: the Save Scene button, and the electrodes and ESI settings             |
