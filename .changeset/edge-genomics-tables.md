---
"@neurodesk/genomics-core": patch
"volcano": patch
"spatial-map": patch
"gwas-view": patch
"cell-atlas": patch
"expression-de": patch
"expression-map": patch
---

Fix real-world genomics table, GWAS, spatial transcriptomics, and single-cell parsing issues:

- **Volcano & MA (`volcano`):** Detect R `write.table()` headers that omit the row-name column, reject genuinely ragged tables, and support European semicolon CSV files (`write.csv2`) with decimal commas.
- **GWAS View (`gwas-view`):** Filter PLINK regression covariate rows using the `TEST` column (keeping additive SNP tests only and reporting filtered counts), support whitespace-separated PLINK `.assoc` and REGENIE files, and skip leading `##` metadata lines (PGC).
- **Spatial Map (`spatial-map`):** Recognise headerless Space Ranger 1.x `tissue_positions_list.csv`, prefer `pxl_*_in_fullres` over `array_row`/`array_col` in Space Ranger 2+ `tissue_positions.csv` (scaling `array_row` by √3 when only array columns exist), and align R `write.table()` spatial expression matrices without a corner cell.
- **Cell Atlas (`cell-atlas`):** Exclude Seurat QC/metadata and non-numeric columns from gene expression while recognising `seurat_clusters`, validate MatrixMarket barcode/feature lengths (auto-transposing unambiguous cells × genes matrices), stream large `.mtx.gz` files directly into typed arrays up to 30M entries / 512 MB text with clear limit messages, and match Cell Ranger `projection.csv` and `clusters.csv` companions by header.
- **Expression DE & Expression Map (`expression-de`, `expression-map`):** Exclude non-numeric and genomic annotation columns (such as `gene_name` and `Length`) with a notice, detect R `write.table()` sample sheets without row-name headers, and parse European semicolon CSVs with decimal commas.
- Show analysis notices in the viewer summary bar and analysis log across all six apps.
