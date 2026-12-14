# `@neurodesk/variant-effects`

Portable command-line interface for summarizing Ensembl VEP (`CSQ`) and SnpEff (`ANN`) Sequence Ontology variant consequences, backed by `@neurodesk/genomics-core`.

```bash
variant-effects vep.vcf.gz results --impact HIGH --offline
variant-effects self-check
```

Writes `<stem>_effects.csv` and `<stem>_effects_summary.json`. For research use only.
