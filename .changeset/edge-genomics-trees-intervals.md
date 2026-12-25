---
"@neurodesk/genomics-core": patch
"@neurodesk/interval-tools": patch
"tree-view": patch
"interval-tools": patch
"genome-tracks": patch
"block-map": patch
---

Fix phylogenetic tree, interval, genome track, and synteny edge cases:

- **Tree View**: preserve IQ-TREE `a/b` and GTDB `number:taxon` branch supports on their exact splits during rerooting, keep missing terminal branch lengths unset (ASTRAL-III layout) with a warning on midpoint rooting, read NEXUS `TREES` files with `TRANSLATE` blocks, warn when files contain multiple trees, handle R `write.table()` row-name metadata headers and `;` delimiters, and surface notices in the status bar and console.
- **Interval Tools & Genome Tracks**: accept R scientific-notation integer coordinates (`1e+05`) while rejecting fractional or malformed coordinates, stream large plain/gzipped BED/GFF/GTF/bedGraph tracks up to the interval cap with readable MB size limits, match `chr`-prefix chromosome naming styles (`22` vs `chr22`, `MT` vs `chrM`) with a notice (and warn when tracks share no chromosomes), and show substitution notices in the Genome Tracks status bar.
- **Block Map**: keep minimap2 primary inversion alignments (`tp:A:I`) when "Primary only" is enabled and surface warnings in the status bar.
