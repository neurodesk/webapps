# spatial-map

## 0.2.20261230

### Minor Changes

- 6d55e93: Add cross-app genomics handoffs (`createHandoffActions` using `@neurodesk/webapp-components/handoff`) across 6 pipeline sender apps (`read-mapper` → `coverage-qc`/`genome-tracks`, `expression-de` → `volcano`, `genome-tracks` → `interval-tools`, `vcf-inspect` → `variant-effects`, `coverage-qc` → `genome-tracks`, `plasmid-verify` → `plasmid-map`/`vcf-inspect`) and shared interactive canvas hover inspection (`setCanvasHitRegions`, `findCanvasHit`, `bindCanvasHoverInspector`) across 8 genomics plot apps (`volcano`, `gwas-view`, `expression-de`, `genome-tracks`, `expression-map`, `cell-atlas`, `spatial-map`, `block-map`). Also align `variant-effects` example parameter keys with its automation contract (`impactFilter`, `geneQuery`).
- 4e438d0: Add Wave 3 genomics catalogue apps (`coverage-qc`, `cell-atlas`, `variant-effects`, `block-map`, `spatial-map`), upgrade `genome-tracks` with local random-access BigWig, Tabix VCF, and BAM+BAI readers, and add Wave 3 binary/indexed, single-cell, spatial, VEP/SnpEff, and PAF synteny modules to `@neurodesk/genomics-core`.

### Patch Changes

- 17134d3: Fix real-world genomics table, GWAS, spatial transcriptomics, and single-cell parsing issues:

  - **Volcano & MA (`volcano`):** Detect R `write.table()` headers that omit the row-name column (including tables with leading NA rows or explicit `gene` columns), preserve trailing header delimiters, short rows, and unquoted description commas while rejecting unalignable R-width tables, recognize Seurat `FindMarkers`/`FindAllMarkers` columns, and support European semicolon CSV files (`write.csv2`) with decimal commas.
  - **GWAS View (`gwas-view`):** Filter PLINK regression covariate rows using the `TEST` column (preferring main-effect additive SNP tests including method suffixes such as `ADD-FIRTH`/`ADD-SPA`/`ADD-WGR-*`, falling back to a single genetic model such as `TREND`/`ALLELIC`/`DOM`/`REC`/`GENO` with a notice when no additive rows exist, rejecting covariate-only files, and reporting filtered counts), support whitespace-separated PLINK `.assoc` and REGENIE files, align R `write.table()` (`qqman`) headers, and skip leading `##` metadata lines (PGC).
  - **Spatial Map (`spatial-map`):** Recognise headerless Space Ranger 1.x `tissue_positions_list.csv`, prefer `pxl_*_in_fullres` over `array_row`/`array_col` in Space Ranger 2+ `tissue_positions.csv` (scaling `array_row` by √3 when only array columns exist), and align R `write.table()` spatial expression matrices without a corner cell.
  - **Cell Atlas (`cell-atlas`):** Exclude Seurat QC/metadata and non-numeric columns from gene expression while recognising `seurat_clusters`, validate MatrixMarket barcode/feature lengths (auto-transposing unambiguous cells × genes matrices), stream large `.mtx.gz` files directly into typed arrays up to 30M entries / 512 MB text with clear limit messages, and match Cell Ranger `projection.csv` and `clusters.csv` companions by header.
  - **Expression DE & Expression Map (`expression-de`, `expression-map`):** Exclude non-numeric and genomic annotation columns (such as `gene_name` and `Length`) with a notice, detect R `write.table()` sample sheets without row-name headers, and parse European semicolon CSVs with decimal commas.
  - Show analysis notices in the viewer summary bar and analysis log across all six apps.

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 6ced0e0: Add shared immediate post-load input previews (`@neurodesk/genomics-core/preview`) across all 20 Genomics webapps (direct canvas preview for fast viewers `plasmid-map`, `sanger-trace`, `tree-view`, `seq-align`, and `genome-tracks`, plus bounded parsed summary/table previews for the remaining 15 apps), add `.nd-wrap-words` to `renderDataTable` in `@neurodesk/genomics-core/report`, fix `PASS filter only` excluding `FILTER='.'` records in `variants-effects.js`, resolve shared canvas plotting/axis/label-collision/GFF3-transcript-grouping/log-scale/hover defects across `plots*.js`, and fix app-level view targets, status updates, warning visibility, window pan controls, and depth scale selection.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [959fc5c]
- Updated dependencies [a72c04c]
- Updated dependencies [982e4ae]
- Updated dependencies [17134d3]
- Updated dependencies [22265bc]
- Updated dependencies [d37c324]
- Updated dependencies [6d55e93]
- Updated dependencies [6ced0e0]
- Updated dependencies [660fa9c]
- Updated dependencies [2ecbbc9]
- Updated dependencies [143efd0]
- Updated dependencies [a17de10]
- Updated dependencies [4e438d0]
- Updated dependencies [0dc579c]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [b5c18c1]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/genomics-core@0.2.0

## 0.1.20261214

### Patch Changes

- Map five genes in a 10x Visium mouse brain section and identify spots without domain labels as unassigned.
