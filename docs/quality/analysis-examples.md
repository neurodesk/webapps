# Real data for the quantitative analysis apps and SeedSeg

These are public research acquisitions and measurements, with derived inputs prepared for the browser. Model predictions, thresholded regions and computed transforms need review. The examples demonstrate software behaviour and do not establish clinical accuracy. Original data rights apply to each study separately.

## Acquisitions and preparation

- **Mask Compare and Connectome Studio** use Chris Rorden’s motor3T multi-echo acquisition (CC0), from the shared [motion-corrected ME-ICA reference](https://huggingface.co/datasets/neurodeskorg/webapps/tree/0d6eb9b754f4afb79723797eeb88d39f61cbe504/me-ica/motor-3echo-moco). Compare the EPI mask with voxels retaining signal in at least two echoes. The 100-volume denoised BOLD series uses disjoint regions defined by the largest absolute loading among the 13 accepted ICA components. This parcellation is derived from the same task run and is unsuitable for independent inference.
- **ROI Statistics, Radiomics and PET SUVR** share [OpenNeuro ds001421](https://openneuro.org/datasets/ds001421), participant 01, CC0. The PETPVC example provides 60–120 minute [11C]SB207145 activity (Bq/mL) with FreeSurfer regions on a 2 mm grid. Labels 1–7 denote cortex, white matter, striatum, thalamus, hippocampus and amygdala, cerebellum, and brainstem with ventral diencephalon. SUVR uses region 6 for illustration.
- **PET Kinetics** uses the full 38-frame (0–120 minute) dynamic [11C]SB207145 HRRT acquisition from [OpenNeuro ds001421](https://doi.org/10.18112/openneuro.ds001421.v1.4.1), participant 01 baseline, CC0, prepared by `packages/pet-kinetics/validation/prepare_example.py`. Frames are anti-aliasing Gaussian prefiltered and resampled onto a 4 mm grid (`39 × 47 × 43 × 38`) paired with a FreeSurfer 7-region atlas where label 6 is pure cerebellar grey matter cortex and label 3 is striatum. See [PET Kinetics parity](pet-kinetics-parity.md).
- **ASL Perfusion and Transform Studio** use Galiano et al., [Resting State Perfusion in Healthy Aging](https://doi.org/10.18112/openneuro.ds000240.v2.0.0), participant 01, CC0. The BIDS context identifies ten M0 scans and 50 control-label pairs. Each group is averaged separately. The example uses the recorded 1,500 ms delay, 1,600 ms duration and 0.72 efficiency with a 500-unit M0 floor. The transform translates the intensity centroid of the tenth calibration volume onto that of the first. It illustrates resampling without a full motion correction.
- **T2 Mapping** uses Alexander James Daniel’s [Siemens renal MRI](https://doi.org/10.5281/zenodo.8160856), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The ten spin echoes are stacked in order of increasing TE, 12.9 through 129 ms in 12.9 ms increments. The example excludes signals at or below 20 and log-linear fits with R² below 0.90. These are example settings, not validated thresholds.
- **Cell Tracker** uses Jean-Yves Tinevez, Guillaume Jacquemet and Joanna W. Pylvänäinen, [Tracking label images with TrackMate](https://doi.org/10.5281/zenodo.5221424), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The first six consecutive frames of the cancer migration label movie retain the integer labels as separate 16-bit TIFFs. The movie specifies frames without a time or distance calibration. Tracks use pixels per frame.
- **Colocalisation** uses the Allen Institute for Cell Science membrane and nuclear fluorescence section from the Cellpose example (CC0). Both 256 × 256 channels are extracted without changing the intensity values. The example thresholds are 3,000 and 10,000.
- **MSK Measures** uses Wasserthal et al., [TotalSegmentator MRI](https://github.com/wasserth/TotalSegmentator), case s0175. The image and derived MuscleMap whole-body prediction slabs are shared under [CC BY-NC-SA 2.0](https://creativecommons.org/licenses/by-nc-sa/2.0/). Only slices 0–33 are included. Labels 7101 and 7102 are the predicted left and right vastus lateralis. These partial volumes do not represent the entire muscles.
- **Rodent Atlas** pairs [CAMRI mouse MRI](https://camri.org/dissemination/mri-data/), sub-012 session 1, with the Allen Institute for Brain Science [Allen Mouse Brain Common Coordinate Framework v3](https://doi.org/10.1016/j.cell.2020.04.007) from BrainGlobe. Brainchomp extracted the MRI. Both volumes are sampled at 0.2 mm. The 50 µm annotations use nearest neighbours and the Allen hierarchy to group voxels under 12 major divisions. Index zero stays background. See the [Allen terms](https://alleninstitute.org/terms-of-use/).
- **Tooth Segmentation** uses [STS-3D-Tooth](https://doi.org/10.5281/zenodo.10597292), ROI_L_004, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The input retains slices 68–104 of the catalogue’s RAS 0.5 mm clinical CBCT. This partial arch includes restorations. Candidate masks require review and FDI numbering is disabled.
- **Photo Follow-up** uses two [ISIC Archive](https://www.isic-archive.com/) captures of lesion IL_7114869, ISIC_0011414 and ISIC_0011415 (CC0). The 1,024-pixel-wide Derm Compare files are unchanged. The CSV supplies inspection circles in image pixels. Capture IDs give file order only. Neither visit timing nor a scale is available. Pixel counts can change with magnification, hair and lighting. Physical areas and changes remain empty.
- **Cohort Explorer and Orthodontic Progress** use the UNC Dental School growth study, Potthoff and Roy (1964), distributed as [Orthodont in nlme](https://stat.ethz.ch/R-manual/R-devel/library/nlme/html/Orthodont.html) via [Rdatasets](https://github.com/vincentarelbundock/Rdatasets/blob/1dcc2bf5f955cc1224a3e1307256e1fe86b68dae/csv/nlme/Orthodont.csv). The cohort CSV retains the study IDs, ages and measured distances in millimetres for all 27 subjects. The four individual measurement tables reformat the observations for M01 at ages 8, 10, 12 and 14.
- **SeedSeg** uses Litjens, G., Debats, O., Barentsz, J., Karssemeijer, N., & Huisman, H. (2017). [SPIE-AAPM PROSTATEx Challenge Data (Version 2)](https://doi.org/10.7937/K9TCIA.2017.MURS5CL). The Cancer Imaging Archive, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). PROSTATEx-0000 series 10 is the first T1-weighted dynamic acquisition. The 96 × 104 central crop retains all 16 slices at 1.5 × 1.5 × 3 mm. Conversion strips DICOM metadata and preserves physical coordinates. This diagnostic scan differs from the training protocol and has no verified marker annotations. Do not interpret model candidates as confirmed implants or an empty output as proof of absence.
- **DCE-MRI** stacks all 45 dynamic TurboFLASH series (`#10–#54`, `148.91 s`, `dt ≈ 3.383 s`, 3 T, flip angle 14°) from the same `PROSTATEx-0000` study ([doi:10.7937/K9TCIA.2017.MURS5CL](https://doi.org/10.7937/K9TCIA.2017.MURS5CL), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)) using `packages/dce-mri/validation/prepare_example.py`, cropped to the same `96 × 104 × 16` central pelvic FOV with verified DICOM `AcquisitionTime` timestamps and a baseline-thresholded foreground mask (no clinical organ or lesion annotations). Because public DICOM headers strip the Siemens CSA protocol and omit segmented RF excitation spacing, the example defaults to dimensionless relative enhancement (`relative`) and model-free `iAUC60`. See [DCE-MRI verification](dce-mri-parity.md).
- **Dixon Fat** uses the in-vivo 3T Siemens Prisma^fit human knee 13-echo monopolar GRE acquisition (`V7/MEGRE`, Series-77 magnitude and Series-78 phase, `ImagingFrequency = 123.251256 MHz`, `SequenceName = tfl3d13_84ns`, flip angle 20°) from Rossi et al. (2023) ([doi:10.1002/mrm.29813](https://doi.org/10.1002/mrm.29813), Zenodo [doi:10.5281/zenodo.7789414](https://doi.org/10.5281/zenodo.7789414), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). `apps/dixon-fat/scripts/prepare_example.py` selects the first 6 monopolar echoes (`TE = 1.34, 3.32, 5.30, 7.28, 9.26, 11.24 ms`), crops the canonical RAS 2 mm isotropic volume to zero-based stop-exclusive slices `z = 40:72` (`84 × 80 × 32 × 6`), and stores magnitude and radian-scaled phase losslessly in `int16`. Because this segmented 3D TurboFLASH scan uses flip angle 20°, the derived map represents T1-weighted signal fat fraction (%) rather than T1-unbiased PDFF. See [Dixon Fat verification](dixon-fat-parity.md).

## Reproduction

The [source inventory](../../scripts/examples/analysis-sources.json) records download URLs and SHA-256 digests. Save the CPU Brainchomp brain output from the CAMRI example as `$work/src/camri-brain.nii`. Use an empty working directory under `$TMPDIR` for `$work`. Run `python scripts/examples/analysis-real.py "$work"` with the dependencies listed in the [preparation script](../../scripts/examples/analysis-real.py). The script verifies downloaded bytes, discards free-text headers and writes only derived inputs and the two public dermoscopy captures to `$work/assets`. It does not upload data.

Each application pins its example files by dataset commit, size and digest. The browser suite checks the downloaded measurements, input digests and settings against those pins. Retain the original attributions and licence conditions when reusing a subset.

## Check exported maps independently

The [browser checks](../../test-utils/analysis-workflows.mjs) read the downloaded CSVs and sample exported images. To compare every voxel, use the [Python verifier](../../scripts/examples/verify-analysis-maps.py) with NumPy, SciPy and NiBabel. It reads the original studies from the example cache, checks their digests and computes the references without using the apps' image readers or numerical routines.

Run the first example with its supplied settings in each of the six apps below. Save the listed NIfTI downloads together under `$work/exports`, keeping the suggested filenames. Use the storage volume for `$work`.

| App | Download | Independent check |
| --- | --- | --- |
| Mask Compare | Disagreement labels | Additions, removals and changes by voxel |
| Transform Studio | Resampled image | SciPy linear interpolation on the fixed grid using the inverse RAS transform |
| PET SUVR | SUVR | Uptake divided by the mean of label 6 |
| Connectome Studio | Seed correlation | Detrended time courses and normalised dot products with region 1 |
| ASL Perfusion | CBF and valid voxels | Difference signal divided by the integrated decay over the labelling interval |
| T2 Mapping | T2, signal at TE zero, log fit R² and valid voxels | NumPy regression of log signal against the ten echo times |

```sh
SMOKE_APPS=mask-compare,transform-studio,pet-suvr,connectome-studio,asl-perfusion,t2-mapping \
  node scripts/fetch-example-cache.mjs "$work/examples"
python3 scripts/examples/verify-analysis-maps.py "$work/examples" "$work/exports"
```

The verifier checks spatial units, image dimensions and the voxel-to-world transform. It compares masks exactly and permits an absolute error of 0.0001 plus five parts per million of each reference value for floating-point maps. These checks test numerical agreement for specific acquisitions. Recounting the exported atlas and tooth labels in the browser tests checks consistency with the reported volumes. Anatomical accuracy needs independent annotations.

## Large files and recovery

The analysis worker accepts at most 512 MiB of input files per run, counting all roles together. The [Cohort Explorer test](../../apps/cohort-explorer/e2e/smoke.spec.js) submits two files one byte over that combined limit, checks for a warning and no downloads, then processes a small table in the same tab.

The shared file transfer has a separate stress test. With the Playwright browsers installed, run it from the repository root on a machine with several GiB free.

```sh
node --test-name-pattern='transferred image stays readable' \
  packages/components/scripts/test-handoff-browser.mjs --large
```

The test transfers 512 MiB plus 37 bytes to exercise a partial final chunk. After navigation and deletion of the IndexedDB entry, a new worker checks every byte. Chromium, Firefox and WebKit run in sequence. Append an engine name to run it alone. The worker reads the entire result for verification, so process memory during this test includes that copy. The transfer itself only reads one byte per file on the sending page to wait for generated files to become readable.
