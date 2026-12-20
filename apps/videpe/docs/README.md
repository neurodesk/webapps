# VIDEPE guides

New to VIDEPE? Start with [Getting started](getting-started.md). The [main README](../README.md) lists the features and supported formats.

## Using VIDEPE

- [Getting started](getting-started.md): go through VIDEPE once, from loading files to saving your view
- [Scenes](scenes.md): save which files are open and how they're shown, and open the same view again later
- [Montage Editor](montage-editor.md): pick or build a montage, re-reference channels, set filters per row, and load and save montage files
- [Filtering](filtering.md): set the EEG filters, and the filter details for a methods section
- [Electrical Source Imaging (ESI)](esi.md): show the sources of a moment in the EEG, read the result, make the inverse solution file, and describe it in a methods section
- [Channel mapping](channel-mapping.md): check whether VIDEPE recognises your recording's channel names, or add a new EEG cap (the second part is for developers)
- [VIDEPE from Shanoir](shanoir.md): open an examination, see what VIDEPE loads from it, and why files are skipped
- [Known issues](known-issues.md): problems that aren't fixed yet, and what you can do about them

## Working on the code

- [Maintaining VIDEPE](maintaining.md): how changes get in, how to release a version, and what is still open
- [EEG viewer](eeg-viewer.md): how recordings, montages, the topography and ESI work, and how to add a recording format or a montage
- [Filtering](filtering-development.md): how the filters are designed, combined and run
- [Scenes](scenes-development.md): how scenes are saved and opened
- [BIDS datasets](bids-datasets.md): how a dropped dataset is read, and what the selection screen offers
- [Neuroimaging viewer](neuroimaging-viewer.md): how a file becomes a layer, and how to add a format or a kind of layer
- [Shanoir code](../src/shanoir/README.md): how VIDEPE signs in to Shanoir and loads an examination, file by file

## Opening VIDEPE from other software

- [From your own app](host-app-integration.md): open EEG and imaging files from your app in VIDEPE
- [From Shanoir](shanoir-integration.md): how the **View in VIDEPE** button works and is set up, for the Shanoir-ng team
