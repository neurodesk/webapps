# @neurodesk/elastix

## 0.6.20261219

### Minor Changes

- 18cbb2c: Add MRI scanner console `scanner.json` bindings (`apps/<id>/automation.json`) and structured `--report <file>` JSON artifact reporting to 10 additional portable CLIs (`ants`, `brainchomp`, `deface`, `edgereg`, `elastix`, `fireants`, `lst-ai`, `seedseg`, `spinalcordtoolbox`, `vesselboost`) for direct drop-in reuse on Philips PRIDE and GE SIGNAWorks consoles without rebuilding.

## 0.5.20261124

## 0.5.20261119

## 0.5.20261113

## 0.5.20261111

## 0.5.20261110

## 0.5.20261109

## 0.5.20261108

## 0.5.20261104

## 0.5.20261103

## 0.5.20261031

## 0.5.20261027

## 0.5.20261025

## 0.5.20261024

## 0.5.20261022

## 0.5.20261020

## 0.5.20261019

## 0.5.20261018

## 0.4.20261018

## 0.4.20261017

### Minor Changes

- Add registered-image OME-TIFF export in the browser and command line using one shared fiff writer. Preserve float32 pixels on the selected registration grid, spacing and stationary input units. Explain when TIFF is unavailable because the pinned writer cannot retain the image origin, direction or unknown units.

### Patch Changes

- d7d3420: Bind OME-TIFF export calibration to the selected Image and its verified local TIFF directories or SubIFDs. Parse original XML with namespace semantics and strict numbers. Preserve valid quoting and character references at TIFF import, refuse unknown explicit units and calibration disagreements, and ignore positions on unselected Images. Keep alternate outputs when TIFF is unsafe. Registration grids with conflicting multi-image metadata remain unchanged and are documented.

  Require a local TiffData element for directory association. Metadata-only Images cannot supply another Image's calibration, even when their plane counts match the file. Preserve mapping defaults for an existing empty TiffData element and verified reduced-resolution SubIFDs.

- Refuse OME-TIFF export when the selected TIFF Image's original physical sizes are unknown or its Plane positions cannot be preserved. Keep schema-default micrometer units for known sizes and normalize supported length symbols, including pm and Å. Preserve required CLI outputs after optional TIFF encoder or partial-write failures, and cover cancellation during compression.

## 0.3.20261017

### Patch Changes

- b0797ba: Fix `elastix-register --parameter-file` by passing the file paths in the ITK reader's `parameterFiles` options object. Custom parameter files and chains now load and run instead of failing before registration.

## 0.3.20261016

## 0.3.20261015

## 0.3.20261014

### Minor Changes

- d926b19: Add the `elastix-register` command line: `elastix-register MOVING FIXED OUTPUT_DIR [--method rigid|affine|bspline]` runs the web app's presets in Node with the same ITK-Wasm elastix 2.1.0 pipelines, read from the installed packages rather than a CDN, and writes the web app's downloads: the registered NIfTI, the chained TransformParameters TOML files, the ITK HDF5 transform and the OME-Zarr RFC-5 transform. It reads NIfTI, ITK formats, TIFF/OME-TIFF and OME-Zarr `.ozx`, and accepts elastix parameter files instead of a preset. The presets, float32 cast, parameter-file chain, source handling and transform estimate now live in `@neurodesk/elastix`, which the web app imports. Portable archives for Linux x64 and Windows x64 and a signed macOS installer run offline; their release check holds every output of every preset to the web app's own downloads of the pinned example. B-spline runs no longer offer the ITK HDF5 transform: transform-io 1.1.0 cannot write a B-spline transform and crashed the tab.
