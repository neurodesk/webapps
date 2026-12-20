# EEG viewer

This guide is for developers working on the EEG side of VIDEPE, for example to support a new recording format or add a montage. It explains how a recording is loaded and drawn, how montages work, and how one click on the EEG becomes a topography, colored 3D electrodes and a source image.

For how to use these features, see [Montage Editor](montage-editor.md), [Filtering](filtering.md) and [ESI](esi.md).

## How it works

A recording is never loaded as a whole. A loader reads the header and returns a **provider**, which reads a stretch of signal when asked. From there, the data takes two separate routes:

```
 files ──► handleEegFiles ──► detectAndLoadEEG ──► provider
                                                      │
                                                      ▼
                                           useEegBuffer (the visible
                                           window plus a margin)
                                                      │
                  ┌───────────────────────────────────┴──────────────────┐
                  ▼ traces                                               ▼ snapshot (the clicked moment)
       montage rows: reference, then filter                  every channel: filter, then subtract the average
                  │                                                      │
                  ▼                                        ┌─────────────┼──────────────┐
       downsample ──► uPlot                                ▼             ▼              ▼
                                                      topography   3D electrodes       ESI
```

- **The traces** follow the montage, with its references and row filters.
- **The snapshot** holds one value per channel at the clicked moment. It never uses the montage: it always has the common average of the channel's type as its reference, and the global filters.

### Who owns what

| Where                                            | What it keeps                                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `useEegFileIntake` (used by `PatientView`)       | The recording (`eeg`), the electrode position file, the dropped montage, and the files of an incomplete recording              |
| `useElectricalSourceImaging` (`PatientView`)     | The inverse solution, whether ESI is on, and the resulting layer                                                               |
| `PatientView.jsx`                                | The snapshots, a copy of the channel types, both NiiVue instances, and the rotation link between them                          |
| `EegViewer.jsx`                                  | Everything about how the recording is shown: channel types, bad channels, montage rows, global filters, buffer, clicked moment |
| `EegMontageEditor.jsx`, `EegGlobalFiltersEditor` | Drafts only. `EegViewer` gets them on Apply or OK                                                                              |

`EegViewer` is only mounted while a recording is loaded, so its settings start fresh for every recording. Positions, inverse solutions and montages can be dropped before the recording, so they're kept above it.

## Loading recordings

1. **Files arrive.** All drop zones go through `useFileIntake`, which sorts the files and passes the EEG ones to `handleEegFiles`. Shanoir and host-app launches call `handleEegFiles` too. The demos call `detectAndLoadEEG` themselves. Whatever the route, a loader always gets `File` objects.
2. **Companion files go first:** electrode positions, the inverse solution and the montage. If there are several of one kind, the last one is used.
3. **The format is recognised** from the extensions, by `checkEegFiles`. If a file is missing (a `.vhdr` without its `.eeg`), the files are kept and the drop zone says what to add. If one is already loaded, a new recording is skipped until the user resets the panel.
4. **The loader returns a provider.** A recording is rejected if two channel names become the same after `normalizeChannelName` (`Fp1` and `EEG FP1-Ref`), because channel settings, montages and ESI find channels by name.

### The provider

Every loader returns the same object, so nothing after it knows about file formats:

| Field                                  | What it is                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `channelNames`                         | The names as they are in the file                                                               |
| `fs`                                   | The sampling rate in Hz, one for all channels                                                   |
| `tMax`                                 | The duration in seconds                                                                         |
| `getChunk(startTime, endTime, signal)` | Promise of `{ timestamps, channels }`: a `Float32Array` of times, and one of values per channel |
| `montages` (optional)                  | Montages saved in the recording, as `{ name, rows, channelTypes }`. Only TRC files have them    |

What the rest of the code expects from `getChunk`:

- **Values are in µV.** Channels that don't measure a voltage keep their own unit.
- **Timestamps count from the start of the recording**, not of the chunk. A chunk may start a bit earlier or end a bit later than asked, for example because EDF is read in whole records. So always find a sample by its timestamp, not by its expected index.
- **The time range is limited** to 0 – `tMax`.
- **It stops when `signal` is aborted**, and rejects with an `AbortError`.
- **It doesn't block the page.** Long loops pause regularly, with `createFrameBudget`.

### The formats

| Format      | Loader                  | Good to know                                                                                                                                                                 |
| ----------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BrainVision | `loadEegBrainVision.js` | Reads 16-bit and 32-bit integers and 32-bit floats, and applies each channel's resolution and unit. Rejects text (ASCII), vectorized and big-endian data. `.vmrk` isn't used |
| EDF         | `loadEegEdf.js`         | Rejects recordings with gaps (EDF+D) and with different sampling rates. The number of records comes from the file size                                                       |
| TRC         | `loadEegTrc.js`         | Micromed, header type 4. Rejects recordings with cuts and with different sampling rates. Also reads the saved montages                                                       |
| XDF         | `loadEegXdf.js`         | Shows the first stream of type EEG, or else the first regular numeric one. Time is the sample number divided by the nominal rate; its timestamps aren't used                 |

### The buffer

`useEegBuffer` keeps the visible window plus up to 15 windows on each side, so scrolling usually needs no reading.

- **It reloads early:** when less than a third of the margin is left on one side.
- **It's limited to 128 MiB** (`MAX_BUFFER_BYTES`). With many channels or a high sampling rate, the margin gets smaller. The visible window is always loaded.
- **The old data stays on screen** until the new data is complete. A newer request aborts the previous one.

### From buffer to screen

`EegViewer` turns the buffer into traces in these steps:

1. `buildMontageDisplayRows` decides which rows can be drawn.
2. `computeReferenceSeriesByType` calculates the average or median of the good EEG channels and of the good SEEG channels, if a row uses it.
3. `filterMontageRows` subtracts the reference and filters every row, in Web Workers. See [filtering-development.md](filtering-development.md#where-filtering-runs-in-the-pipeline).
4. `minMaxDownsample` keeps the lowest and highest value per pixel, so a spike never disappears when you zoom out.
5. uPlot draws the result: one plot per row, or a single one in stacked mode.

Steps 1 to 3 run on the whole buffer, when the data, the montage or the filters change. Scrolling and zooming within the buffer only repeat steps 4 and 5.

### Adding a recording format

1. Write `src/loaders/loadEeg<Format>.js`, which takes `File`s and returns a provider. Read only the header at first, and throw an error with a clear message for files you can't show correctly.
2. Add it to `EEG_FORMATS` in `eegFormatRegistry.js`. For a format with one file, use `singleFileFormat`. The drop zones, file picker, BIDS screen and launches then accept it too.
3. Remove its extension from `SKIPPED_EXTENSIONS` in `sortDroppedFiles.js`, if it's there.
4. Add tests for the loader in `src/test/loaders/`, and for recognising the files in `eegFormatRegistry.test.js`.
5. Add the format to the README and the About page (`AboutPage.jsx`).

Compare the values with other software, such as MNE, before you trust a new loader. A wrong scale or byte offset often still looks like EEG.

## Montages

### Channels and rows

Settings are split over two states:

- **Channel settings** (`useChannelSettings`): `{ type, bad }` per channel name. These also affect the snapshot.
- **Montage rows** (`useMontageChannels`): a list of `{ id, channel, reference, color, highPass, lowPass, notch }`. These only affect the traces.

The rows are a list, not settings per channel, because a channel can have several rows or none. In a row:

- `reference` is `null`, a channel name, `'average'` or `'median'`
- `color: null` is the default color of the theme
- a filter of `null` follows the [global filter](filtering-development.md#how-a-rows-filters-are-resolved) of the channel's type

**An empty list means no montage:** every good channel is shown, without re-referencing.

### Where montages come from

| Source                            | Made by                                                                |
| --------------------------------- | ---------------------------------------------------------------------- |
| Common average reference          | `applyMontageTemplate`, from the recording's channels                  |
| The bundled 10-20 montages        | `useMontageTemplates`, from the files in `src/assets/montage_files/`   |
| Montages in a TRC recording       | `buildRecordingMontageTemplates`. Listed, but never applied on loading |
| A dropped, launched or scene file | `parseMontageText`, then the `droppedMontage` prop                     |
| The editor                        | The user's draft, on Apply or OK                                       |

Montages from a file go through `applyMontageFile` in `EegViewer`. It warns about missing channels, sets the channel types, turns filters that all rows of a type share into global filters (`extractGlobalFilters`), and replaces all rows.

Three things to know before you change this:

- **Names are converted once.** `remapMontageToRecording` changes a montage's names to the recording's own spelling when it comes in. After that, all code compares names exactly. For how names are matched, see [channel-mapping.md](channel-mapping.md).
- **Rows that can't be drawn stay in the list.** `buildMontageDisplayRows` leaves out rows with a bad or missing channel, but doesn't remove them. So they come back when a channel is no longer bad.
- **The dropdown has no state of its own.** Its value is found by comparing the rows with the known montages. If you change a row so it no longer matches, it changes to **Custom montage** by itself.

### EEG or SEEG

When a recording opens, all channels get one type. `detectIsIntracranial` picks it from the names: contacts like `B'1` mean SEEG. Without those, it's SEEG if at least 80% of the names are letters plus a number, fewer than 30% match a known cap, and no group has more than 64 contacts.

This is only the starting value. After that, the types in the channel settings count, which the user can change.

### Adding a montage or a montage format

**A bundled montage:**

1. Put the `.mtg` file in `src/assets/montage_files/`, written with 10-20 names.
2. Add it to `MONTAGE_TEMPLATES` in `useMontageTemplates.js`. Its `id` is saved in scenes, so don't change it later.
3. Add a test in `useMontageTemplates.test.js`.

**Another file format:** write a parser that returns `{ rows, channelTypes }`, and let `parseMontageText` recognise it. It looks at the content, because AnyWave and Cartool both use `.mtg`. For another extension, also add it to `MONTAGE_EXTENSIONS` in `eegFormatRegistry.js`.

## The snapshot

Clicking on the traces sets the clicked moment. `useTimepointSnapshot` then takes one value per channel, filters it with the global filters of its type, and subtracts the average of the good channels of the same type. The topography, the 3D electrodes and ESI all use this result.

- **The average is calculated per type**, and only for EEG and SEEG. `getReferenceChannelsByType` decides which channels count, for the snapshot and for the traces. Channels of type Other, such as ECG, aren't referenced, because they don't measure the same kind of signal.
- **Bad channels** are left out of the map and the 3D electrodes. For the matrix and ESI they're set to 0 instead of removed, so the values keep the same order as the channels.
- **It doesn't depend on the scroll position.** The hook keeps the buffer of the clicked moment, so the snapshot stays correct after you scroll away. A scene can also ask for a moment outside the buffer, which is then loaded separately.

It goes to `PatientView` as two snapshots. The one for the 3D electrodes holds only channels with a position, and the one for ESI holds all of them. For how filtering works here, see [filtering-development.md](filtering-development.md#filtering-for-the-topography-connectome-and-esi).

## Electrode positions

`useElectrodeMatching` decides which positions are used:

1. **A position file from the user** (`.elc` or `.tsv`) always wins.
2. **Otherwise, the bundled cap that matches most channel names.**
3. **SEEG never gets a bundled cap**, because contacts are in a different place in every patient.

The parsers return `{ label, x, y, z }` in mm, and leave out fiducials. If the file doesn't name its unit, `inferElectrodePositionUnitScale` guesses it from the size of the coordinates. Extra numeric columns in a `.tsv` become metrics, which the user can pick as **Node Metric** for the 3D electrodes.

## Topography

`EegTopoViewer` is a floating window with its own NiiVue instance. It shows EEG as a 3D map, and any channel in the **Matrix**. With mostly SEEG channels, it opens on the matrix.

### The 3D map

1. **Make the surface.** `buildElectrodeMesh` places the electrodes on a sphere, finds the triangles between them (a convex hull), and uses those triangles at the real positions. The sphere makes sure that every electrode becomes part of the surface, also one that lies a bit inward. This uses all electrodes of the cap, not only those in the recording.
2. **Fill in the values.** In `interpolateMeshVoltages`, electrodes in the recording get exactly their own value. The others get a weighted average of the 5 nearest (inverse distance weighting, power 2).
3. **Show it in NiiVue**, with the same limit for positive and negative values, and a marker on every electrode: colored if it's in the recording, grey if it isn't.

Step 1 is only repeated for other positions, so a click only has to update the colors. A newer click also cancels a map that's still loading.

### The matrix

`buildElectrodeMatrix` makes one square per channel, in a row per group of names (`B1`, `B2`, …). It only needs names, so it also works for channels without a position. Every channel type has its own color scale.

### The 3D electrodes

The electrodes in the neuroimaging viewer use the same snapshot. `buildElectrodeLayer` makes the data, and `useElectrodeConnectome` draws it. This needs a position file from the user: the positions of a bundled cap aren't those of the patient. The positions also have to be in the same space as the images.

## ESI

VIDEPE doesn't calculate the inverse solution. It loads one, and applies it to the snapshot. For the calculation, the fields of the file and how to make one, see [esi.md](esi.md#how-its-calculated).

1. **Loading** (`parseInverseSolutionFieldtrip`): the sources inside the brain are kept, their filters are packed into one flat array, and the grid of the sources is found (`findSourceGridBasis`).
2. **Matching** (`useElectricalSourceImaging`): every channel of the model has to be in the recording, with the type EEG. Otherwise the button is disabled.
3. **Calculating** (`electricalSourceImaging`): the values are put in the model's channel order, and `calculateSourcePower` gives one power per source.
4. **Showing** (`useEsiLayer`): as a volume or a connectome, as a layer in the [neuroimaging viewer](neuroimaging-viewer.md#where-layers-come-from). Only the form on screen is built.

Two details in `useEsiLayer` are easy to break:

- **ESI waits until the images are loaded.** NiiVue uses the first volume as the background, and the coarse ESI grid would otherwise set the resolution of the whole view.
- **The threshold is a fraction of the maximum**, because the maximum changes with every click.

### Adding an inverse solution format

1. Write a parser that returns the same fields as `parseInverseSolutionFieldtrip`, with its own `format`.
2. Pick the parser in `handleInverseSolutionFile`, which now always uses the FieldTrip one.
3. Accept the new `format` in `electricalSourceImaging`, which throws an error for any other.
4. Add its extension to `INV_SOLUTIONS_EXTENSIONS` in `eegFormatRegistry.js`.

### What ESI for SEEG would need

ESI only accepts channels of type EEG. With an inverse solution made for the patient's own depth electrodes, the calculation (`calculateSourcePower`) would be the same for SEEG. These parts would have to change:

1. **Type:** the file or the user has to say whether the inverse solution is for EEG or SEEG, and all its channels must have that type. Don't just allow both, because a file made for scalp EEG gives meaningless results with SEEG.
2. **Reference:** it has to be the same as in the inverse solution. The snapshot now subtracts the average of all good SEEG channels.
3. **Bad contacts:** these are now set to 0. One contact can decide the result near it, so it's safer to refuse the calculation.
4. **Bipolar channels:** the snapshot only has values per contact. Also, `normalizeChannelName` removes everything after a dash, so `B1-B2` would match the contact `B1`.
5. **Display:** SEEG only sees sources close to its contacts, so the result should show which parts of the brain aren't covered.

Compare the result with FieldTrip for the same file and moment before anyone uses it.

## Development decisions

### The snapshot ignores the montage

In a bipolar montage, a trace is the difference between two electrodes, so there's no single place on the head to draw it. ESI needs one value per electrode too. With the common average for all three, their results can also be compared with each other, whichever montage is on screen.

### Loaders reject instead of guess

A recording with gaps or cuts would be drawn with the wrong times, and nobody would notice. So the EDF and TRC loaders show an error when they find one. The BrainVision loader does the same for number formats it can't read, because those would load as wrong signals. Do this in new loaders too.

### Reloads are throttled, not debounced

With a debounce, holding an arrow key would keep postponing the reload until the buffer runs out. With a throttle, it keeps loading while you scroll.

### The volume needs a source grid

ESI can only be drawn as a volume if the sources are on a regular 3D grid, which then becomes the voxels. `findSourceGridBasis` finds its directions, so a rotated grid works too.

### Blue – white – red has its own colormap

NiiVue's `blue2red` goes through green and yellow around zero, so the colormaps in `eegColormaps.js` have white there instead. The map, markers, matrix and 3D electrodes share them, so positive and negative look the same everywhere.

## Known limits

**Recordings**

- **Markers and annotations aren't shown**, for any format.
- **Gaps in an XDF recording aren't noticed**, because its timestamps aren't used (the timestamps are rebuilt in VIDEPE from the sampling frequency instead). This means if there was a gap in the recording, in VIDEPE everything after a gap would be shown too early.
- **All channels need the same sampling rate.**
- **Some recordings with a dash in their channel names are rejected:** `Fp1-F7` and `Fp1-F3` both become `fp1`. See [known issues](known-issues.md#some-recordings-with-a-dash-in-their-channel-names-cant-be-opened).

**Positions and topography**

- **Position files need plain electrode names, such as `Fp1`.** VIDEPE only cleans up the names in the recording: `EEG Fp1` and `Fp1-Ref` both become `fp1`. The names in the position file are used as they are, so an electrode called `EEG Fp1` there never matches, even if the recording uses the same name.
- **The 3D map needs at least 4 electrodes that aren't all in one plane**, because flat positions don't make a closed surface. Otherwise, `EegTopoViewer` shows a message instead of the map. The matrix still works.
- **The topography button needs positions**, also for the matrix.

**SEEG and ESI**

- **The 3D electrodes use the average of all good SEEG channels**, not an average per electrode shaft.
- **ESI needs a solid 3D grid.** A single flat layer of sources can't be loaded, and sources on the cortical surface are only right as a connectome.
- **ESI assumes that source positions are in mm**, in the space of the images. It doesn't read a unit from the file.

For the open points of the whole app, see [maintaining.md](maintaining.md#open-points).

## Code

**Loading**

| File                                           | What it does                                                           |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| `src/hooks/useEegFileIntake.js`                | Handles all EEG files: recording, positions, inverse solution, montage |
| `src/loaders/eegFormatRegistry.js`             | The list of formats, and recognising them                              |
| `src/loaders/loadEeg*.js`                      | One loader per format                                                  |
| `src/loaders/eegBuffer.js`                     | `useEegBuffer`, and loading around one moment                          |
| `src/utils/frameBudget.js`                     | Pauses long loops, so the page stays responsive                        |
| `src/loaders/parseElectrodePosition*.js`       | Electrode position files                                               |
| `src/loaders/parseInverseSolutionFieldtrip.js` | FieldTrip inverse solutions                                            |

**Traces and montages**

| File                                                              | What it does                                                |
| ----------------------------------------------------------------- | ----------------------------------------------------------- |
| `src/components/EegViewer.jsx`                                    | The viewer: state, traces, dropdown, and the clicked moment |
| `src/components/EegMontageEditor.jsx`                             | The Montage Editor                                          |
| `src/utils/eegViewerUtils.js`                                     | Referencing, montage rows, and the SEEG bipolar montage     |
| `src/utils/downsample.js`                                         | `minMaxDownsample`                                          |
| `src/hooks/useChannelSettings.js`, `src/hooks/useMontage.js`      | The type and bad flag per channel, and the montage rows     |
| `src/hooks/useMontageTemplates.js`                                | The bundled montages, in the recording's names              |
| `src/loaders/parseMontage*.js`, `src/loaders/toMontageAnyWave.js` | Reading and writing montage files                           |
| `src/utils/intracranialDetection.js`                              | Recognises SEEG from the channel names                      |

**Topography and ESI**

| File                                        | What it does                                                  |
| ------------------------------------------- | ------------------------------------------------------------- |
| `src/hooks/useTimepointSnapshot.js`         | The values at the clicked moment                              |
| `src/hooks/useElectrodeMatching.js`         | Picks the electrode positions                                 |
| `src/utils/eegTopographyUtils.js`           | Name matching, the surface, interpolation, matrix and markers |
| `src/components/EegTopoViewer.jsx`          | The topography window                                         |
| `src/components/EegMatrixViewer.jsx`        | The matrix                                                    |
| `src/hooks/useElectricalSourceImaging.js`   | The state of ESI, and the result per click                    |
| `src/utils/electricalSourceImagingUtils.js` | Source power, the source grid, and building the volume        |
| `src/hooks/useElectrodeConnectome.js`       | Draws the electrodes in the neuroimaging viewer               |
| `src/hooks/useEsiLayer.js`                  | Draws ESI in the neuroimaging viewer                          |
