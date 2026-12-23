---
"anova": patch
"ants": patch
"bootstrap-explorer": patch
"browserqc": patch
"chart-studio": patch
"cohort-explorer": patch
"correlation-matrix": patch
"data-wrangler": patch
"distribution-plots": patch
"dixon-fat": patch
"edgereg": patch
"elastix": patch
"fastq-qc": patch
"feature-scaling": patch
"fireants": patch
"format-converter": patch
"greedy": patch
"group-summary": patch
"histogram": patch
"k-means": patch
"lcmodel": patch
"linear-regression": patch
"missing-data": patch
"mixed-effects": patch
"multiple-regression": patch
"n4": patch
"omop-disclosure-audit": patch
"omop-oncology": patch
"omop-survival": patch
"ortho-progress": patch
"outlier-check": patch
"pca-explorer": patch
"pivot-tables": patch
"power-calculator": patch
"radiomics": patch
"scatter-explorer": patch
"syncro": patch
"synthetic-data": patch
"synthseg": patch
"t1-mapping": patch
"t2-mapping": patch
"table-cleaner": patch
"table-profile": patch
---

Upgrade example data across 43 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`) and FASTQ QC's GC description (`43.7%`); and synchronize offline asset inventories and lockfiles.
