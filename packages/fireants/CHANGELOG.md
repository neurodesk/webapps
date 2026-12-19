# @neurodesk/fireants

## 0.6.20261219

### Minor Changes

- 18cbb2c: Add MRI scanner console `scanner.json` bindings (`apps/<id>/automation.json`) and structured `--report <file>` JSON artifact reporting to 10 additional portable CLIs (`ants`, `brainchomp`, `deface`, `edgereg`, `elastix`, `fireants`, `lst-ai`, `seedseg`, `spinalcordtoolbox`, `vesselboost`) for direct drop-in reuse on Philips PRIDE and GE SIGNAWorks consoles without rebuilding.

## 0.5.20261124

## 0.4.20261119

## 0.4.20261113

## 0.4.20261111

## 0.4.20261109

## 0.4.20261108

## 0.4.20261104

## 0.4.20261103

## 0.4.20261031

## 0.4.20261027

## 0.4.20261025

## 0.4.20261024

## 0.4.20261022

## 0.4.20261020

## 0.4.20261019

## 0.4.20261018

## 0.3.20261018

## 0.3.20261017

## 0.3.20261016

## 0.3.20261015

## 0.3.20261014

## 0.3.20261012

## 0.3.20261010

## 0.3.20261009

## 0.3.20261007

### Minor Changes

- 046ada7: Add the `fireants` command line. It runs the web app's CPU registration with Node, offers the Greedy and SyN presets and writes the web app's `<moving>_registered.nii.gz`. Portable Linux x64, Windows x64 and macOS arm64 archives bundle the Node runtime. Before release, each archive must reproduce the web app's own Greedy and SyN outputs on the pinned T1-to-MNI example voxel for voxel, on the fixed image's grid. The command line registers the given images: brain extract them first, for example with SynthStrip, until MindGrab has a Node runtime (#162). WebGPU stays in the web app.
