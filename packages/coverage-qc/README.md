# `@neurodesk/coverage-qc`

Portable command-line interface for BAM+BAI sequencing depth, breadth-of-coverage, and BED target QC, backed by `@neurodesk/genomics-core`.

```bash
coverage-qc reads.bam reads.bam.bai targets.bed results --offline
coverage-qc self-check
```

Writes `<stem>_coverage.csv` and `<stem>_coverage_summary.json`. For research use only.
