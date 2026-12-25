---
"@neurodesk/genomics-core": patch
"plasmid-verify": patch
"variant-effects": patch
"read-mapper": patch
"plasmid-map": patch
"primer-check": patch
"vcf-inspect": patch
"coverage-qc": patch
"sanger-trace": patch
"seq-align": patch
---

Fix edge cases across plasmid, variant, read mapping, coverage, Sanger, and alignment webapps:

- **Plasmid Verify**: pool noisy long insertions and deletions by locus, modal length, and haplotype sequence similarity (keeping distinct co-located alleles separate), detect large band-exceeding indels from same-strand anchor-diagonal splits and sequence-consistent soft-clip breakpoints (ignoring circular origin and global adapter clips), and warn when most reads do not map.
- **Variant Effects**: parse Ensembl `Format=` CSQ schemas and gnomAD `INFO/vep` tags, derive VEP/SO impact levels with a notice when the `IMPACT` column is absent, and stop cleanly at the record or byte cap instead of failing on large VCF streams.
- **Read Mapper & Plasmid Verify**: skip reads longer than 50,000 bp, truncate at the 20 Mb base cap with a warning instead of aborting Nanopore runs, speed up banded DP and seed filtering, and report per-second progress with ETA estimates.
- **Plasmid Map**: parse Benchling-style indented GenBank qualifiers, export fixed-column GenBank `LOCUS` headers that preserve circular topology in Biopython, deduplicate circular origin-spanning ORFs per stop codon, and add a topology override (`Auto`/`Circular`/`Linear`).
- **Primer Check**: add `Max product (bp)` and `Topology` (`Auto`/`Circular`/`Linear`) controls, show the resolved template topology, exclude negated/circular-RNA FASTA headers from circular auto-detection, and report the product size limit and over-limit candidate length when no amplicon fits the current cap.
- **VCF Inspector**: retain unfiltered (`FILTER="."`) records alongside `PASS` per the VCF specification and show a notice when active filters hide all records.
- **Coverage QC**: lift the 128 MiB per-chunk decompressed limit on streaming `.bai` + BED scans and reflect the chosen Target depth in summary breadth metrics, tables, and exports.
- **Sanger Trace**: seed and align reads to plasmid-sized references beyond the 4M-cell full-DP budget (spanning complementary anchor clusters across large deletions, aligning across circular origins, and noting partial alignments when clusters exceed the budget) and surface alignment notices in the report and viewer.
- **Sequence Alignment**: accept Clustal-format headers from PROBCONS, MSAProbs, Kalign, and other ClustalW-compatible aligners.
