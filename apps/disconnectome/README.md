# Disconnectome (web)

Score which white-matter bundles a lesion disconnects. The app intersects a lesion map with a
population tractography atlas and reports, per bundle, the fraction of streamlines passing
through the lesion. Everything runs in the browser: the arithmetic is `exes/nii2tvx` compiled
to WebAssembly, through `@neurodesk/nii2tvx`.

## Two atlases

| | bundles | TVX (gzipped) | display TRX |
| --- | --- | --- | --- |
| ENIGMA Symmetric, the default | 65 | 7.9 MB | 2.4 MB |
| HCP1065 population-averaged | 87 | 21.8 MB | 18.9 MB |

They are different parcellations, not two measurements of one thing: the bundle names do not
correspond and neither do the counts, so switching atlas discards the current result rather
than recolouring it. The saved TSV carries the atlas in its filename for the same reason.

Both are built on the same MNI152 1 mm grid, so the lesion requirement below does not change
with the choice. The ENIGMA TVX is built from that atlas's `MNI152_1mm/Full/trk`, not the 2 mm
set: `nii2tvx` walks every voxel a segment crosses, so 2 mm chords cut corners and visit voxels
the streamline never enters, which inflated a small deep lesion's score from 0.0034 to 0.0078.

## The workflow

1. Choose an example pair, or drop a lesion map with an optional anatomical scan.
   NIfTI files and complete DICOM series are accepted; DICOM is converted locally. The smaller
   NIfTI is taken as the lesion, since a mask compresses far smaller than the scan it was drawn
   on; a name containing `lesion`, `mask` or `roi` settles it outright. With no anatomical
   scan, the MNI152NLin6Asym 1 mm template stands in as the backdrop.
2. Look at the lesion in red at 70 % over the scan.
3. **Generate disconnectome** downloads the chosen atlas once (cached afterwards, and each
   atlas is kept open in the worker so switching back is free) and scores every bundle in
   about 60 ms.
4. The bundles appear coloured by viridis over their damage. The slider hides bundles below a
   threshold and re-spreads the ramp from the threshold to 100 %, so raising it uses the whole
   colormap on what remains. A clip plane opens the volume: without it the opaque 3D render
   hides every bundle inside the brain.
5. **Download disconnectome (.tsv)** writes the command-line tool's own table, byte for byte.

## Numbers and picture come from different files

Fractions are computed on the full-resolution atlas, so a browser result equals `nii2tvx` on
the command line to six significant digits; the e2e suite asserts exactly that against the
CLI's committed output. The streamlines drawn are a separate, decimated file — 20 % of each HCP1065
bundle (18.9 MB), or ENIGMA's own Sparse set of 226 per bundle (2.4 MB), both thinned to 3 mm
point spacing. Do not count fibres on screen and expect the reported fraction.

## Grid

A lesion must be on the atlas grid, MNI152NLin6Asym 1 mm, 182 × 218 × 182, sform. Anything else is
refused with the reason and instructions to register it to the MNI152NLin6Asym 1 mm
template first. The app never resamples a lesion silently.

```bash
pnpm --filter disconnectome dev
pnpm --filter disconnectome test
pnpm --filter disconnectome lint
pnpm --filter disconnectome build
pnpm --filter disconnectome test:e2e          # shell and refusal paths, no large downloads
DISCONNECTOME_LIVE_DATA=1 pnpm --filter disconnectome test:e2e   # adds the real atlas run
```

Assets are pinned by commit in `models/disconnectome.manifest.json`; `exes/nii2tvx/scripts/repoint_manifest.sh`
re-pins them after an upload. The example pairs are declared in `examples.json`, which the shared
`nd-example-selector` downloads and checksums, and which `scripts/lock-example-assets.mjs` mirrors
into the offline inventory.

## Command line

The portable `disconnectome` command writes this app's TSV download, byte for byte, for a lesion
on a computer without a browser or network, with either atlas. See the "Command line" section of
`packages/nii2tvx/README.md`.

## Agent automation

The `analyze` automation operation accepts an explicit `lesion` and optional `anatomical` image, each as NIfTI or DICOM. The lesion must use the MNI152 1 mm atlas grid; no registration is implied. `atlas` selects `enigma` or `hcp1065`. The shared interface handler runs the query worker and returns the exact CLI-compatible TSV, atlas checksum and per-bundle fractions. The registered image viewer exposes its slice/3D tabs and measured bundle regions. Its decimated display tracts remain distinct from the full-resolution query atlas. Cancellation terminates the query worker.
