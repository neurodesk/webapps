# `@neurodesk/vcf-inspect`

Portable command-line interface for streaming VCF and BGZF `.vcf.gz` filtering, Ts/Tv calculation, and per-sample genotype summaries, backed by `@neurodesk/genomics-core`.

```bash
vcf-inspect variants.vcf.gz results --pass-only --offline
vcf-inspect self-check
```

Writes `<stem>_filtered.vcf`, `<stem>_variants.tsv`, and `<stem>_summary.json`. For research use only.
