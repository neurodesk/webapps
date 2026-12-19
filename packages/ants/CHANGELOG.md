# @neurodesk/ants

## 0.7.20261219

### Minor Changes

- 18cbb2c: Add MRI scanner console `scanner.json` bindings (`apps/<id>/automation.json`) and structured `--report <file>` JSON artifact reporting to 10 additional portable CLIs (`ants`, `brainchomp`, `deface`, `edgereg`, `elastix`, `fireants`, `lst-ai`, `seedseg`, `spinalcordtoolbox`, `vesselboost`) for direct drop-in reuse on Philips PRIDE and GE SIGNAWorks consoles without rebuilding.

## 0.6.20261212

## 0.6.20261124

## 0.5.20261119

## 0.5.20261113

## 0.5.20261111

## 0.5.20261109

## 0.5.20261108

## 0.5.20261104

## 0.5.20261103

## 0.5.20261031

## 0.5.20261027

## 0.5.20261025

## 0.5.20261024

### Patch Changes

- Updated dependencies
  - @neurodesk/registration@0.1.2

## 0.5.20261022

## 0.5.20261020

## 0.5.20261019

## 0.5.20261018

## 0.4.20261018

## 0.4.20261017

## 0.4.20261016

## 0.4.20261015

## 0.4.20261014

## 0.4.20261012

## 0.4.20261010

### Patch Changes

- Updated dependencies
  - @neurodesk/registration@0.1.1

## 0.4.20261009

### Minor Changes

- b4d7594: Add the `ants` command line: `ants MOVING FIXED OUTPUT_DIR` runs the web app's `register` operation in Node with the same ANTs 2.6.2 WebAssembly kernel and ANTsPy `SyN` schedule, and writes the web app's four downloads under the same names. Portable archives for Linux x64 and Windows x64 and a signed macOS installer run offline. Their release check registers the pinned 1 mm example and requires every output to match the web app's own downloads voxel for voxel. MindGrab brain extraction is not included until #162.
