---
"@neurodesk/genomics-core": minor
"read-mapper": minor
"expression-de": minor
"genome-tracks": minor
"vcf-inspect": minor
"coverage-qc": minor
"plasmid-verify": minor
"volcano": minor
"gwas-view": minor
"expression-map": minor
"cell-atlas": minor
"spatial-map": minor
"block-map": minor
"variant-effects": patch
---

Add cross-app genomics handoffs (`createHandoffActions` using `@neurodesk/webapp-components/handoff`) across 6 pipeline sender apps (`read-mapper` → `coverage-qc`/`genome-tracks`, `expression-de` → `volcano`, `genome-tracks` → `interval-tools`, `vcf-inspect` → `variant-effects`, `coverage-qc` → `genome-tracks`, `plasmid-verify` → `plasmid-map`/`vcf-inspect`) and shared interactive canvas hover inspection (`setCanvasHitRegions`, `findCanvasHit`, `bindCanvasHoverInspector`) across 8 genomics plot apps (`volcano`, `gwas-view`, `expression-de`, `genome-tracks`, `expression-map`, `cell-atlas`, `spatial-map`, `block-map`). Also align `variant-effects` example parameter keys with its automation contract (`impactFilter`, `geneQuery`).
