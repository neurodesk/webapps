# Quantitative analysis workflows

These 16 research apps run locally in a browser worker. Open an app, select its [public research example](analysis-examples.md) and run the primary action. **Output** offers the full tables, images where applicable and a JSON record of the app version, parameters and input checksums. Check the image grid, physical units and label meanings before interpreting measurements from your own data. The examples use measured data and documented derivatives. They do not establish performance on patient images.

## Choose an analysis

Fields marked **NIfTI / DICOM** accept one volume or all the slices of a single series. The shared dcm2niix worker converts the series locally. Use separate fields for separate series. Supply segmentation labels and displacement fields as NIfTI, and use a prepared 4D NIfTI stack if a scanner exports each echo or time point as a separate series.

| App | Supply | Inspect |
| --- | --- | --- |
| [Mask Compare](../../apps/mask-compare/README.md) | Two matching integer label maps | Dice, Jaccard, volume change, symmetric mean and maximum boundary distances. The difference map separates additions, removals and changed labels. |
| [ROI Statistics](../../apps/roi-statistics/README.md) | An intensity image and matched labels | Regional volumes, intensity summaries, percentiles and histograms. Histogram edges are specific to each region. |
| [Transform Studio](../../apps/transform-studio/README.md) | A moving image, target grid and saved ANTs transforms or a moving-to-fixed RAS matrix | Resampled intensities or labels and optional transformed landmark coordinates. Use nearest interpolation for labels. |
| [Cohort Explorer](../../apps/cohort-explorer/README.md) | CSV or TSV tables with a subject ID and numeric measurement | Visit distributions, IQR outliers and changes from each subject’s first observation. Clear the visit column for cross-sectional data. |
| [Connectome Studio](../../apps/connectome-studio/README.md) | A preprocessed 4D fMRI run and aligned regions | Regional signals, a Pearson matrix and a seed correlation image. Perform confound removal before importing. |
| [Radiomics](../../apps/radiomics/README.md) | A quantitative volume and matched labels | First-order features, exposed voxel-face area and symmetric co-occurrence features over six face neighbours. Preserve voxel spacing and binning when comparing runs. |
| [ASL Perfusion](../../apps/asl-perfusion/README.md) | Registered mean control, mean label and M0 images | A single-delay pCASL flow estimate and validity mask. Check timing, signal scale and sequence assumptions. |
| [T2 Mapping](../../apps/t2-mapping/README.md) | A registered 4D spin-echo stack and increasing echo times | Log-linear T2 and S0 estimates, fit quality and valid voxels. |
| [PET SUVR](../../apps/pet-suvr/README.md) | Static uptake, aligned labels and a reference label | Ratios to the selected reference mean, as a volume and regional table. |
| [MSK Measures](../../apps/msk-measures/README.md) | A scan and checked tissue labels | Tissue volumes, peak slice area, surface area, muscle asymmetry and adipose share. Set unused labels to zero for cartilage alone or bilateral muscle measurements. |
| [Rodent Atlas](../../apps/rodent-atlas/README.md) | A mouse or rat MRI and a matching template with labels | ANTs SyN alignment, transferred labels, subject-space volumes and reusable transforms. Check registration visually. |
| [Cell Tracker](../../apps/cell-tracker/README.md) | One labelled 2D TIFF per frame, ordered by filename | Centroid tracks, speeds and neighbourhood pairs. Review candidate divisions and ambiguous links. |
| [Colocalisation](../../apps/colocalisation/README.md) | Two registered, single-channel TIFF images or stacks | Pearson correlation, thresholded Manders fractions and an overlap mask. |
| [Photo Follow-up](../../apps/photo-followup/README.md) | PNG or JPEG photos or masks and a CSV of lesion circles | Areas and changes by lesion, or pixel counts if the scale is unknown. Check threshold overlays for illumination effects. |
| [Tooth Segmentation](../../apps/tooth-segmentation/README.md) | A cropped, level, single arch | Threshold and distance-watershed candidates. Skip FDI numbers for partial arches. Missing teeth, mixed dentition, bone and metal can disrupt the numbering. |
| [Orthodontic Progress](../../apps/ortho-progress/README.md) | Two or more Ceph Tracer or PA Ceph exports from one subject and method, ordered by filename | Matched measurements and visit changes. Missing and uncalibrated values remain blank. |

## Move between apps

The following actions pass files to the receiving app on the same catalogue host. The files stay in the browser.

- After ANTs registration, open Transform Studio. The fixed image, affine and both warps arrive together. Pick an additional moving image or label map. Optional landmarks use RAS millimetres and the inverse warp.
- In dwi2trx, send the TRX and fractional anisotropy (FA) map to TractStudio after tracking. LimbStack sends TCK and FA from its reconstructed limb.
- From BrkRaw, open the converted image in Brainchomp.
- From CBCT-to-Ceph, send the raw lateral projection to Ceph Tracer or the posteroanterior projection to PA Ceph. Both receive the midplane scale. Verify calibration before measuring.

Other apps use file exports. For example, load a preprocessed fastprep run and matching labels into Connectome Studio, or sequence Cellpose or StarDist label TIFFs in Cell Tracker.

## Reproduce the checks

The [source guide](analysis-examples.md) records data rights, processing steps and limits. The [browser checks](../../test-utils/analysis-workflows.mjs) verify measurements from downloaded CSV files and compare input checksums and acquisition settings against each manifest.

Run an individual app’s tests with its workspace name, for example `pnpm --filter mask-compare test` and `pnpm --filter mask-compare test:e2e`. After a production build, `node test/analysis-handoffs.smoke.mjs` checks the BrkRaw, CBCT, ANTs and LimbStack transfers. The LimbStack check uses the public brain diffusion acquisition and a signal-derived mask to exercise TCK and FA transfer. It cannot assess lower-limb reconstruction or anatomy.

The [dwi2trx hardware test](../../apps/dwi2trx/e2e/automation.spec.js) needs the reference diffusion acquisition and a GPU with 32-lane subgroups. It compares the checksums of the TRX and FA files claimed at TractStudio’s path against the downloaded results. The standalone test server runs the shared receiver there. The LimbStack transfer exercises the full TractStudio viewer.

SeedSeg’s [browser test](../../apps/seedseg/e2e/public-example.spec.js) runs the default network on PROSTATEx. It checks both the probability map and the native-grid mask, then replaces the input and checks that earlier downloads are gone. Marker positions are unknown. A separate test fixture provides known geometry for localisation checks.
