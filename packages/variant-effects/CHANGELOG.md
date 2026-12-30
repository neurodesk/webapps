# @neurodesk/variant-effects

## 0.2.20261230

### Minor Changes

- 6ced0e0: Add shared immediate post-load input previews (`@neurodesk/genomics-core/preview`) across all 20 Genomics webapps (direct canvas preview for fast viewers `plasmid-map`, `sanger-trace`, `tree-view`, `seq-align`, and `genome-tracks`, plus bounded parsed summary/table previews for the remaining 15 apps), add `.nd-wrap-words` to `renderDataTable` in `@neurodesk/genomics-core/report`, fix `PASS filter only` excluding `FILTER='.'` records in `variants-effects.js`, resolve shared canvas plotting/axis/label-collision/GFF3-transcript-grouping/log-scale/hover defects across `plots*.js`, and fix app-level view targets, status updates, warning visibility, window pan controls, and depth scale selection.
- 2ecbbc9: Add hardened `@neurodesk/genomics-core/cli-io` output locking and atomic publication helpers plus eight portable standalone Node CLIs (`fastq-qc`, `vcf-inspect`, `coverage-qc`, `variant-effects`, `interval-tools`, `expression-de`, `read-mapper`, `plasmid-verify`) with offline validation scripts and native release workflows.

### Patch Changes

- Updated dependencies [959fc5c]
- Updated dependencies [982e4ae]
- Updated dependencies [17134d3]
- Updated dependencies [22265bc]
- Updated dependencies [6d55e93]
- Updated dependencies [6ced0e0]
- Updated dependencies [660fa9c]
- Updated dependencies [2ecbbc9]
- Updated dependencies [143efd0]
- Updated dependencies [a17de10]
- Updated dependencies [4e438d0]
- Updated dependencies [0dc579c]
- Updated dependencies [b5c18c1]
  - @neurodesk/genomics-core@0.2.0

## 0.1.20261216
