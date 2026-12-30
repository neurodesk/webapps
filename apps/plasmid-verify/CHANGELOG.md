# plasmid-verify

## 0.2.20261230

### Minor Changes

- 6d55e93: Add cross-app genomics handoffs (`createHandoffActions` using `@neurodesk/webapp-components/handoff`) across 6 pipeline sender apps (`read-mapper` → `coverage-qc`/`genome-tracks`, `expression-de` → `volcano`, `genome-tracks` → `interval-tools`, `vcf-inspect` → `variant-effects`, `coverage-qc` → `genome-tracks`, `plasmid-verify` → `plasmid-map`/`vcf-inspect`) and shared interactive canvas hover inspection (`setCanvasHitRegions`, `findCanvasHit`, `bindCanvasHoverInspector`) across 8 genomics plot apps (`volcano`, `gwas-view`, `expression-de`, `genome-tracks`, `expression-map`, `cell-atlas`, `spatial-map`, `block-map`). Also align `variant-effects` example parameter keys with its automation contract (`impactFilter`, `geneQuery`).
- 0dc579c: Add Genomics Wave 4 computational apps (`read-mapper`, `plasmid-verify`, `expression-de`) backed by shared minimizer seed-and-extend alignment, circular plasmid verification, and empirical Bayes differential expression primitives in `@neurodesk/genomics-core`.

### Patch Changes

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

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 6ced0e0: Add shared immediate post-load input previews (`@neurodesk/genomics-core/preview`) across all 20 Genomics webapps (direct canvas preview for fast viewers `plasmid-map`, `sanger-trace`, `tree-view`, `seq-align`, and `genome-tracks`, plus bounded parsed summary/table previews for the remaining 15 apps), add `.nd-wrap-words` to `renderDataTable` in `@neurodesk/genomics-core/report`, fix `PASS filter only` excluding `FILTER='.'` records in `variants-effects.js`, resolve shared canvas plotting/axis/label-collision/GFF3-transcript-grouping/log-scale/hover defects across `plots*.js`, and fix app-level view targets, status updates, warning visibility, window pan controls, and depth scale selection.
- 0252eb4: Fix 9 UI and example-workflow bugs surfaced by catalog-wide browser testing: preserve `.nd-btn-primary` hover contrast outside `.nd-section-content` (`zarro`), cap `.nd-viewer-legend` height with vertical scrolling (`limbstack`), return `depth` from `extractOrthoSlice()` (`dental-segmentator`), theme standalone `mri2vid` builds, add interactive WebGPU-to-WASM startup fallback in `syncro`, adopt `ProgressManager` + cancellation and remove legacy step numbers in `brain2print`, remove inert viewer tabs and blank-canvas flash on dataset load in `fastprep`, remove the internal `crestMmJson` leak from interactive `implant-planner` errors, and replace undefined `nd-checkbox`/`nd-checkbox-label` classes with `nd-check` across 11 apps.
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

## 0.1.20261217

### Patch Changes

- Show a read-only summary of a published study with its citation and license. Viewing it leaves files and results unchanged.

## 0.1.20261215

### Patch Changes

- Use local files while a suitable, redistributable public example is unavailable. Keep simulated files in regression tests only.
