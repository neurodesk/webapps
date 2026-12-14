# `@neurodesk/plasmid-verify`

Portable command-line interface for circular and linear plasmid verification from Sanger AB1 or FASTQ/FASTA reads, exporting consensus FASTA and feature-annotated discrepancy VCF/CSV, backed by `@neurodesk/genomics-core`.

```bash
plasmid-verify reads.fq ref.gb results --offline
plasmid-verify self-check
```

Writes `<stem>_consensus.fasta`, `<stem>_discrepancies.vcf`, `<stem>_discrepancies.csv`, and `<stem>_verification_summary.json`. For research use only.
