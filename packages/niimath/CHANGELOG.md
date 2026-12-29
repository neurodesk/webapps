# @neurodesk/niimath

## 1.4.20261230

## 1.4.20261219

### Minor Changes

- Add Wave-4 MRI scanner console bindings (`scanner.json` + CLI `--report`) for `calmar`, `niimath`, `topofit`, and `vesselcharter`, and fix single-series `input.4d-dwi` scanner descriptors for `dwi2trx`, `hmc`, and `noddi` so all 32 scanner apps install cleanly in Philips PRIDE v0.3.1 and GE SIGNAWorks v0.2.1.

## 1.3.20261124

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
  - @neurodesk/node-drivers@0.4.0

## 1.3.20261119

## 1.3.20261113

## 1.3.20261111

## 1.3.20261110

## 1.3.20261109

## 1.3.20261108

## 1.3.20261104

## 1.3.20261103

### Patch Changes

- Updated dependencies [71881c8]
  - @neurodesk/node-drivers@0.3.2

## 1.3.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
  - @neurodesk/node-drivers@0.3.1

## 1.3.20261027

## 1.3.20261025

## 1.3.20261024

### Patch Changes

- Updated dependencies [5b5ff35]
  - @neurodesk/node-drivers@0.3.0

## 1.3.20261022

## 1.3.20261020

## 1.3.20261019

## 1.3.20261018

## 1.3.20261017

## 1.3.20261016

## 1.3.20261015

## 1.3.20261014

### Patch Changes

- 4df4334: Add a portable `niimath` command line for Linux, Windows and macOS. It runs the web app's `@niivue/niimath` 1.3.2 WebAssembly build, now pinned exactly in the app, so each output equals the app's download for the same image and command byte for byte; its release check runs the app's 14 commands on both pinned examples against the recorded browser downloads.
