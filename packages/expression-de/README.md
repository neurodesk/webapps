# `@neurodesk/expression-de`

Portable command-line interface for RNA-seq raw-count differential expression with median-of-ratios normalization, empirical Bayes moderated t-testing, and Benjamini-Hochberg FDR, backed by `@neurodesk/genomics-core`.

```bash
expression-de counts.tsv design.tsv out --offline
expression-de self-check
```

Writes `<stem>_de_results.csv` and `<stem>_de_summary.json`. For research use only.
