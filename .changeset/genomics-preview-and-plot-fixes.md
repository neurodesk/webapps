---
"@neurodesk/genomics-core": minor
"@neurodesk/variant-effects": minor
"fastq-qc": patch
"vcf-inspect": patch
"sanger-trace": patch
"plasmid-map": patch
"volcano": patch
"gwas-view": patch
"genome-tracks": patch
"expression-map": patch
"tree-view": patch
"interval-tools": patch
"primer-check": patch
"seq-align": patch
"coverage-qc": patch
"cell-atlas": patch
"variant-effects": patch
"block-map": patch
"spatial-map": patch
"read-mapper": patch
"plasmid-verify": patch
"expression-de": patch
---

Add shared immediate post-load input previews (`@neurodesk/genomics-core/preview`) across all 20 Genomics webapps (direct canvas preview for fast viewers `plasmid-map`, `sanger-trace`, `tree-view`, `seq-align`, and `genome-tracks`, plus bounded parsed summary/table previews for the remaining 15 apps), add `.nd-wrap-words` to `renderDataTable` in `@neurodesk/genomics-core/report`, fix `PASS filter only` excluding `FILTER='.'` records in `variants-effects.js`, resolve shared canvas plotting/axis/label-collision/GFF3-transcript-grouping/log-scale/hover defects across `plots*.js`, and fix app-level view targets, status updates, warning visibility, window pan controls, and depth scale selection.
