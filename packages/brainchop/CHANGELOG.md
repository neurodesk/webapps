# @neurodesk/brainchop

## 0.2.20261229

### Patch Changes

- Brainchop now returns scanner segmentations on the original image grid without offering conformed output. All options remain available in the web app, browser tools and command line.

## 0.2.20261219

### Minor Changes

- Add machine-readable `scanner.json` run contracts stamped into portable CLI archives, Ed25519-signed `scanner-catalog.json` generation/verification, static Linux ELF glibc/GLIBCXX baseline verification, structured `--report <file>` JSON output across all 12 scanner CLIs, `--classical-only` offline mode + `--report` for QSMbly, and the consolidated pure-Rust `exes/qiba-msk` CLI.
- 4522745: Add portable standalone Node.js CLIs (`exes/node-cli`) for Brain Tumour Report (`@neurodesk/tumour-report`), Brainchomp (`@neurodesk/brainchomp`), and Brainchop (`@neurodesk/brainchop`) with shared core packages, offline unit tests, scientific release validation checks, and cross-platform native release workflows.
