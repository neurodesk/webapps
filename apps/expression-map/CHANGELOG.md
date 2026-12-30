# expression-map

## 0.2.20261230

### Minor Changes

- 6d55e93: Add cross-app genomics handoffs (`createHandoffActions` using `@neurodesk/webapp-components/handoff`) across 6 pipeline sender apps (`read-mapper` → `coverage-qc`/`genome-tracks`, `expression-de` → `volcano`, `genome-tracks` → `interval-tools`, `vcf-inspect` → `variant-effects`, `coverage-qc` → `genome-tracks`, `plasmid-verify` → `plasmid-map`/`vcf-inspect`) and shared interactive canvas hover inspection (`setCanvasHitRegions`, `findCanvasHit`, `bindCanvasHoverInspector`) across 8 genomics plot apps (`volcano`, `gwas-view`, `expression-de`, `genome-tracks`, `expression-map`, `cell-atlas`, `spatial-map`, `block-map`). Also align `variant-effects` example parameter keys with its automation contract (`impactFilter`, `geneQuery`).
- a17de10: Add Wave 2 genomics visualization and analysis webapps (`genome-tracks`, `expression-map`, `tree-view`, `interval-tools`, `primer-check`, and `seq-align`) along with shared interval algebra, expression clustering/PCA, Newick phylogeny, SantaLucia/Owczarzy primer thermodynamics, and MSA conservation modules in `@neurodesk/genomics-core`.

### Patch Changes

- 17134d3: Fix real-world genomics table, GWAS, spatial transcriptomics, and single-cell parsing issues:

  - **Volcano & MA (`volcano`):** Detect R `write.table()` headers that omit the row-name column (including tables with leading NA rows or explicit `gene` columns), preserve trailing header delimiters, short rows, and unquoted description commas while rejecting unalignable R-width tables, recognize Seurat `FindMarkers`/`FindAllMarkers` columns, and support European semicolon CSV files (`write.csv2`) with decimal commas.
  - **GWAS View (`gwas-view`):** Filter PLINK regression covariate rows using the `TEST` column (preferring main-effect additive SNP tests including method suffixes such as `ADD-FIRTH`/`ADD-SPA`/`ADD-WGR-*`, falling back to a single genetic model such as `TREND`/`ALLELIC`/`DOM`/`REC`/`GENO` with a notice when no additive rows exist, rejecting covariate-only files, and reporting filtered counts), support whitespace-separated PLINK `.assoc` and REGENIE files, align R `write.table()` (`qqman`) headers, and skip leading `##` metadata lines (PGC).
  - **Spatial Map (`spatial-map`):** Recognise headerless Space Ranger 1.x `tissue_positions_list.csv`, prefer `pxl_*_in_fullres` over `array_row`/`array_col` in Space Ranger 2+ `tissue_positions.csv` (scaling `array_row` by √3 when only array columns exist), and align R `write.table()` spatial expression matrices without a corner cell.
  - **Cell Atlas (`cell-atlas`):** Exclude Seurat QC/metadata and non-numeric columns from gene expression while recognising `seurat_clusters`, validate MatrixMarket barcode/feature lengths (auto-transposing unambiguous cells × genes matrices), stream large `.mtx.gz` files directly into typed arrays up to 30M entries / 512 MB text with clear limit messages, and match Cell Ranger `projection.csv` and `clusters.csv` companions by header.
  - **Expression DE & Expression Map (`expression-de`, `expression-map`):** Exclude non-numeric and genomic annotation columns (such as `gene_name` and `Length`) with a notice, detect R `write.table()` sample sheets without row-name headers, and parse European semicolon CSVs with decimal commas.
  - Show analysis notices in the viewer summary bar and analysis log across all six apps.

- d37c324: Fix shared file reading, page-drop routing, and progress-bar edge cases across webapps:

  - Decode big-endian 16/32-bit horizontal-predictor (predictor 2) and float floating-point-predictor (predictor 3) TIFFs accurately instead of corrupting pixels.
  - Convert 8-bit YCbCr and 4-ink CMYK (`InkSet` 1) TIFF pages (including JPEG-compressed H&E slides) to RGB planes in `openTiffPlanes`, keep CIELab and custom/multi-ink separated TIFFs as raw sample planes, and refuse non-JPEG chroma-subsampled YCbCr cleanly.
  - Scale `writeTiffStack` X/YResolution denominators by powers of ten so sub-nanometre electron microscopy pixel sizes round-trip without uint32 overflow while keeping normal TIFF output byte-identical.
  - Report unsupported 1-bit bilevel TIFF masks as 1-bit rather than 0-bit.
  - Read JPEG EXIF orientation so portrait/rotated phone photos load upright instead of failing with a header dimension mismatch.
  - Treat unspecified NIfTI spatial units (`xyzt_units = 0`, nibabel/MATLAB default) as millimetres with a report warning, accept single-slice 3D/2D NIfTI volumes and NaN background voxels in quantitative apps, and report truncated `.nii.gz` files clearly instead of "Failed to fetch" or "Invalid image size".
  - Show truncated NIfTI load errors in MuscleMap and SeedSeg and keep Run disabled until a valid image loads.
  - Route multi-contrast page drops by BIDS/clinical contrast filename (`data-contrast`) in BISON and LST-AI, and accept two dropped files together in Interval Tools and Expression Map.
  - Stop indeterminate footer progress animations when a load fails or ends without `end()`.
  - Accept transposed `N × 3` bvec tables, comma-separated gradient files, and `NaN` directions on `b0` volumes in the shared diffusion gradient parsers and DWI2TRX.

- 6ced0e0: Add shared immediate post-load input previews (`@neurodesk/genomics-core/preview`) across all 20 Genomics webapps (direct canvas preview for fast viewers `plasmid-map`, `sanger-trace`, `tree-view`, `seq-align`, and `genome-tracks`, plus bounded parsed summary/table previews for the remaining 15 apps), add `.nd-wrap-words` to `renderDataTable` in `@neurodesk/genomics-core/report`, fix `PASS filter only` excluding `FILTER='.'` records in `variants-effects.js`, resolve shared canvas plotting/axis/label-collision/GFF3-transcript-grouping/log-scale/hover defects across `plots*.js`, and fix app-level view targets, status updates, warning visibility, window pan controls, and depth scale selection.
- 287fd8d: Add compact, openly licensed real public biological examples (NCBI GenBank pUC19, NCBI RefSeq SARS-CoV-2 + ENA Illumina MiSeq reads `SRR11140744` from `PRJNA607948`, Biopython ABI 3730 `.ab1` and _Opuntia_ chloroplast `rpl16` intron ClustalW MSA, Ensembl GRCh38 `TP53` GFF3/BED/live-VEP VCF/Compara tree, and NCBI GEO `GSE52778` 800-gene airway smooth muscle RNA-seq counts/design/DE) alongside existing synthetic validation fixtures across 14 genomics apps, pinned on Hugging Face and registered for offline bundles with Example data citations.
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

## 0.1.20261216

### Patch Changes

- Keep only public, measured inputs in the example menu and offline inventory.
