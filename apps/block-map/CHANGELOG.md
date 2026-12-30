# block-map

## 0.2.20261230

### Minor Changes

- 6d55e93: Add cross-app genomics handoffs (`createHandoffActions` using `@neurodesk/webapp-components/handoff`) across 6 pipeline sender apps (`read-mapper` → `coverage-qc`/`genome-tracks`, `expression-de` → `volcano`, `genome-tracks` → `interval-tools`, `vcf-inspect` → `variant-effects`, `coverage-qc` → `genome-tracks`, `plasmid-verify` → `plasmid-map`/`vcf-inspect`) and shared interactive canvas hover inspection (`setCanvasHitRegions`, `findCanvasHit`, `bindCanvasHoverInspector`) across 8 genomics plot apps (`volcano`, `gwas-view`, `expression-de`, `genome-tracks`, `expression-map`, `cell-atlas`, `spatial-map`, `block-map`). Also align `variant-effects` example parameter keys with its automation contract (`impactFilter`, `geneQuery`).
- 4e438d0: Add Wave 3 genomics catalogue apps (`coverage-qc`, `cell-atlas`, `variant-effects`, `block-map`, `spatial-map`), upgrade `genome-tracks` with local random-access BigWig, Tabix VCF, and BAM+BAI readers, and add Wave 3 binary/indexed, single-cell, spatial, VEP/SnpEff, and PAF synteny modules to `@neurodesk/genomics-core`.

### Patch Changes

- 22265bc: Fix phylogenetic tree, interval, genome track, and synteny edge cases:

  - **Tree View**: preserve IQ-TREE `a/b` and GTDB `number:taxon` branch supports on their exact splits during rerooting, keep missing terminal branch lengths unset (ASTRAL-III layout) with a warning on midpoint rooting, read NEXUS `TREES` files with `TRANSLATE` blocks, warn when files contain multiple trees, handle R `write.table()` row-name metadata headers and `;` delimiters, and surface notices in the status bar and console.
  - **Interval Tools & Genome Tracks**: accept R scientific-notation integer coordinates (`1e+05`) while rejecting fractional or malformed coordinates, stream large plain/gzipped BED/GFF/GTF/bedGraph tracks up to the interval cap with readable MB size limits, match `chr`-prefix chromosome naming styles (`22` vs `chr22`, `MT` vs `chrM`) with a notice (and warn when tracks share no chromosomes), and show substitution notices in the Genome Tracks status bar.
  - **Block Map**: keep minimap2 primary inversion alignments (`tp:A:I`) when "Primary only" is enabled and surface warnings in the status bar.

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

## 0.1.20261214

### Patch Changes

- Compare 747 published CHM13v2.0 and GRCh38 reference blocks. Keep missing mapping quality and alignment type distinct from measured values.
