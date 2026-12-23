# Example Data Wave 2 — Published Hugging Face Mirror & Reproducible Manifest

This document records the reproducible preparation scripts, verified provenance/license inventory, Playwright verification results, and published Hugging Face commit for **Example Data Wave 2** across **69 webapps (75 published bundles, 215 data files, 404.85 MB)**.

All 75 bundles have been published to [`neurodeskorg/webapps`](https://huggingface.co/datasets/neurodeskorg/webapps/tree/6f80d6d7790bc000afe0b6e59d165cd7d8b60730/examples-wave2) at immutable commit **`6f80d6d7790bc000afe0b6e59d165cd7d8b60730`** (updated from initial upload `825f065315d9edb5b6fdd1895ee2882d2517731d` with honest `./.` missing VCF genotypes, FreeSurfer `volume_info` surface tags, refreshed `limbstack` README, and verbatim upstream MIT/BSD/Apache-2.0 LICENSE texts). No binary datasets are committed to this repository; **69 real-measured bundles across 65 apps** (plus 207 `README.md`/`LICENSE`/`NOTICE.txt` attribution assets) are pinned into `apps/*/examples.json`, `registry/offline-assets.sources.json`, and `registry/offline-assets.lock.json`, and `registry/upload-only.json` is now empty (`{}`). The 4 explicitly labeled `synthetic: true` DRO/benchmark fixtures, the 55-volume `fastprep/motor3t-me-compact` bundle (`fastprep` retains 150-volume `motor3t-me` alongside `motor3t-compact` because `--meica auto` requires ≥ 100 usable volumes), and the staged Siemens XA60 `study-deidentify` bundle remain published at the same HF commit without entering default menus (`study-deidentify` retains `vs-seg-t1-dicom` pending a dedicated `packages/study-deidentify` fix for Siemens XA60 Enhanced MR `ImageTypeText` / `TablePosition` sidecar harvesting).

## Executive Summary

| Metric | Value |
| --- | --- |
| **Published Hugging Face commit** | [`6f80d6d7790bc000afe0b6e59d165cd7d8b60730`](https://huggingface.co/datasets/neurodeskorg/webapps/tree/6f80d6d7790bc000afe0b6e59d165cd7d8b60730/examples-wave2) (`neurodeskorg/webapps/examples-wave2/`) |
| **Prepared & published bundles** | **75 bundles** across **69 apps** (215 data files; **69 real-measured bundles wired into 65 apps** + **4 DRO/validation fixtures** + **2 deferred bundles (`fastprep/motor3t-me-compact` under 100-vol `--meica auto` floor, `study-deidentify` XA60 Enhanced MR sidecar-harvester bug)**) |
| **Total published payload** | **404.85 MB** (424,511,858 bytes) |
| **Tier A bloat reduction (14 replaced bundles)** | **1.89 GB → 243.23 MB** (**7.96× smaller**, saves 1.65 GB) |
| **Upload-only elimination** | `plasmid-verify` (`puc19-nanopore`, 136.28 KB Public-Domain ENA PromethION Q30 pUC19 reads + NCBI GenBank `M77789.1`); `registry/upload-only.json` is now `{}` |
| **Offline-safe publisher mirrors** | All **12/12** dental online-only `publisher` apps wired offline via immutable HF URLs (`nesvor` keeps its direct real-clinical PVR stacks in default menus while `fabian-fetal-svr-3stacks` is published as a reference fixture) |
| **Playwright browser verification** | Live Hugging Face Playwright E2E verified on rebuilt target apps (`plasmid-verify`, `vcf-inspect`, `cbct-qa`, `histo2mri`, `samsrf`, `dcm2niix`, `dicomview`, `study-deidentify`, `surfannotate`, `cryo-em`, `implant-planner`, `cbct-panorama`, `bone-level`, `canal-curvature`, `mandible-indices`, `dental-film-ruler`, `smile-design`, `ceph-3d`, `pa-ceph`, `prep-checker`, `tooth-segmentation`, `wound-planimetry`) plus staged bundle verification across the remaining built apps |
| **Contract & lock test suites** | **35/35 PASS** across `app-examples`, `offline-asset-pins`, `offline-asset-lock`, `webmcp-examples`, `example-ready`, and `dental-offline` |
| **Per-bundle attribution & provenance** | Every bundle includes `provenance.json`, `README.md`, verbatim `LICENSE`, and `NOTICE.txt`; all 207 attribution files for the 69 wired bundles are locked with `kind: "attribution"` in `registry/offline-assets.{sources,lock}.json` |

---

## Tier A — Upload-Only Elimination & 10–40× Bloat Reductions (16 Bundles, 248.24 MB)

| App | Example ID | Files | Staged Size | Replaces | License | Browser Check | Primary File SHA-256 (prefix) | Script |
| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |
| `dcm2niix` | `xa60-multiseries-bids` | 5 | 11.58 MB | 60.42 MB | `Public-Domain` | PASS (1645 ms) | `a04268da5c4d4d32…` | `scripts/examples/wave2/prepare_dicom_multiseries.py` |
| `degibbs` | `ds005577-fullbrain` | 4 | 6.75 MB | 9.87 MB | `CC0-1.0` | PASS (1946 ms) | `5725c023f1b77f81…` | `apps/degibbs/scripts/prepare_example.py` |
| `dicompare` | `xa60-multiseries-protocol` | 6 | 11.86 MB | 60.42 MB | `Public-Domain` | PASS (1741 ms) | `9f49218576ab1349…` | `scripts/examples/wave2/prepare_dicom_multiseries.py` |
| `dicomview` | `xa60-multiseries-dicom` | 6 | 11.86 MB | 60.42 MB | `Public-Domain` | PASS (1744 ms) | `9f49218576ab1349…` | `scripts/examples/wave2/prepare_dicom_multiseries.py` |
| `dwicorrect` | `ds006676-s3p1-compact` | 8 | 21.21 MB | 179.66 MB | `CC0-1.0` | Node/Py verified (dist absent) | `f496ff5647a89c5d…` | `apps/dwicorrect/scripts/prepare_example.py` |
| `fastprep` | `motor3t-compact` | 6 | 17.25 MB | 50.57 MB | `CC0-1.0` | Node/Py verified (dist absent) | `52d74c7c80959b45…` | `scripts/examples/wave2/prepare_motor3t_compact.py` |
| `fastprep` | `motor3t-me-compact` *(published on HF; 150-vol `motor3t-me` retained in menu because `--meica auto` requires ≥ 100 usable volumes)* | 10 | 49.38 MB | 138.89 MB | `CC0-1.0` | Deferred (`--meica auto` requires ≥ 100 vols) | `8b86532959cb8f9b…` | `scripts/examples/wave2/prepare_motor3t_compact.py` |
| `histo2mri` | `nextbrain-nbex919-he-20um` | 3 | 24.79 MB | 190.05 MB | `CC0-1.0` | PASS (3275 ms) | `fecabb79bfea0b2a…` | `apps/histo2mri/scripts/prepare_example.py` |
| `histo2mri` | `nextbrain-nbp5716-lfb-20um` | 3 | 23.80 MB | 258.67 MB | `CC0-1.0` | PASS (3281 ms) | `293fbf46632de72a…` | `apps/histo2mri/scripts/prepare_example.py` |
| `me-ica` | `motor-3echo-compact` | 7 | 26.22 MB | 74.22 MB | `CC0-1.0` | PASS (1699 ms) | `25d4d437f9b90b35…` | `scripts/examples/wave2/prepare_motor3t_compact.py` |
| `musclemap` | `rossi-v1-dixon` | 3 | 1.98 MB | 15.39 MB | `CC-BY-4.0` | PASS (1869 ms) | `a4ef0a3b29294723…` | `apps/musclemap/scripts/prepare_example.py` |
| `plasmid-verify` | `puc19-nanopore` | 2 | 136.28 KB | 0 B | `Public-Domain` | PASS (1622 ms) | `ba7eab0276037da0…` | `apps/plasmid-verify/scripts/prepare_example.py` |
| `samsrf` | `bars-fsaverage5` | 10 | 21.82 MB | 749.33 MB | `CC-BY-4.0` | PASS (2499 ms) | `40fad8a728dd11f7…` | `apps/samsrf/scripts/prepare_example.py` |
| `study-deidentify` | `multiseries-two-participant-study` *(published on HF; `vs-seg-t1-dicom` retained in menu pending `packages/study-deidentify` XA60 `ImageTypeText` fix)* | 11 | 12.68 MB | 60.42 MB | `BSD-2-Clause` | Deferred (XA60 `ImageTypeText` ledger false-positive) | `95a968c077693f48…` | `scripts/examples/wave2/prepare_dicom_multiseries.py` |
| `vesselboost` | `ds007522-t2star` | 1 | 4.87 MB | New | `CC0-1.0` | PASS (1588 ms) | `29a222bc5d8acc85…` | `apps/vesselboost/scripts/prepare_example.py` |
| `vesselboost` | `lausanne-tof-cow` | 1 | 2.06 MB | 27.09 MB | `CC0-1.0` | PASS (1589 ms) | `ad0fb8b0b0c4469b…` | `apps/vesselboost/scripts/prepare_example.py` |

### Tier A Highlights
- **`plasmid-verify`**: Eliminates the **only** entry in `registry/upload-only.json` using real Public-Domain ENA/NCBI SRA PromethION Q30 pUC19 reads (`SRR35033893`, 80 reads, 136 KB) paired with already-mirrored `puc19-M77789.gb`. Avoided `ont-open-data` because its bucket carries `CC BY-NC 4.0`. Verified end-to-end in Playwright (`Verified SYNPUC19V: 2 discrepancy(ies), 0 dropout(s)`).
- **`samsrf`**: Resampled OSF `h92mr` X001 runs 1–2, labels, and Benson template onto canonical 10,242-vertex `fsaverage5`, shrinking **749.33 MB → 21.82 MB (34.34× smaller)** while completing Connective Fields in **2.3 s** and Reverse-Correlation pRF in **10.9 s** in Playwright.
- **`histo2mri`**: Pre-downsampled CC0 NextBrain H&E (`P2.3`) and LFB (`P3.1`) slides 5× to `20 µm/px` (`CLEANSLIDE_MAX_WORKING_UM = 20`) with Deflate-9 RGB TIFF matching `slide-tile-source.js`, cutting slide payloads **21.7×–25.8×** and browser load time from ~59 s to **3.3 s**, with full browser WASM registration verified end-to-end.
- **`dwicorrect`**, **`fastprep`**, **`me-ica`**, **`vesselboost`**, **`musclemap`**, **`degibbs`**, and the **multi-series DICOM suite** (`dicomview`, `dcm2niix`, `dicompare`): Cut transfer sizes 3–13×, upgraded `musclemap` from `CC-BY-NC-SA-2.0` to `CC-BY-4.0` with Dixon Fat+Water unlocking IMF mode, and replaced single-series 120-file DICOMs with 5–6 file multi-series XA60 exams. (`study-deidentify` retains `vs-seg-t1-dicom` in its default menu while keeping its `apps/study-deidentify/src/main.js` example-loading and naming-CSV concurrency guards, because `dcm2niix` on Siemens XA60 Enhanced MR emits `ImageTypeText` and `TablePosition` which `packages/study-deidentify/src/scrub.js` currently harvests into the strict identifier ledger.)

---

## Tier B — Offline Publisher Mirrors & Clinical / Scientific Gap Upgrades (59 Bundles, 156.61 MB)

| App | Example ID | Files | Staged Size | Replaces | License | Browser Check | Primary File SHA-256 (prefix) | Script |
| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |
| `anomaly-detection` | `uci-thyroid-endocrine` | 1 | 195.91 KB | 14.88 KB | `CC-BY-4.0` | PASS (1777 ms) | `bf351c05d4c5bac1…` | `scripts/examples/wave2/prepare_datascience_wave2.py` |
| `arch-analysis` | `xiangli-permanent-arches` | 2 | 5.09 MB | 14.31 MB | `CC-BY-4.0` | PASS (3239 ms) | `fa68f6a1a331a8ff…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `aria-report` | `ds007522-longitudinal-flair-t2star` | 3 | 17.08 MB | 27.26 MB | `CC0-1.0` | PASS (2084 ms) | `f08ba67f73bd07b5…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `aria-report` | `mslesseg-longitudinal-flair` | 2 | 7.39 MB | 1.74 MB | `CC-BY-4.0` | PASS (2056 ms) | `1c6eb1af08683601…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `block-map` | `yeast-scer-spar-synteny` | 1 | 139.64 KB | 62.16 KB | `Public-Domain` | PASS (1849 ms) | `5e31873223c2b514…` | `scripts/examples/wave2/prepare_genomics_wave2.py` |
| `bone-level` | `molar-26-vertical-defect` | 1 | 99.51 KB | 773.49 KB | `CC-BY-4.0` | PASS (1854 ms) | `d36127f1c177e278…` | `scripts/examples/wave2/prepare_dental_2d.py` |
| `brkraw` | `unc-pv51-rat-brain` | 1 | 4.97 MB | 7.00 MB | `CC-BY-4.0` | PASS (1662 ms) | `5e9291d05d574918…` | `scripts/examples/wave2/prepare_msk_preclinical.py` |
| `canal-curvature` | `molar-36-curved-working-length` | 1 | 221.27 KB | 773.49 KB | `CC-BY-4.0` | PASS (1916 ms) | `6c0f60074c3ca8b8…` | `scripts/examples/wave2/prepare_dental_2d.py` |
| `canal-tracer` | `dentvoxel-canal` | 1 | 1.20 MB | 936.27 KB | `CC-BY-4.0` | PASS (10315 ms) | `cd73305a6172c897…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `cbct-ceph` | `totalseg-head-ct` | 1 | 3.97 MB | 5.22 MB | `CC-BY-4.0` | PASS (1635 ms) | `99109e620f5447e5…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `cbct-ios-fuse` | `paired-lower-arch` | 2 | 6.77 MB | 25.55 MB | `CC-BY-4.0` | PASS (9854 ms) | `8ba6b615a7a5ec55…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `cbct-panorama` | `dentvoxel-bilateral-arch` | 1 | 2.58 MB | 3.40 MB | `CC-BY-4.0` | PASS (1827 ms) | `651d0bb6995bb928…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `cbct-qa` | `pylinac-catphan604` | 1 | 7.48 MB | 13.54 MB | `MIT` | PASS (2522 ms) | `365048f755d70134…` | `scripts/examples/wave2/prepare_dental_qa_ortho.py` |
| `ceph-3d` | `totalseg-head-ct` | 1 | 3.97 MB | 5.22 MB | `CC-BY-4.0` | PASS (1880 ms) | `99109e620f5447e5…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `ceph-superimpose` | `vishnani-laterals` | 2 | 299.66 KB | 299.66 KB | `CC-BY-4.0` | PASS (656 ms) | `afd0e8620c084091…` | `scripts/examples/wave2/prepare_dental_2d.py` |
| `cohort-explorer` | `msc-longitudinal-mriqc` | 1 | 5.23 KB | 1.15 KB | `CC0-1.0` | PASS (1720 ms) | `82065a660b710dc0…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `colocalisation` | `jump-cp-mito-er` | 2 | 1.00 MB | 256.41 KB | `CC0-1.0` | PASS (1949 ms) | `fe72cfd18f3d4840…` | `scripts/examples/wave2/prepare_microscopy_derm.py` |
| `cryo-em` | `empiar10204-preview` | 4 | 2.77 MB | 2.59 KB | `CC0-1.0` | PASS (2060 ms) | `b87bc26ea4d988d9…` | `scripts/examples/wave2/prepare_microscopy_derm.py` |
| `dbscan` | `pbmc3k-immune-embedding` | 1 | 94.42 KB | 14.88 KB | `CC-BY-4.0` | PASS (1878 ms) | `01d9388210a58b4c…` | `scripts/examples/wave2/prepare_datascience_wave2.py` |
| `dce-mri` | `qiba-v10-tofts-dro` | 4 | 134.89 KB | 7.89 MB | `CC-BY-4.0` | PASS (2479 ms) | `edfc00b891f3f3b0…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `denoise` | `n2v-focal-adhesions` | 1 | 512.34 KB | 512.25 KB | `CC-BY-4.0` | PASS (1981 ms) | `c72a1df3d99fbc5f…` | `scripts/examples/wave2/prepare_microscopy_derm.py` |
| `dental-airway` | `dentvoxel-sinus` | 1 | 3.22 MB | 4.12 MB | `CC-BY-4.0` | PASS (9865 ms) | `cf1a408d4251c5c6…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `dental-airway` | `totalseg-pharynx-osa` | 1 | 664.96 KB | New | `CC-BY-4.0` | PASS (1728 ms) | `70c614605b5649c2…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `dental-film-ruler` | `aariz-calibrated-ceph-rod` | 1 | 560.63 KB | 773.49 KB | `CC-BY-4.0` | PASS (1986 ms) | `1f0ff0635e55ab20…` | `scripts/examples/wave2/prepare_dental_2d.py` |
| `feature-selection` | `wisconsin-full-30-training` | 1 | 88.09 KB | 8.90 KB | `CC-BY-4.0` | PASS (1770 ms) | `1e9f5d92abb722e5…` | `scripts/examples/wave2/prepare_datascience_wave2.py` |
| `implant-planner` | `dentvoxel-edentulous-46` | 1 | 4.13 MB | 3.40 MB | `CC-BY-4.0` | PASS (1713 ms) | `d2a9d4590a8c84c9…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `ios-superimpose` | `molar-crown-reduction` | 2 | 8.13 MB | 14.31 MB | `CC-BY-4.0` | PASS (2247 ms) | `52cace01393e09cb…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `limbstack` | `bolsterlee-calf-s04` | 21 | 9.29 MB | 1.62 MB | `CC-BY-4.0` | Node/Py verified (dist absent) | `f23489b65a7da35e…` | `scripts/examples/wave2/prepare_msk_preclinical.py` |
| `mandible-indices` | `dentex-adult-opg` | 1 | 853.51 KB | 94.90 KB | `CC-BY-4.0` | PASS (2028 ms) | `48e6f1372b095b5f…` | `scripts/examples/wave2/prepare_dental_2d.py` |
| `mask-compare` | `ds001421-freesurfer-subcortical` | 2 | 68.72 KB | 17.41 KB | `CC0-1.0` | PASS (2010 ms) | `30107ea67373a50a…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `missing-data` | `ckd-clinical-labs` | 1 | 19.77 KB | 14.88 KB | `CC-BY-4.0` | PASS (1813 ms) | `2b50b78d7b9af4bc…` | `scripts/examples/wave2/prepare_datascience_wave2.py` |
| `nesvor` | `fabian-fetal-svr-3stacks` | 6 | 1.16 MB | 31.40 MB | `CC-BY-4.0` | PASS (3070 ms) | `49cc44d446e34c2a…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `omop-cohort-diagnostics` | `eunomia-multiage-diagnostics-bundle` | 1 | 1.42 KB | 1.15 KB | `Apache-2.0` | PASS (1837 ms) | `1e60bf95da4ab6eb…` | `scripts/examples/wave2/prepare_omop_wave2.py` |
| `omop-note-deid` | `eunomia-gibleed-notes-deid` | 1 | 13.71 KB | 224.89 KB | `Apache-2.0` | PASS (1687 ms) | `26e89c0198e2b80b…` | `scripts/examples/wave2/prepare_omop_wave2.py` |
| `omop-synthetic-eval` | `eunomia-gibleed-matched-twin` | 2 | 7.80 MB | 6.83 MB | `Apache-2.0` | PASS (1942 ms) | `081b82e84c90e290…` | `scripts/examples/wave2/prepare_omop_wave2.py` |
| `omop-vocab-audit` | `eunomia-vocab-upgrade-audit` | 2 | 92.60 KB | 6.54 MB | `Apache-2.0` | PASS (1845 ms) | `050fbc23af8490bc…` | `scripts/examples/wave2/prepare_omop_wave2.py` |
| `ortho-progress` | `class3-longitudinal-ceph` | 3 | 1.89 KB | 332 B | `CC-BY-4.0` | PASS (1738 ms) | `e46ca5be66017e2a…` | `scripts/examples/wave2/prepare_dental_qa_ortho.py` |
| `outlier-check` | `heart-failure-labs` | 1 | 11.96 KB | 14.88 KB | `CC-BY-4.0` | PASS (1729 ms) | `d59d9377db2ea60e…` | `scripts/examples/wave2/prepare_datascience_wave2.py` |
| `pa-ceph` | `totalseg-head-pa-drr` | 1 | 46.55 KB | 6.68 MB | `CC-BY-4.0` | PASS (1757 ms) | `bbf00d17f05a724a…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `periapical-cbct` | `invaginatus-longitudinal` | 2 | 3.60 MB | 2.31 MB | `CC-BY-4.0` | PASS (1863 ms) | `d14093d8a14c6de3…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `phantomkit` | `spirit-t1-compact` | 1 | 6.65 MB | 33.89 MB | `Apache-2.0` | PASS (1852 ms) | `77a2409ddb446be1…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `photo-followup` | `isic-reticle-longitudinal` | 5 | 655.18 KB | 334.09 KB | `CC-BY-4.0` | PASS (2043 ms) | `cab019a6409014f9…` | `scripts/examples/wave2/prepare_microscopy_derm.py` |
| `prep-checker` | `molar-preparation` | 1 | 733.33 KB | 4.01 MB | `CC-BY-4.0` | PASS (2056 ms) | `56c59c48cacf04f5…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `qsmbly` | `ds007522-multiecho-qsm` | 16 | 19.71 MB | 18.86 MB | `CC0-1.0` | Node/Py verified (dist absent) | `bf9b460be7157c15…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `root-resorption` | `incisor-followup` | 2 | 98.67 KB | 142.83 KB | `CC-BY-4.0` | PASS (390 ms) | `ccf7541f71e25893…` | `scripts/examples/wave2/prepare_dental_2d.py` |
| `seedseg` | `seedseg-demo-001` | 1 | 5.56 MB | 312.34 KB | `CC-BY-4.0` | PASS (1592 ms) | `92066e6e3e409525…` | `scripts/examples/wave2/prepare_msk_preclinical.py` |
| `smile-design` | `frontal-smile-portrait` | 1 | 430.69 KB | 31.48 KB | `Public-Domain` | PASS (1601 ms) | `7282fc439e6b3ef7…` | `scripts/examples/wave2/prepare_dental_2d.py` |
| `spatial-map` | `visium-mouse-brain-coronal` | 2 | 788.37 KB | 345.13 KB | `CC-BY-4.0` | PASS (1771 ms) | `a666cbd961bf0e01…` | `scripts/examples/wave2/prepare_genomics_wave2.py` |
| `spinalcordtoolbox` | `sct-t2-lesion-fixture` | 1 | 425.79 KB | 8.67 MB | `MIT` | Node/Py verified (dist absent) | `de08a68d57e3e821…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `spinalcordtoolbox` | `sct-t2star-graymatter` | 1 | 746.44 KB | 8.67 MB | `MIT` | Node/Py verified (dist absent) | `5f82e4bb4320e8b9…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `surfannotate` | `ds001421-lh-cortex` | 4 | 11.03 MB | 8.44 MB | `CC0-1.0` | PASS (4894 ms) | `6d9e30eebcad2d3b…` | `scripts/examples/wave2/prepare_neuro_clinical.py` |
| `survival-analysis` | `support2-chf-survival` | 1 | 33.54 KB | 1.63 KB | `CC-BY-4.0` | PASS (2510 ms) | `f25a329a8167c5ab…` | `scripts/examples/wave2/prepare_datascience_wave2.py` |
| `table-cleaner` | `palmer-penguins-raw` | 1 | 51.85 KB | 14.88 KB | `CC0-1.0` | PASS (2524 ms) | `144f623143c9360f…` | `scripts/examples/wave2/prepare_datascience_wave2.py` |
| `third-molar` | `dentvoxel-molars` | 1 | 1.72 MB | 2.21 MB | `CC-BY-4.0` | PASS (10048 ms) | `9feb849a6c688978…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `tmj-space` | `dentvoxel-joints` | 1 | 1.88 MB | 17.69 MB | `CC-BY-4.0` | PASS (10423 ms) | `731eb10a8d58986c…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `tooth-segmentation` | `dentvoxel-lower-arch` | 1 | 457.07 KB | 1.06 MB | `CC-BY-4.0` | PASS (1768 ms) | `7e4591b5cf763a3a…` | `scripts/examples/wave2/prepare_dental_3d.py` |
| `tree-view` | `vertebrate-tp53-compara` | 2 | 2.18 KB | 30.16 KB | `CC0-1.0` | PASS (3535 ms) | `b81b287102fce1d9…` | `scripts/examples/wave2/prepare_genomics_wave2.py` |
| `vcf-inspect` | `giab-ashkenazim-trio-grch38` | 1 | 59.39 KB | 17.30 KB | `Public-Domain` | PASS (1694 ms) | `41b71043a33c4848…` | `scripts/examples/wave2/prepare_genomics_wave2.py` |
| `wound-planimetry` | `calibrated-dfu-ruler` | 1 | 74.46 KB | 39.52 KB | `CC-BY-4.0` | PASS (1740 ms) | `7e76d06e3e00a436…` | `scripts/examples/wave2/prepare_microscopy_derm.py` |

---

## Licensing, Policy & Integration Notes

### 1. Transparently Labeled Digital Reference / Synthetic Benchmarks (4 Bundles) & Phantom Template (1 Bundle)
Where every public clinical acquisition was confirmed non-commercial (`CC-BY-NC`), DUA-restricted, or lacked ground-truth targets, the scripts stage official permissive digital reference objects/benchmarks and explicitly mark `synthetic: true` in `suggestedExample` (plus `phantomkit`'s existing SPIRIT template compacted 5.1×):
- `dce-mri/qiba-v10-tofts-dro` (`CC-BY-4.0`): RSNA QIBA v10 3T Tofts DRO (Zenodo `10257261`, 6-FA DESPOT1 VFA T10 map + plasma AIF + 18 `Ktrans × ve` ROIs; recovers all 18 patches at `R² > 0.99996`).
- `nesvor/fabian-fetal-svr-3stacks` (`CC-BY-4.0`): FaBiAN Zenodo `8123677` `sub-simu043` 3 orthogonal T2w HASTE fetal stacks (axial LPS, coronal LSP, sagittal PSL) + 3 exact binary fetal brain masks (1.16 MB offline).
- `seedseg/seedseg-demo-001` (`CC-BY-4.0`): Official `ash347/seedseg-demo` `demo-001_T1w.nii.gz` prostate MRI benchmark containing 3 verified 1×3 mm gold fiducial markers.
- `spinalcordtoolbox/sct-t2-lesion-fixture` (`MIT`): Official `spinalcordtoolbox/sct_testing_data` `r20250506` `t2_fake_lesion.nii.gz` lesion-segmentation benchmark fixture.
- `phantomkit/spirit-t1-compact` (`Apache-2.0`): Existing `SPIRIT_ImageTemplate.nii.gz` repacked `float64 → scaled int16` (`33.89 MB → 6.65 MB`, `registrationMode="skip"`).

Note that `test/app-examples.test.mjs` enforces a measured-data-only guard on default menus (and rejects `synthetic`/`simulated`/`phantom` strings in menu IDs/labels). Accordingly, these 4 `synthetic: true` DRO/benchmark fixtures are published on Hugging Face at commit `825f065315d9edb5b6fdd1895ee2882d2517731d` as reference validation assets without being wired into default `examples.json` menus (`spinalcordtoolbox` received its real-measured `sct-t2star-graymatter` bundle, and `phantomkit` received the compacted `spirit-t1-compact` template).

### 2. Verified Upstream Blockers & Substitutions
- **`aria-report` (ARIA-H microbleeds)**: VALDO 2021 (Zenodo `4520772`) is `CC-BY-NC-4.0`; CSIRO AIBL is proprietary. Staged genuine longitudinal FLAIR progression (`MSLesSeg P13`, `CC-BY-4.0`) + compact longitudinal FLAIR/T2* (`ds007522 sub-HML0032`, `CC0-1.0`).
- **`seedseg`**: Gold Atlas (Zenodo `583096`) is access-restricted (`files: []`); TCIA PROSTATEx lacks gold seeds. Staged official `ash347/seedseg-demo` `demo-001` (`CC-BY-4.0`, 3 markers).
- **`spinalcordtoolbox`**: `spine-generic` Zenodo `15028452` ships git-annex pointers only; `SCI-Zurich` / `MS-Multi-Spine` require non-open DUAs. Staged real human axial T2* (`t2s_uncropped.nii.gz`) + MIT `sct_testing_data` lesion fixture.
- **`prep-checker`**: DTU FDI 16 Crown Dataset (Figshare `35039497`) is `CC-BY-NC-SA-4.0`, and ProsthoObjects3D ships single-arch scans only. Repaired He et al. (`CC-BY-4.0`) prepared molar STL to be watertight and outward-wound (`0` flipped / non-manifold edges).
- **`arch-analysis`**: `Teeth3DS` / `3DTeethLand24` (`CC-BY-NC-ND-4.0`) and `IOSLandmarks-1k` (`CC-BY-NC`) were rejected; used `CC-BY-4.0` Xiang Li v3 permanent arches with 24 snapped landmarks.
- **`cbct-ceph` / `ceph-3d` / `pa-ceph` / `dental-airway`**: ToothFairy2 Zenodo `10990960` holds only a PDF; used `CC-BY-4.0` TotalSegmentator v2.0.1 `s1138` intact full-head CT (cranium + mandible + dentition + soft-tissue HU + OSA pharynx) and DentVoxel v4 CBCT crops.
- **`musclemap`**: OSF `svwa7` (MyoSegmenTUM) returned HTTP 401; used `CC-BY-4.0` Rossi et al. (2023) Zenodo `7789414` `V1` Dixon (T1w + Fat + Water).
- **`omop-synthetic-eval` upload deduplication**: `GiBleed_5.3.zip` (6.86 MB) already exists on HF (`sha256=081b82e8...`); `apps/omop-synthetic-eval/examples.json` reuses that canonical pinned URL alongside the newly published `gibleed_statistical_twin_5.4.zip` (1.31 MB).
- **App wiring updates included**:
  - `apps/surfannotate/src/main.js`: dispatches `role === 'overlay'` files to `addOverlay()` when loading examples so `lh.curv` and `lh.aparc.annot` attach automatically.
  - `apps/cryo-em/src/main.js`: loads local preview bundles (`map`/`classes`/`fsc`) directly into Image, Classes, and FSC views without requiring a compute server while preserving `relion-tutorial` for cluster runs.
  - `apps/study-deidentify/src/main.js`: splits `role === 'mapping'` naming CSV files into `loadMapping()` during example selection.
  - Dental apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`): replaced hardcoded Wave 1 example IDs with SHA-256 manifest lookups and interactive `automation.parameters` hydration.

---

## Reproducing From Scratch

All preparation scripts are deterministic (`mtime=0` Unix gzip headers, scrubbed NIfTI headers, fixed random seeds, SHA-256 verified upstream fetches) and reuse read-only cached downloads from `D:\caches\webapps-example-audit` when available:

```bash
# 1. Run any single preparation script (or all 18) inside the scientific Python environment:
python3 apps/plasmid-verify/scripts/prepare_example.py
python3 apps/samsrf/scripts/prepare_example.py
python3 apps/histo2mri/scripts/prepare_example.py
python3 apps/dwicorrect/scripts/prepare_example.py
python3 apps/vesselboost/scripts/prepare_example.py
python3 apps/musclemap/scripts/prepare_example.py
python3 apps/degibbs/scripts/prepare_example.py
python3 scripts/examples/wave2/prepare_motor3t_compact.py
python3 scripts/examples/wave2/prepare_dicom_multiseries.py
python3 scripts/examples/wave2/prepare_neuro_clinical.py
python3 scripts/examples/wave2/prepare_msk_preclinical.py
python3 scripts/examples/wave2/prepare_microscopy_derm.py
python3 scripts/examples/wave2/prepare_dental_3d.py
python3 scripts/examples/wave2/prepare_dental_2d.py
python3 scripts/examples/wave2/prepare_dental_qa_ortho.py
python3 scripts/examples/wave2/prepare_genomics_wave2.py
python3 scripts/examples/wave2/prepare_datascience_wave2.py
python3 scripts/examples/wave2/prepare_omop_wave2.py

# 2. Verify all staged bundles & regenerate manifest.json:
python3 scripts/examples/wave2/upload_and_stage.py --verify --write-manifest

# 3. Verify staged bundles locally in Chromium Playwright against built apps:
node scripts/examples/wave2/verify_browser.mjs --all --run
```

---

## Published Hugging Face Commit & Re-Pinning Procedure

All 75 prepared bundles (69 wired across 65 apps plus 4 retained DRO/validation fixtures and 2 deferred bundles) were published atomically to `neurodeskorg/webapps` at commit **`6f80d6d7790bc000afe0b6e59d165cd7d8b60730`**, verified live (`HTTP 200`), and locked (including all 207 Wave 2 attribution files: `README.md`, verbatim `LICENSE`, `NOTICE.txt`) into `apps/*/examples.json`, `registry/upload-only.json`, `registry/offline-assets.sources.json`, and `registry/offline-assets.lock.json`.

To re-publish after future edits to any Wave 2 preparation script:

```bash
# 1. Verify every staged checksum & upload examples-wave2/ in ONE atomic HF commit:
export HF_TOKEN="<write-token-for-neurodeskorg-webapps>"
python3 scripts/examples/wave2/upload_and_stage.py --publish

# 2. Using the returned 40-hex commit SHA, emit resolved examples.json entries:
python3 scripts/examples/wave2/upload_and_stage.py --emit-examples-json-preview <HF_COMMIT_SHA>

# 3. Lock all offline sources and SHA-256 digests:
TMPDIR="$TMPDIR" node scripts/lock-example-assets.mjs

# 4. Run full repository contract tests:
node --test test/app-examples.test.mjs test/offline-asset-pins.test.mjs test/offline-asset-lock.test.mjs test/webmcp-examples.test.mjs test/example-ready.test.mjs test/dental-offline.test.mjs
```
