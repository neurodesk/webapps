# `@neurodesk/genomics-core`

Shared browser-local genomics primitives for the `genomicsapps.sciget.org` catalogue:

- `./io`: bounded byte reading, BGZF block splitting, multi-member gzip streaming decompression, and chunked text line iteration.
- `./fastq`: streaming FASTQ quality, GC, length/N50, duplication, and adapter QC.
- `./vcf`: streaming VCF 4.2–4.4 parsing, Ts/Tv, genotype summaries, filtering, and export.
- `./ab1`: ABIF chromatogram parsing, Mott quality trimming, secondary peak calls, and affine-gap reference alignment.
- `./genbank`: GenBank and FASTA parsing, circular/linear topology, NCBI codon-table ORF finding, and restriction digest simulation.
- `./tables`: bounded CSV/TSV parsing, Volcano/MA analysis, GWAS Manhattan/QQ coordinates and λ_GC, and formula-safe CSV/TSV export.
- `./plots`: theme-aware `--nd-color-*` canvas bridge and reusable scientific plot renderers.
- `./report`: shared `.nd-viewer-report` summary and provenance builders.
- `./fixtures`: deterministic scientific test fixtures with known ground truth.
