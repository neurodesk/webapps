# @neurodesk/interval-tools

## 0.2.20261230

### Minor Changes

- 2ecbbc9: Add hardened `@neurodesk/genomics-core/cli-io` output locking and atomic publication helpers plus eight portable standalone Node CLIs (`fastq-qc`, `vcf-inspect`, `coverage-qc`, `variant-effects`, `interval-tools`, `expression-de`, `read-mapper`, `plasmid-verify`) with offline validation scripts and native release workflows.

### Patch Changes

- 22265bc: Fix phylogenetic tree, interval, genome track, and synteny edge cases:

  - **Tree View**: preserve IQ-TREE `a/b` and GTDB `number:taxon` branch supports on their exact splits during rerooting, keep missing terminal branch lengths unset (ASTRAL-III layout) with a warning on midpoint rooting, read NEXUS `TREES` files with `TRANSLATE` blocks, warn when files contain multiple trees, handle R `write.table()` row-name metadata headers and `;` delimiters, and surface notices in the status bar and console.
  - **Interval Tools & Genome Tracks**: accept R scientific-notation integer coordinates (`1e+05`) while rejecting fractional or malformed coordinates, stream large plain/gzipped BED/GFF/GTF/bedGraph tracks up to the interval cap with readable MB size limits, match `chr`-prefix chromosome naming styles (`22` vs `chr22`, `MT` vs `chrM`) with a notice (and warn when tracks share no chromosomes), and show substitution notices in the Genome Tracks status bar.
  - **Block Map**: keep minimap2 primary inversion alignments (`tp:A:I`) when "Primary only" is enabled and surface warnings in the status bar.

- b5c18c1: Volcano reads Scanpy results on their original log2 scale and warns when repeated genes from several groups or clusters appear on one plot.

  Table previews, count matrices and tree metadata share R row-name detection, and Spatial Map keeps row numbers out of the gene list. NEXUS trees handle mixed numeric and named taxa. Plasmid reports explain uncertainty in structural alerts and insertion boundaries.

  Interval Tools streams both input tracks from disk and keeps the existing parser limits.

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
