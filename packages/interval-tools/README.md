# `@neurodesk/interval-tools`

Portable command-line interface for BED/GFF3 genomic interval intersect, merge, subtract, complement, and Jaccard algebra, backed by `@neurodesk/genomics-core`.

```bash
interval-tools a.bed b.bed results --op intersect --offline
interval-tools self-check
```

Writes `<stem>_<op>.bed`, `<stem>_<op>_by_chrom.csv`, and `<stem>_summary.json`. For research use only.
