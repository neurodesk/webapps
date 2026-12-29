# @neurodesk/stitching

## 0.3.20261230

### Minor Changes

- 06f314d: Add portable standalone command-line packages (via `exes/node-cli`) for six microscopy apps:
  `lightsheet-atlas`, `calcium-imaging`, `neuromorph`, `stitching`, `microscope-qc`, and `histo2mri`,
  sharing each app's scientific core between the web application and CLI.

### Patch Changes

- 4e0011e: Fix microscopy analysis edge cases across seven apps:

  - **FRAP Kinetics**: detect unbracketed time units in table headers (such as `Time ms`, `Time, ms`, `t/ms`, and `Time in minutes`) while keeping bracketed units and `_unit` qualifiers (such as `Time_ms (relative)`), warn when seconds are assumed or units conflict, and read semicolon- or tab-delimited tables that use decimal commas; tables whose commas could be thousands separators (such as `1,020`) are refused with a message.
  - **Spot detection**: keep floating-point candidate thresholds when the LoG response of a 0–1 scaled float stack is below 1 instead of collapsing the automatic elbow threshold to 0.
  - **StarDist**: refuse float images containing `NaN` or infinite pixels before normalization and inference.
  - **Tile stitching**: show a visible warning in the status bar, output panel, pairs report, and provenance when unlinked tile groups keep their approximate layout positions.
  - **Light-sheet atlas**: refuse registration when a small voxel size collapses any axis below 10 atlas voxels, and warn when physical stack dimensions are below 3 mm.
  - **micro-sam**: read 2D TIFF pixel sizes (ImageJ and OME-TIFF) and preserve them in exported 2D label TIFFs, using `nm` units for sub-nanometre electron-microscopy pixel sizes so the 32-bit TIFF resolution tag does not overflow.
  - **Microscope QC**: clear voxel-size and optics fields that came from the previous file's metadata when loading a file that does not record them, while preserving user-entered values and explicitly supplied automation parameters.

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
