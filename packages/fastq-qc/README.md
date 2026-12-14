# `@neurodesk/fastq-qc`

Portable command-line interface for FASTQ and multi-member `.fastq.gz` sequencing quality control, backed by `@neurodesk/genomics-core`.

```bash
fastq-qc reads.fastq.gz results --offline
fastq-qc self-check
```

Writes `<stem>_fastq_qc.json` and `<stem>_per_base_qc.tsv`. For research use only.
