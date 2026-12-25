---
"@neurodesk/frap-kinetics": patch
"frap-kinetics": patch
"@neurodesk/spot-detection": patch
"spot-detection": patch
"@neurodesk/stardist": patch
"stardist": patch
"@neurodesk/stitching": patch
"stitching": patch
"@neurodesk/lightsheet-atlas": patch
"lightsheet-atlas": patch
"microsam": patch
"microscope-qc": patch
---

Fix microscopy analysis edge cases across seven apps:

- **FRAP Kinetics**: detect unbracketed time units in table headers (such as `Time ms`, `Time, ms`, `t/ms`, and `Time in minutes`) while keeping bracketed units and `_unit` qualifiers (such as `Time_ms (relative)`), warn when seconds are assumed or units conflict, and read semicolon- or tab-delimited tables that use decimal commas; tables whose commas could be thousands separators (such as `1,020`) are refused with a message.
- **Spot detection**: keep floating-point candidate thresholds when the LoG response of a 0–1 scaled float stack is below 1 instead of collapsing the automatic elbow threshold to 0.
- **StarDist**: refuse float images containing `NaN` or infinite pixels before normalization and inference.
- **Tile stitching**: show a visible warning in the status bar, output panel, pairs report, and provenance when unlinked tile groups keep their approximate layout positions.
- **Light-sheet atlas**: refuse registration when a small voxel size collapses any axis below 10 atlas voxels, and warn when physical stack dimensions are below 3 mm.
- **micro-sam**: read 2D TIFF pixel sizes (ImageJ and OME-TIFF) and preserve them in exported 2D label TIFFs, using `nm` units for sub-nanometre electron-microscopy pixel sizes so the 32-bit TIFF resolution tag does not overflow.
- **Microscope QC**: clear voxel-size and optics fields that came from the previous file's metadata when loading a file that does not record them, while preserving user-entered values and explicitly supplied automation parameters.
