# @neurodesk/genomics-core

## 0.2.0

### Minor Changes

- 6d55e93: Add cross-app genomics handoffs (`createHandoffActions` using `@neurodesk/webapp-components/handoff`) across 6 pipeline sender apps (`read-mapper` → `coverage-qc`/`genome-tracks`, `expression-de` → `volcano`, `genome-tracks` → `interval-tools`, `vcf-inspect` → `variant-effects`, `coverage-qc` → `genome-tracks`, `plasmid-verify` → `plasmid-map`/`vcf-inspect`) and shared interactive canvas hover inspection (`setCanvasHitRegions`, `findCanvasHit`, `bindCanvasHoverInspector`) across 8 genomics plot apps (`volcano`, `gwas-view`, `expression-de`, `genome-tracks`, `expression-map`, `cell-atlas`, `spatial-map`, `block-map`). Also align `variant-effects` example parameter keys with its automation contract (`impactFilter`, `geneQuery`).
- 6ced0e0: Add shared immediate post-load input previews (`@neurodesk/genomics-core/preview`) across all 20 Genomics webapps (direct canvas preview for fast viewers `plasmid-map`, `sanger-trace`, `tree-view`, `seq-align`, and `genome-tracks`, plus bounded parsed summary/table previews for the remaining 15 apps), add `.nd-wrap-words` to `renderDataTable` in `@neurodesk/genomics-core/report`, fix `PASS filter only` excluding `FILTER='.'` records in `variants-effects.js`, resolve shared canvas plotting/axis/label-collision/GFF3-transcript-grouping/log-scale/hover defects across `plots*.js`, and fix app-level view targets, status updates, warning visibility, window pan controls, and depth scale selection.
- 2ecbbc9: Add hardened `@neurodesk/genomics-core/cli-io` output locking and atomic publication helpers plus eight portable standalone Node CLIs (`fastq-qc`, `vcf-inspect`, `coverage-qc`, `variant-effects`, `interval-tools`, `expression-de`, `read-mapper`, `plasmid-verify`) with offline validation scripts and native release workflows.
- 143efd0: Add the `genomicsapps.sciget.org` catalogue, `@neurodesk/genomics-core`, streaming SHA-256 automation hashing, genomic theme tokens, and six Wave 1 genomics webapps (`fastq-qc`, `vcf-inspect`, `sanger-trace`, `plasmid-map`, `volcano`, `gwas-view`).
- a17de10: Add Wave 2 genomics visualization and analysis webapps (`genome-tracks`, `expression-map`, `tree-view`, `interval-tools`, `primer-check`, and `seq-align`) along with shared interval algebra, expression clustering/PCA, Newick phylogeny, SantaLucia/Owczarzy primer thermodynamics, and MSA conservation modules in `@neurodesk/genomics-core`.
- 4e438d0: Add Wave 3 genomics catalogue apps (`coverage-qc`, `cell-atlas`, `variant-effects`, `block-map`, `spatial-map`), upgrade `genome-tracks` with local random-access BigWig, Tabix VCF, and BAM+BAI readers, and add Wave 3 binary/indexed, single-cell, spatial, VEP/SnpEff, and PAF synteny modules to `@neurodesk/genomics-core`.
- 0dc579c: Add Genomics Wave 4 computational apps (`read-mapper`, `plasmid-verify`, `expression-de`) backed by shared minimizer seed-and-extend alignment, circular plasmid verification, and empirical Bayes differential expression primitives in `@neurodesk/genomics-core`.

### Patch Changes

- 959fc5c: Add the shared table workspace, analysis routines and plots for the ten SciGet Data Science apps. Preserve signed decimals in spreadsheet-safe CSV exports and keep numeric results on one line on phones.
- 982e4ae: Fix edge cases across plasmid, variant, read mapping, coverage, Sanger, and alignment webapps:

  - **Plasmid Verify**: pool noisy long insertions and deletions by locus, modal length, and haplotype sequence similarity (keeping distinct co-located alleles separate), detect large band-exceeding indels from same-strand anchor-diagonal splits and sequence-consistent soft-clip breakpoints (ignoring circular origin and global adapter clips), and warn when most reads do not map.
  - **Variant Effects**: parse Ensembl `Format=` CSQ schemas and gnomAD `INFO/vep` tags, derive VEP/SO impact levels with a notice when the `IMPACT` column is absent, and stop cleanly at the record or byte cap instead of failing on large VCF streams.
  - **Read Mapper & Plasmid Verify**: skip reads longer than 50,000 bp, truncate at the 20 Mb base cap with a warning instead of aborting Nanopore runs, speed up banded DP and seed filtering, and report per-second progress with ETA estimates.
  - **Plasmid Map**: parse Benchling-style indented GenBank qualifiers, export fixed-column GenBank `LOCUS` headers that preserve circular topology in Biopython, deduplicate circular origin-spanning ORFs per stop codon, and add a topology override (`Auto`/`Circular`/`Linear`).
  - **Primer Check**: add `Max product (bp)` and `Topology` (`Auto`/`Circular`/`Linear`) controls, show the resolved template topology, exclude negated/circular-RNA FASTA headers from circular auto-detection, and report the product size limit and over-limit candidate length when no amplicon fits the current cap.
  - **VCF Inspector**: retain unfiltered (`FILTER="."`) records alongside `PASS` per the VCF specification and show a notice when active filters hide all records.
  - **Coverage QC**: lift the 128 MiB per-chunk decompressed limit on streaming `.bai` + BED scans and reflect the chosen Target depth in summary breadth metrics, tables, and exports.
  - **Sanger Trace**: seed and align reads to plasmid-sized references beyond the 4M-cell full-DP budget (spanning complementary anchor clusters across large deletions, aligning across circular origins, and noting partial alignments when clusters exceed the budget) and surface alignment notices in the report and viewer.
  - **Sequence Alignment**: accept Clustal-format headers from PROBCONS, MSAProbs, Kalign, and other ClustalW-compatible aligners.

- 17134d3: Fix real-world genomics table, GWAS, spatial transcriptomics, and single-cell parsing issues:

  - **Volcano & MA (`volcano`):** Detect R `write.table()` headers that omit the row-name column (including tables with leading NA rows or explicit `gene` columns), preserve trailing header delimiters, short rows, and unquoted description commas while rejecting unalignable R-width tables, recognize Seurat `FindMarkers`/`FindAllMarkers` columns, and support European semicolon CSV files (`write.csv2`) with decimal commas.
  - **GWAS View (`gwas-view`):** Filter PLINK regression covariate rows using the `TEST` column (preferring main-effect additive SNP tests including method suffixes such as `ADD-FIRTH`/`ADD-SPA`/`ADD-WGR-*`, falling back to a single genetic model such as `TREND`/`ALLELIC`/`DOM`/`REC`/`GENO` with a notice when no additive rows exist, rejecting covariate-only files, and reporting filtered counts), support whitespace-separated PLINK `.assoc` and REGENIE files, align R `write.table()` (`qqman`) headers, and skip leading `##` metadata lines (PGC).
  - **Spatial Map (`spatial-map`):** Recognise headerless Space Ranger 1.x `tissue_positions_list.csv`, prefer `pxl_*_in_fullres` over `array_row`/`array_col` in Space Ranger 2+ `tissue_positions.csv` (scaling `array_row` by √3 when only array columns exist), and align R `write.table()` spatial expression matrices without a corner cell.
  - **Cell Atlas (`cell-atlas`):** Exclude Seurat QC/metadata and non-numeric columns from gene expression while recognising `seurat_clusters`, validate MatrixMarket barcode/feature lengths (auto-transposing unambiguous cells × genes matrices), stream large `.mtx.gz` files directly into typed arrays up to 30M entries / 512 MB text with clear limit messages, and match Cell Ranger `projection.csv` and `clusters.csv` companions by header.
  - **Expression DE & Expression Map (`expression-de`, `expression-map`):** Exclude non-numeric and genomic annotation columns (such as `gene_name` and `Length`) with a notice, detect R `write.table()` sample sheets without row-name headers, and parse European semicolon CSVs with decimal commas.
  - Show analysis notices in the viewer summary bar and analysis log across all six apps.

- 22265bc: Fix phylogenetic tree, interval, genome track, and synteny edge cases:

  - **Tree View**: preserve IQ-TREE `a/b` and GTDB `number:taxon` branch supports on their exact splits during rerooting, keep missing terminal branch lengths unset (ASTRAL-III layout) with a warning on midpoint rooting, read NEXUS `TREES` files with `TRANSLATE` blocks, warn when files contain multiple trees, handle R `write.table()` row-name metadata headers and `;` delimiters, and surface notices in the status bar and console.
  - **Interval Tools & Genome Tracks**: accept R scientific-notation integer coordinates (`1e+05`) while rejecting fractional or malformed coordinates, stream large plain/gzipped BED/GFF/GTF/bedGraph tracks up to the interval cap with readable MB size limits, match `chr`-prefix chromosome naming styles (`22` vs `chr22`, `MT` vs `chrM`) with a notice (and warn when tracks share no chromosomes), and show substitution notices in the Genome Tracks status bar.
  - **Block Map**: keep minimap2 primary inversion alignments (`tp:A:I`) when "Primary only" is enabled and surface warnings in the status bar.

- 660fa9c: Raise the indexed preview reference cap (`INDEXED_PREVIEW_MAX_REFS`) from 2,000 to 5,000 so GRCh38 decoy+HLA BAM and VCF headers (3,366 contigs) render contig previews within the existing 512 KiB byte budget, distinguish byte-limit vs node-limit fallback labels in `previewNewick`, and tighten corrupt BGZF VCF preview budget regression tests to corrupt the final data block in both helper and streaming fallback paths.
- b5c18c1: Volcano reads Scanpy results on their original log2 scale and warns when repeated genes from several groups or clusters appear on one plot.

  Table previews, count matrices and tree metadata share R row-name detection, and Spatial Map keeps row numbers out of the gene list. NEXUS trees handle mixed numeric and named taxa. Plasmid reports explain uncertainty in structural alerts and insertion boundaries.

  Interval Tools streams both input tracks from disk and keeps the existing parser limits.
