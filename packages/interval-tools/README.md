# `@neurodesk/interval-tools`

Portable command-line interface for BED/GFF3 genomic interval intersect, merge, subtract, complement, and Jaccard algebra, backed by `@neurodesk/genomics-core`.

```bash
interval-tools a.bed b.bed results --op intersect --offline
interval-tools a.bed hg38.genome results --op complement --offline
interval-tools self-check
```

BED and GFF tracks stream from disk. The parser reports a warning when it stops at 250,000 intervals per input. Results then cover only those intervals. If a track exceeds 256 MiB unpacked before reaching that cap, the parser stops with an error. Subset large tracks before processing for complete results.

For `--op complement`, an optional second positional `.genome`, `.sizes`, or `.fai` file supplies chromosome lengths; without it, complement runs over observed spans. Writes `<stem>_<op>.bed`, `<stem>_<op>_by_chrom.csv`, and `<stem>_summary.json`. For research use only.
