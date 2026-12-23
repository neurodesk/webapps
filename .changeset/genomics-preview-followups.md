---
"@neurodesk/genomics-core": patch
---

Raise the indexed preview reference cap (`INDEXED_PREVIEW_MAX_REFS`) from 2,000 to 5,000 so GRCh38 decoy+HLA BAM and VCF headers (3,366 contigs) render contig previews within the existing 512 KiB byte budget, distinguish byte-limit vs node-limit fallback labels in `previewNewick`, and tighten corrupt BGZF VCF preview budget regression tests to corrupt the final data block in both helper and streaming fallback paths.
