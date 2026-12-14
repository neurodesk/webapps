# `@neurodesk/read-mapper`

Portable command-line interface for minimizer seed-and-extend read mapping on small amplicon, viral, and plasmid references, exporting coordinate-sorted BAM, BAI, and SAM, backed by `@neurodesk/genomics-core`.

```bash
read-mapper reads.fq ref.fa results --offline
read-mapper self-check
```

Writes `<stem>.bam`, `<stem>.bam.bai`, `<stem>.sam`, and `<stem>_mapping_summary.json`. For research use only.
