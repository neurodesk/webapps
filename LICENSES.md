# Licensing and provenance

Original Neurodesk code, shared components, site shell, build tooling, and
unmarked Neurodesk-authored files in this repository are released under the
MIT License (`LICENSE`). Individual applications, packages, executables, and
vendored third-party components that declare their own `LICENSE` or `NOTICE`
files remain under their respective licenses (most are open-source; exceptions
such as `openads` carry non-commercial academic/non-profit research terms). The
canonical source commit and declared licence for each app are recorded in
`registry/apps.yml`.

- `apps/aria-report` and `packages/aria-report`: Apache-2.0 (`apps/aria-report/LICENSE`,
  `packages/aria-report/LICENSE`, `packages/aria-report/NOTICE`); the five
  SHIVA-CMB v5 3D ResUnet microhemorrhage ONNX folds (`shiva-cmb-v5-fold0..4.onnx`)
  fetched at runtime and bundled in offline releases are a WebGPU/WASM ONNX
  adaptation of `pboutinaud/SHIVA_CMB` v5 (Tsuchida et al. 2024) redistributed
  under **CC BY-NC-SA 4.0** (non-commercial research use only; attribution and
  license terms accompany the weights on Hugging Face and in
  `models/aria-report.manifest.json`). Optional FLAMeS weights are CC-BY-4.0,
  SynthStrip is Apache-2.0, and the OpenNeuro `ds007522` example scans are CC0.
- `apps/calmar` and `packages/calmar`: MIT (`apps/calmar/LICENSE`,
  `packages/calmar/LICENSE`, `packages/calmar/NOTICE`); third-party models,
  atlases, and connectivity packs retain their own manifest terms. The CT
  lesion model `calmar-ct-lesion-aisd` was trained on AISD and is for
  non-commercial research use only, under the AISD dataset's terms (its
  manifest `licence` field); the code that trains it is MIT. The UCLH head CT
  examples are CC BY 4.0, with their attribution beside them on Hugging Face
- `apps/vesselboost` and `packages/vesselboost`: MIT (`apps/vesselboost/LICENSE`,
  `packages/vesselboost/LICENSE`, `packages/vesselboost/NOTICE`); QSM.rs and Rust
  third-party notices are under `packages/vesselboost/preprocessing/`, and
  the pretrained VesselBoost model weights are MIT
- `apps/limbstack`: `Apache-2.0 AND BSD-3-Clause AND GPL-3.0-or-later AND MPL-2.0 AND MIT`
  because the browser bundle integrates Greedy (`Apache-2.0`), Shoreline
  (`Apache-2.0 AND BSD-3-Clause`), PyHySCO (`GPL-3.0-or-later`), Patch2Self
  (`BSD-3-Clause`), MRtrix `mrdegibbs` (`MPL-2.0`), MuscleMap (`MIT`), and
  dcm2niix (`BSD-3-Clause`); `packages/limbstack` (pure scientific core without
  bundled WASM/ONNX engines) is MIT (`packages/limbstack/LICENSE`)
- `apps/spinalcordtoolbox`: MIT (`apps/spinalcordtoolbox/LICENSE`,
  `apps/spinalcordtoolbox/NOTICE`) for the web
  application AND LGPL-3.0-only for the vendored upstream Spinal Cord Toolbox
  Python modules in `apps/spinalcordtoolbox/vendor/sct/`
  (`apps/spinalcordtoolbox/vendor/sct/LICENSE`, accompanying GPL-3.0 text in
  `apps/spinalcordtoolbox/vendor/sct/GPL-3.0-LICENSE`); `packages/spinalcordtoolbox`
  (extracted segmentation pipeline without `vendor/sct`) is MIT
  (`packages/spinalcordtoolbox/LICENSE`, `packages/spinalcordtoolbox/NOTICE`)
- `apps/dicompare` and `packages/dicompare`: MIT (`apps/dicompare/LICENSE`,
  `packages/dicompare/LICENSE`, `packages/dicompare/NOTICE`)
- `apps/dicom-validator`: MIT (`apps/dicom-validator/LICENSE`,
  `apps/dicom-validator/NOTICE`); TypeScript port of `pydicom/dicom-validator`
  0.9.1 (MIT) and `pydicom` VR validation rules (MIT), bundling compact NEMA
  DICOM Standard 2026e PS3.3/PS3.4/PS3.6 lookup tables; Public Domain Siemens
  XA60 example data
- `packages/components`: MIT (`packages/components/LICENSE`)
- `packages/omezarr-convert`: Apache-2.0 (`packages/omezarr-convert/LICENSE`); its vendored OME-NGFF JSON
  schemas are under the W3C Software and Document License (`packages/omezarr-convert/schemas/LICENSE.md`,
  `packages/omezarr-convert/NOTICE`)
- `packages/node-drivers`: MIT (`packages/node-drivers/LICENSE`); Node drivers and the `brainchop-mindgrab` command line
- `apps/musclemap`: MIT (`apps/musclemap/web/LICENSE`)
- `apps/qsmbly`: MIT (`apps/qsmbly/LICENSE`)
- `packages/qsmbly`: GPL-3.0-only (`packages/qsmbly/LICENSE`, `packages/qsmbly/NOTICE`); its
  release archives redistribute the unmodified GPL-3.0-only QSMxT 9.22.0 binaries and dcm2niix
- `apps/simcortex`: Apache-2.0 (`apps/simcortex/LICENSE`);
  pretrained model weights retain CC BY 4.0 and the MNI152 registration
  template (`MNI152_T1_1mm.nii.gz`, FSL 3.3), which the offline asset
  inventory bundles, retains its separate FSL non-commercial licence;
  commercial redistribution of an offline bundle containing it requires
  separate permission under the FSL licence terms. See
  `apps/simcortex/public/THIRD_PARTY_NOTICES.txt`.
- `apps/synthsr`: Apache-2.0 (`apps/synthsr/LICENSE`); upstream attribution in `apps/synthsr/NOTICE`
- `packages/synthsr`: Apache-2.0 (`packages/synthsr/LICENSE`); shared browser/native SynthSR pipeline
- `apps/seedseg` web application: MIT (`apps/seedseg/web/LICENSE`)
- `apps/deface`: BSD-2-Clause (`apps/deface/LICENSE`)
- `apps/study-deidentify` and `packages/study-deidentify`: MIT (`apps/study-deidentify/LICENSE`,
  `packages/study-deidentify/LICENSE`); attribution in `apps/study-deidentify/NOTICE`. The app runs
  `@neurodesk/deface` (BSD-2-Clause: niimath and MindGrab), the dcm2niix WebAssembly build and
  fflate (MIT); the MNI152NLin2009cAsym template keeps the permissive notice of the McConnell
  Brain Imaging Centre (`packages/deface/NOTICE`), and the example DICOM series is CC BY 4.0
- `apps/easy-mp2rage` and `packages/easy-mp2rage`: GPL-3.0-or-later
  (`apps/easy-mp2rage/LICENSE`, `packages/easy-mp2rage/LICENSE`,
  `packages/easy-mp2rage/NOTICE`); written by Thomas B. Shaw
  (`thomshaw92/Easy-MP2RAGE-T1-Map`) as a Rust/WebAssembly port of José
  Marques's `MP2RAGE-related-scripts` (GPL-3.0)
- `apps/niimath`: BSD-2-Clause (`apps/niimath/LICENSE`)
- `apps/microscope-qc`: MIT (`apps/microscope-qc/LICENSE`); its PSF and field-illumination code is written
  from the MetroloJ_QC paper, and its Gaussian blur is a port of ImageJ 1's public-domain `GaussianBlur`.
  MetroloJ_QC (no licence file) and Fiji ran only as external validation references
- `apps/calcium-imaging`: MIT (`apps/calcium-imaging/LICENSE`); its motion correction, ROI, ΔF/F and
  OASIS code is written from the papers. CaImAn (GPL-2.0), OASIS (GPL-3.0) and scikit-image ran only
  as external validation references; their outputs, not their code, are in `apps/calcium-imaging/test/fixtures`
- `apps/cryo-em`: MIT (`apps/cryo-em/LICENSE`); it builds RELION job specifications and displays their
  results. RELION (GPL-2.0) and CTFFIND run only on the user's cluster inside the Neurodesk relion container
- `apps/stitching`: MIT (`apps/stitching/LICENSE`); its registration, optimisation and fusion code is
  written from Preibisch et al. 2009. Fiji's Stitching plugin (GPL-2.0) ran only as an external validation
  reference; its outputs, not its code, are in `apps/stitching/validation`
- `packages/degibbs`: MPL-2.0 (`packages/degibbs/LICENSE`), as the MRtrix3 `mrdegibbs` source it ports;
  attribution in `packages/degibbs/NOTICE`. It holds the degibbs WebAssembly module and command line
- `packages/n4`: Apache-2.0 AND MPL-2.0 (`packages/n4/LICENSE`): ANTs N4 in WebAssembly (Apache-2.0) and the
  MRtrix3 `dwibiascorrect ants` procedure (MPL-2.0); attribution in `packages/n4/NOTICE`. It holds the
  N4 WebAssembly module and the n4 command line
- `packages/dwidenoise`: BSD-3-Clause (`packages/dwidenoise/LICENSE`), as the DIPY 1.12.1 Patch2Self source it ports;
  attribution in `packages/dwidenoise/NOTICE`. It holds the dwidenoise WebAssembly module and command line
- `packages/laynii`: BSD-3-Clause (`packages/laynii/LICENSE`), compiled from pinned upstream LayNii v2.10.0 (`LN2_LAYERS` and `LN2_PROFILE`) in single-threaded WebAssembly; attribution in `packages/laynii/NOTICE`
- `apps/laynii`: BSD-3-Clause (`packages/laynii/LICENSE`), browser interface for `@neurodesk/laynii`
- `apps/glmsingle`: BSD-2-Clause AND BSD-3-Clause (`apps/glmsingle/LICENSE`, `apps/glmsingle/NOTICE`), browser-native JavaScript port of `cvnlab/GLMsingle` v1.2.0 (BSD-3-Clause, Copyright (c) 2021, Kendrick Kay, including the official 20-HRF library `getcanonicalhrflibrary.tsv`) and `nrdg/fracridge` v2.0 (BSD-2-Clause, Copyright (c) 2016, Kendrick Kay and Ariel Rokem); the pinned OpenNeuro `ds000102` example scans and events are PDDL
- `packages/aurora`: Apache-2.0 (`packages/aurora/LICENSE`, `packages/aurora/NOTICE`), browser and CLI inference pipeline for `BrainLesion/AURORA` v0.2.7 (`t1c-o_best`); pretrained model weights from Zenodo 10557069 are CC-BY-4.0 (`models/aurora.manifest.json`)
- `apps/aurora`: Apache-2.0 (`packages/aurora/LICENSE`), browser interface for `@neurodesk/aurora`
- `packages/brats-preprocess`: Apache-2.0 (`packages/brats-preprocess/LICENSE`, `packages/brats-preprocess/NOTICE`), shared BraTS/SRI24 rigid alignment (`@neurodesk/greedy`, Apache-2.0), brain extraction (SynthStrip package code Apache-2.0, SynthStrip weights `synthstrip-browser.onnx` from Hoopes et al. 2022 at `https://surfer.nmr.mgh.harvard.edu/docs/synthstrip/` under **CC BY 4.0** `https://creativecommons.org/licenses/by/4.0/` converted from PyTorch to ONNX with split decoder operations by Neurodesk; MindGrab MIT; BET MIT) and native-grid back-projection; the pinned SRI24 T1 template (`atlastImage.nii.gz` from `CBICA/CaPTk`, Rohlfing et al. 2010) is redistributed separately and unmodified under **CC BY-SA 3.0** (`registry/templates.json`)
- `packages/instanseg`: Apache-2.0 (`packages/instanseg/LICENSE`, `packages/instanseg/NOTICE`), browser inference pipeline and post-processing port for `instanseg/instanseg` v0.1.2 (`brightfield_nuclei` from `instanseg_models_v0.1.1`, Apache-2.0; `models/instanseg.manifest.json`)
- `apps/instanseg`: Apache-2.0 (`packages/instanseg/LICENSE`), browser interface for `@neurodesk/instanseg`
- `packages/blastct`: Apache-2.0 (`packages/blastct/LICENSE`, `packages/blastct/NOTICE`), browser geometry resampling, normalization, and DeepMedic tiling pipeline for `biomedia-mira/blast-ct` v2.1.0 (v2 multi-centre model, checkpoint 1, Apache-2.0; `models/blastct.manifest.json`)
- `apps/blastct`: Apache-2.0 (`packages/blastct/LICENSE`), browser interface for `@neurodesk/blastct`
- `apps/brainqcnet` and `packages/brainqcnet`: Apache-2.0 (`packages/brainqcnet/LICENSE`,
  `packages/brainqcnet/NOTICE`); the ResNet152 ProtoPNet ONNX weights
  (`brainqcnet-resnet152-19112020.onnx`) fetched at runtime and bundled in offline
  releases are an ONNX converted copy (no retraining) of `garciaml/BrainQCNet`
  (`10push0.8167.pth`, Garcia, Dosenbach & Kelly 2024) redistributed under
  **CC BY-NC-SA 4.0** (non-commercial use, attribution, ShareAlike; trained on
  ABIDE I; license terms accompany the weights on Hugging Face and in
  `models/brainqcnet.manifest.json`). The MR-ART example scans (OpenNeuro
  `ds004173`) are CC0.
- `packages/brkraw`: GPL-3.0-only (`packages/brkraw/LICENSE`, `packages/brkraw/NOTICE`), JavaScript port of Bruker ParaVision JCAMP-DX, `2dseq`, and affine conversion from `BrkRaw/brkraw` v0.5.7 (`5664cef2`, GPL-3.0-only)
- `apps/brkraw`: GPL-3.0-only (`packages/brkraw/LICENSE`), browser interface for `@neurodesk/brkraw`
- `packages/petpvc`: Apache-2.0 (`packages/petpvc/LICENSE`, `packages/petpvc/NOTICE`), JavaScript port of `UCL/PETPVC` v1.2.12 (`8a62640d`, Apache-2.0) and ITK v5.4.8 `GaussianOperator` / `DiscreteGaussianImageFilter` (Apache-2.0)
- `apps/petpvc`: Apache-2.0 (`packages/petpvc/LICENSE`), browser interface for `@neurodesk/petpvc`
- `packages/phantomkit`: Apache-2.0 (`packages/phantomkit/LICENSE`), browser port of MRI/PET phantom QA routines from `Australian-Imaging-Service/phantomkit` (`22aae4e1`, Apache-2.0)
- `apps/phantomkit`: Apache-2.0 AND BSD-3-Clause AND MPL-2.0 (`apps/phantomkit/LICENSE`, `apps/phantomkit/NOTICE`), browser interface for `@neurodesk/phantomkit` bundling `@neurodesk/dwidenoise` (BSD-3-Clause), `@neurodesk/degibbs` (MPL-2.0), and `@neurodesk/n4` (Apache-2.0 AND MPL-2.0)
- `apps/rapidtide`: Apache-2.0 (`apps/rapidtide/LICENSE`, `apps/rapidtide/NOTICE`), browser algorithmic port of `bbfrederick/rapidtide` v3.2.0 hemodynamic time-lag / sLFO cross-correlation mapping and GLM physiological denoising
- `apps/stardist`: BSD-3-Clause (`apps/stardist/LICENSE`), as the StarDist 0.9.1 and CSBDeep 0.8.1 code it
  ports and the pretrained `2D_versatile_fluo`, `2D_versatile_he`, `2D_paper_dsb2018` and `3D_demo` models
  it runs; attribution, and the Boost Software License of the bundled `clipper-lib`, in `apps/stardist/NOTICE`.
  The build ships both files at the app's root
- `apps/cellpose`: BSD-3-Clause (`apps/cellpose/LICENSE`), as the Cellpose 3.1.1.1 code it ports and the
  pretrained `cyto3` and `nuclei` models it runs (Copyright HHMI); attribution and the CC-BY-NC note for
  parts of the `cyto3` and `nuclei` training sets in `apps/cellpose/NOTICE`. The build ships both files at the app's root
- `apps/spot-detection`: BSD-3-Clause (`apps/spot-detection/LICENSE`), as the Big-FISH 0.6.2 source it ports;
  attribution, and the fdlibm notice of its erf, in `apps/spot-detection/NOTICE`. The build copies both into the app
- `apps/lightsheet-atlas`: Apache-2.0 AND BSD-3-Clause: its cell detection (`src/detect.js`) ports cellfinder 1.10.1
  (BSD-3-Clause, `apps/lightsheet-atlas/LICENSE-cellfinder`); attribution in `apps/lightsheet-atlas/NOTICE`, served with
  the app as `THIRD_PARTY_NOTICES.txt`. The Allen CCFv3 atlas it downloads, which both offline asset inventories
  bundle, is for research and noncommercial use only under the Allen Institute terms of use; commercial
  redistribution of an offline bundle containing it needs the Allen Institute's written permission
- `apps/radtract`: Apache-2.0 AND BSD-3-Clause: ported from MIC-DKFZ/radtract 0.2.4 (Apache-2.0,
  `apps/radtract/LICENSE`), with PyRadiomics 3.1.0 Marching Cubes triangulation and mesh geometry
  (`src/engine/marching-cubes.js`, derived from `radiomics/src/cshape.c`, BSD-3-Clause,
  `apps/radtract/LICENSE-pyradiomics`); attribution in `apps/radtract/NOTICE`. The build ships all three files at the app's root
- `apps/microsam`: MIT (`apps/microsam/LICENSE`); it ports micro-sam 1.8.14 (MIT) and Pillow 13.0.0's bilinear
  resampling (MIT-CMU) and downloads micro-sam's `vit_t_lm` model (CC BY 4.0, from Apache-2.0 MobileSAM and
  Segment Anything); attribution in `apps/microsam/NOTICE`, the Apache-2.0 text for the traced MobileSAM and
  Segment Anything graphs in `apps/microsam/LICENSE-APACHE-2.0`. The build ships the three files at the app's root
- `packages/deconvolution`: MIT (`packages/deconvolution/LICENSE`); the WebAssembly build of
  `exes/deconvolution` (MIT), statically linking RustFFT, RealFFT, libm and the other crates in
  `packages/deconvolution/THIRD_PARTY_NOTICES.md` (generated from the Cargo lock with their licence
  texts); libm's Bessel functions carry the FreeBSD msun / Sun Microsystems notice
  (`packages/deconvolution/NOTICE`). `apps/deconvolution` stages these files in its build under `licenses/`.
- `packages/pepolar`: Apache-2.0 AND BSD-3-Clause (`packages/pepolar/LICENSE`,
  `packages/pepolar/NOTICE`); the WebAssembly build of `exes/dwi/pepolar` (clean-room
  Andersson et al. 2003 reverse-PE cubic B-spline estimator, Apache-2.0, no FSL code)
  and its `exes/dwi/pe-field` dependency (QSIPrep BSD-3-Clause)
- `packages/shoreline`: Apache-2.0 AND BSD-3-Clause (`packages/shoreline/LICENSE`,
  `packages/shoreline/NOTICE`); the WebAssembly build of `exes/dwi/shoreline`, whose 3dSHORE
  and topup displacement crates port QSIPrep and DIPY code (BSD-3-Clause)
- `apps/dwicorrect`: Apache-2.0 AND BSD-3-Clause AND GPL-3.0-or-later
  (`apps/dwicorrect/LICENSE`, `apps/dwicorrect/NOTICE`): combines `@neurodesk/shoreline`
  (Apache-2.0, QSIPrep and DIPY BSD-3-Clause) and the GPL-3.0-or-later PyHySCO port
  in `@neurodesk/sdc` (`packages/sdc/LICENSE`) for the susceptibility field
- `apps/sdc` and `packages/sdc`: `apps/sdc` is GPL-3.0-or-later and `packages/sdc` is
  GPL-3.0-or-later AND Apache-2.0 AND BSD-3-Clause (`packages/sdc/LICENSE`,
  `packages/sdc/NOTICE`): the PyHySCO port (GPL-3.0-or-later), the sdcflows SyN-SDC port and field fit
  (Apache-2.0, BSD-3-Clause) and the sdc command line. Its archives bundle the SyN-SDC prior with its
  notices: sdcflows' distortion atlas (CC-BY-4.0, Treiber et al. 2016) and affine (Apache-2.0), and the
  MNI152NLin2009cAsym template under its own licence
- `apps/shim-toolbox` and `packages/shim-toolbox`: GPL-3.0-only (`apps/shim-toolbox/LICENSE`,
  `apps/shim-toolbox/NOTICE`, `packages/shim-toolbox/LICENSE`, `packages/shim-toolbox/NOTICE`):
  browser-native port of B0 shimming algorithms from Shimming Toolbox v1.5.0 (NeuroPoly Lab, GPL-3.0)
- `packages/niftyreg`: BSD-3-Clause (`packages/niftyreg/LICENSE`, `packages/niftyreg/NOTICE`), compiled from upstream NiftyReg (`reg_aladin`) in single-threaded WebAssembly
- `packages/niimath`: BSD-2-Clause (`packages/niimath/LICENSE`); niimath attribution in `packages/niimath/NOTICE`
- `apps/me-ica`: LGPL-2.1-only (`apps/me-ica/LICENSE`, `apps/me-ica/NOTICE`), as the `@niivue/meica` package it ships (LGPL-2.1-only, from
  https://github.com/niivue/meica-rs; a port of tedana, LGPL-2.1, and mapca and GIFT, GPL-2.0,
  whose developers permitted the LGPL-2.1)
- `apps/mri2vid`: BSD-3-Clause (`apps/mri2vid/LICENSE`)
- `packages/mri2vid`: BSD-3-Clause (`packages/mri2vid/LICENSE`); the shared
  mri2vid pipeline and its command line. The vendored muxers are MIT and the
  label font is public domain. The command line's VP9 encoder,
  `@libav.js/variant-vp9-opus`, is FFmpeg (LGPL-2.1-or-later) with libvpx and
  Opus (BSD-3-Clause), shipped unmodified as a separate replaceable module
  (`packages/mri2vid/NOTICE`).
- `apps/dcm2niix`: MIT (`apps/dcm2niix/LICENSE`); it runs the dcm2niix
  WebAssembly build (BSD, with OpenJPEG and CharLS) and its example is CC BY 4.0
  TCIA data. Notices are in `apps/dcm2niix/NOTICE`.
- `apps/browserqc`: BSD-2-Clause (`apps/browserqc/LICENSE`)
- `apps/surfannotate`: MIT (`apps/surfannotate/LICENSE`); bundled third-party
  notices in `apps/surfannotate/THIRD-PARTY.md`
- `apps/openads`, `packages/openads`: JHU Non-Profit Research Software License Agreement (`apps/openads/LICENSE`, `packages/openads/LICENSE`, `© The Johns Hopkins University`); derived from OpenADS (ADSWeb) and StrokeView by Andreia V. Faria, Chin-Fu Liu, and the Faria Lab (Johns Hopkins University School of Medicine). Non-commercial academic and non-profit research use only; attribution and third-party notices are in `apps/openads/NOTICE` and `packages/openads/NOTICE`.
- `apps/dwi2trx`: BSD-2-Clause AND BSD-3-Clause (`packages/dwi2trx/LICENSE`,
  `apps/dwi2trx/NOTICE`, and vendored `@dipy/gpu-streamlines` under BSD-3-Clause
  in `apps/dwi2trx/vendor/gpu-streamlines/LICENSE`)
- `apps/fastprep`: GPL-3.0-or-later (`apps/fastprep/LICENSE`,
  `apps/fastprep/NOTICE`), because it bundles `@neurodesk/sdc`
  (GPL-3.0-or-later) and `@niivue/meica` (LGPL-2.1-only); `packages/fastprep`
  orchestration source and `exes/fastprep` / `exes/glm` are Apache-2.0
  (`packages/fastprep/LICENSE`, `packages/fastprep/NOTICE`)
- `apps/noddi` and `packages/noddi`: Apache-2.0 AND BSD-3-Clause AND MIT AND
  Artistic-2.0 (`packages/noddi/LICENSE`, `packages/noddi/LICENSE-NODDI-TOOLBOX`,
  `packages/noddi/NOTICE`)
- `apps/topofit` and `packages/topofit`: GPL-3.0-only (`packages/topofit/LICENSE`,
  `packages/topofit/NOTICE`, BrainNet / TopoFit)
- `apps/videpe`: AGPL-3.0-only (`apps/videpe/LICENSE`, `apps/videpe/NOTICE`), upstream-synced from `VIDEPE/videpe` (Epilepsy and Brain Networks Lab, University of Geneva / HUG); its corresponding source and modifications are published in `https://github.com/neurodesk/webapps` (`apps/videpe`) and `CORRESPONDING-SOURCE.txt` is staged alongside the built app
- `packages/syncro`: Apache-2.0 (`packages/syncro/LICENSE`, `packages/syncro/NOTICE`);
  it normalizes to the open `tpl-MNI152NLin2009cAsym` 1 mm brain template
  downloaded from Hugging Face under the permissive McConnell Brain Imaging
  Centre (McGill University) notice (`packages/syncro/data/MNI152-LICENSE.txt`)
- `apps/tractseg` and `packages/tractseg`: Apache-2.0 (`apps/tractseg/LICENSE`,
  `packages/tractseg/LICENSE`, `apps/tractseg/NOTICE`, `packages/tractseg/NOTICE`);
  exports the official MIC-DKFZ/TractSeg 2.10.0 pretrained 2D multi-view U-Net
  bundle and endings weights (Apache-2.0, `models/tractseg.manifest.json`) to ONNX
  for ONNX Runtime Web, and uses OpenNeuro `ds006676` diffusion MRI data (CC0) as
  its pinned example and reference validation dataset
- `apps/fetalsegmentation` and `packages/fetalsegmentation`: GPL-3.0-only
  (`apps/fetalsegmentation/LICENSE`, `packages/fetalsegmentation/LICENSE`,
  `apps/fetalsegmentation/NOTICE`, `packages/fetalsegmentation/NOTICE`); exports
  the official SVRTK `auto-proc-svrtk` BOUNTI 3D fetal brain extraction and
  19-label tissue parcellation MONAI checkpoints (GPL-3.0-only,
  `models/fetalsegmentation.manifest.json`) to ONNX for ONNX Runtime Web with
  SVRTK/MIRTK (Apache-2.0) preprocessing conventions, and uses the KCL dHCP
  30-week T2w fetal brain MRI atlas volume (CC0-1.0) as its pinned example and
  reference validation dataset

Model and atlas licences are separate from application source licences. Scientific
asset manifests record their known licence and provenance; `NOASSERTION` means the
licence must be clarified before redistribution beyond the existing project scope.

## Homepage easter egg data

The human pial artery segmentation used by the homepage game (Vessel Surfer) is Subject 02's 140 µm whole-brain 7T time-of-flight arterial segmentation from Bollmann S, Mattern H, Bernier M, Robinson SD, Park D, Speck O, Polimeni JR. *Imaging of the pial arterial vasculature of the human brain in vivo using high-resolution 7T time-of-flight angiography.* eLife 2022;11:e71186, https://doi.org/10.7554/eLife.71186, shared on OSF at https://doi.org/10.17605/OSF.IO/NR6GC. The OSF project does not declare a data license; the article itself is CC BY 4.0. Attribution, pinned source checksum and processing changes are in `site/easter-eggs/vessel-surfer/public/data/ATTRIBUTION.md`. Derived assets are downloaded from the pinned Hugging Face revision in `data-manifest.json` during build; this data is separate from the site source license.

## Non-MIT inventory

Complete inventory of every application in `registry/apps.yml` and every workspace package in `packages/*/package.json` whose declared license is not `MIT`. Verified by `test/licenses.test.mjs`.

### Non-MIT applications

| Directory | Declared license | License / notice files |
| --- | --- | --- |
| `apps/ants` | `Apache-2.0` | `packages/ants/LICENSE`, `packages/ants/NOTICE` |
| `apps/ants-denoise` | `Apache-2.0` | `packages/ants-denoise/LICENSE`, `packages/ants-denoise/NOTICE` |
| `apps/aria-report` | `Apache-2.0` | `packages/aria-report/LICENSE`, `packages/aria-report/NOTICE` |
| `apps/aurora` | `Apache-2.0` | `packages/aurora/LICENSE`, `packages/aurora/NOTICE` |
| `apps/bison` | `Apache-2.0` | `packages/bison/LICENSE`, `packages/bison/NOTICE` |
| `apps/blastct` | `Apache-2.0` | `packages/blastct/LICENSE`, `packages/blastct/NOTICE` |
| `apps/brain-extraction` | `Apache-2.0` | `packages/brain-extraction/LICENSE`, `packages/brain-extraction/NOTICE` |
| `apps/brainqcnet` | `Apache-2.0` | `packages/brainqcnet/LICENSE`, `packages/brainqcnet/NOTICE` |
| `apps/brkraw` | `GPL-3.0-only` | `packages/brkraw/LICENSE`, `packages/brkraw/NOTICE` |
| `apps/browserqc` | `BSD-2-Clause` | `apps/browserqc/LICENSE`, `packages/browserqc/NOTICE` |
| `apps/cellpose` | `BSD-3-Clause` | `apps/cellpose/LICENSE`, `apps/cellpose/NOTICE` |
| `apps/deface` | `BSD-2-Clause` | `apps/deface/LICENSE`, `packages/deface/NOTICE` |
| `apps/degibbs` | `MPL-2.0` | `packages/degibbs/LICENSE`, `packages/degibbs/NOTICE` |
| `apps/dental-segmentator` | `Apache-2.0` | `apps/dental-segmentator/LICENSE`, `apps/dental-segmentator/NOTICE` |
| `apps/disconnectome` | `BSD-2-Clause` | `apps/disconnectome/LICENSE`, `apps/disconnectome/NOTICE` |
| `apps/dwi2trx` | `BSD-2-Clause AND BSD-3-Clause` | `packages/dwi2trx/LICENSE`, `apps/dwi2trx/NOTICE` |
| `apps/dwicorrect` | `Apache-2.0 AND BSD-3-Clause AND GPL-3.0-or-later` | `apps/dwicorrect/LICENSE`, `apps/dwicorrect/NOTICE` |
| `apps/dwidenoise` | `BSD-3-Clause` | `packages/dwidenoise/LICENSE`, `packages/dwidenoise/NOTICE` |
| `apps/easy-mp2rage` | `GPL-3.0-or-later` | `apps/easy-mp2rage/LICENSE`, `packages/easy-mp2rage/NOTICE` |
| `apps/edgereg` | `BSD-2-Clause` | `packages/edgereg/LICENSE`, `packages/edgereg/NOTICE` |
| `apps/elastix` | `Apache-2.0` | `packages/elastix/LICENSE`, `packages/elastix/NOTICE` |
| `apps/fastprep` | `GPL-3.0-or-later` | `apps/fastprep/LICENSE`, `apps/fastprep/NOTICE` |
| `apps/fireants` | `Apache-2.0` | `packages/fireants/LICENSE`, `packages/fireants/NOTICE` |
| `apps/gliomoda` | `Apache-2.0` | `packages/gliomoda/LICENSE`, `packages/gliomoda/NOTICE` |
| `apps/glmsingle` | `BSD-2-Clause AND BSD-3-Clause` | `apps/glmsingle/LICENSE`, `apps/glmsingle/NOTICE` |
| `apps/greedy` | `Apache-2.0` | `packages/greedy/LICENSE`, `packages/greedy/NOTICE` |
| `apps/hmc` | `Apache-2.0 AND BSD-3-Clause AND BSD-2-Clause AND MIT` | `packages/hmc/LICENSE`, `packages/hmc/NOTICE` |
| `apps/instanseg` | `Apache-2.0` | `packages/instanseg/LICENSE`, `packages/instanseg/NOTICE` |
| `apps/laynii` | `BSD-3-Clause` | `packages/laynii/LICENSE`, `packages/laynii/NOTICE` |
| `apps/lcmodel` | `BSD-3-Clause` | `packages/lcmodel/LICENSE`, `packages/lcmodel/NOTICE` |
| `apps/lightsheet-atlas` | `Apache-2.0 AND BSD-3-Clause` | `packages/lightsheet-atlas/LICENSE`, `apps/lightsheet-atlas/NOTICE` |
| `apps/limbstack` | `Apache-2.0 AND BSD-3-Clause AND GPL-3.0-or-later AND MPL-2.0 AND MIT` | `packages/limbstack/LICENSE` |
| `apps/lst-ai` | `Apache-2.0` | `packages/lst-ai/LICENSE`, `packages/lst-ai/NOTICE` |
| `apps/me-ica` | `LGPL-2.1-only` | `apps/me-ica/LICENSE`, `apps/me-ica/NOTICE` |
| `apps/medsam2` | `Apache-2.0` | `apps/medsam2/LICENSE`, `apps/medsam2/NOTICE` |
| `apps/mri2vid` | `BSD-3-Clause` | `apps/mri2vid/LICENSE`, `apps/mri2vid/NOTICE` |
| `apps/n4` | `Apache-2.0 AND MPL-2.0` | `packages/n4/LICENSE`, `packages/n4/NOTICE` |
| `apps/neuromorph` | `Apache-2.0` | `packages/neuromorph/LICENSE`, `packages/neuromorph/NOTICE` |
| `apps/niimath` | `BSD-2-Clause` | `apps/niimath/LICENSE`, `packages/niimath/NOTICE` |
| `apps/noddi` | `Apache-2.0 AND BSD-3-Clause AND MIT AND Artistic-2.0` | `packages/noddi/LICENSE`, `packages/noddi/NOTICE` |
| `apps/omezarr-convert` | `Apache-2.0` | `packages/omezarr-convert/LICENSE`, `packages/omezarr-convert/NOTICE` |
| `apps/openads` | `JHU-Non-Profit-Research` | `apps/openads/LICENSE`, `apps/openads/NOTICE` |
| `apps/petpvc` | `Apache-2.0` | `packages/petpvc/LICENSE`, `packages/petpvc/NOTICE` |
| `apps/phantomkit` | `Apache-2.0 AND BSD-3-Clause AND MPL-2.0` | `apps/phantomkit/LICENSE`, `apps/phantomkit/NOTICE` |
| `apps/pypet2bids` | `MIT AND BSD-2-Clause` | `apps/pypet2bids/LICENSE` |
| `apps/radtract` | `Apache-2.0 AND BSD-3-Clause` | `apps/radtract/LICENSE`, `apps/radtract/LICENSE-pyradiomics`, `apps/radtract/NOTICE` |
| `apps/rapidtide` | `Apache-2.0` | `apps/rapidtide/LICENSE`, `apps/rapidtide/NOTICE` |
| `apps/samsrf` | `BSD-3-Clause` | `packages/samsrf/LICENSE`, `packages/samsrf/NOTICE` |
| `apps/sdc` | `GPL-3.0-or-later` | `packages/sdc/LICENSE`, `packages/sdc/NOTICE` |
| `apps/shim-toolbox` | `GPL-3.0-only` | `apps/shim-toolbox/LICENSE`, `apps/shim-toolbox/NOTICE` |
| `apps/simcortex` | `Apache-2.0` | `apps/simcortex/LICENSE` |
| `apps/spinalcordtoolbox` | `MIT AND LGPL-3.0-only` | `apps/spinalcordtoolbox/LICENSE`, `apps/spinalcordtoolbox/NOTICE` |
| `apps/spot-detection` | `BSD-3-Clause` | `apps/spot-detection/LICENSE`, `apps/spot-detection/NOTICE` |
| `apps/stardist` | `BSD-3-Clause` | `apps/stardist/LICENSE`, `apps/stardist/NOTICE` |
| `apps/structure-tensor` | `Apache-2.0` | `packages/structure-tensor/LICENSE`, `packages/structure-tensor/NOTICE` |
| `apps/syncro` | `Apache-2.0` | `packages/syncro/LICENSE`, `packages/syncro/NOTICE` |
| `apps/synthseg` | `Apache-2.0` | `packages/synthseg/LICENSE`, `apps/synthseg/NOTICE` |
| `apps/synthsr` | `Apache-2.0` | `apps/synthsr/LICENSE`, `apps/synthsr/NOTICE` |
| `apps/topofit` | `GPL-3.0-only` | `packages/topofit/LICENSE`, `packages/topofit/NOTICE` |
| `apps/totalsegmentator` | `Apache-2.0` | `packages/totalsegmentator/LICENSE`, `packages/totalsegmentator/NOTICE` |
| `apps/tractseg` | `Apache-2.0` | `apps/tractseg/LICENSE`, `apps/tractseg/NOTICE` |
| `apps/fetalsegmentation` | `GPL-3.0-only` | `apps/fetalsegmentation/LICENSE`, `apps/fetalsegmentation/NOTICE` |
| `apps/tumour-report` | `Apache-2.0` | `packages/tumour-report/LICENSE`, `packages/tumour-report/NOTICE` |
| `apps/videpe` | `AGPL-3.0-only` | `apps/videpe/LICENSE`, `apps/videpe/NOTICE` |
| `apps/white-matter-lesions` | `Apache-2.0` | `packages/white-matter-lesions/LICENSE`, `packages/white-matter-lesions/NOTICE` |
| `apps/zarro` | `BSD-2-Clause` | `apps/zarro/LICENSE` |

### Non-MIT workspace packages

| Directory | Declared license | License / notice files |
| --- | --- | --- |
| `packages/ants` | `Apache-2.0` | `packages/ants/LICENSE`, `packages/ants/NOTICE` |
| `packages/ants-denoise` | `Apache-2.0` | `packages/ants-denoise/LICENSE`, `packages/ants-denoise/NOTICE` |
| `packages/aria-report` | `Apache-2.0` | `packages/aria-report/LICENSE`, `packages/aria-report/NOTICE` |
| `packages/aurora` | `Apache-2.0` | `packages/aurora/LICENSE`, `packages/aurora/NOTICE` |
| `packages/bison` | `Apache-2.0` | `packages/bison/LICENSE`, `packages/bison/NOTICE` |
| `packages/blastct` | `Apache-2.0` | `packages/blastct/LICENSE`, `packages/blastct/NOTICE` |
| `packages/brain-extraction` | `Apache-2.0` | `packages/brain-extraction/LICENSE`, `packages/brain-extraction/NOTICE` |
| `packages/brainqcnet` | `Apache-2.0` | `packages/brainqcnet/LICENSE`, `packages/brainqcnet/NOTICE` |
| `packages/brats-preprocess` | `Apache-2.0` | `packages/brats-preprocess/LICENSE`, `packages/brats-preprocess/NOTICE` |
| `packages/brkraw` | `GPL-3.0-only` | `packages/brkraw/LICENSE`, `packages/brkraw/NOTICE` |
| `packages/browserqc` | `BSD-2-Clause` | `packages/browserqc/LICENSE`, `packages/browserqc/NOTICE` |
| `packages/cellpose` | `BSD-3-Clause` | `packages/cellpose/LICENSE`, `packages/cellpose/NOTICE` |
| `packages/deface` | `BSD-2-Clause` | `packages/deface/LICENSE`, `packages/deface/NOTICE` |
| `packages/degibbs` | `MPL-2.0` | `packages/degibbs/LICENSE`, `packages/degibbs/NOTICE` |
| `packages/dwi2trx` | `BSD-2-Clause` | `packages/dwi2trx/LICENSE`, `packages/dwi2trx/NOTICE` |
| `packages/dwicorrect` | `Apache-2.0 AND BSD-3-Clause AND GPL-3.0-or-later` | `packages/dwicorrect/LICENSE`, `packages/dwicorrect/NOTICE` |
| `packages/dwidenoise` | `BSD-3-Clause` | `packages/dwidenoise/LICENSE`, `packages/dwidenoise/NOTICE` |
| `packages/easy-mp2rage` | `GPL-3.0-or-later` | `packages/easy-mp2rage/LICENSE`, `packages/easy-mp2rage/NOTICE` |
| `packages/edgereg` | `BSD-2-Clause` | `packages/edgereg/LICENSE`, `packages/edgereg/NOTICE` |
| `packages/elastix` | `Apache-2.0` | `packages/elastix/LICENSE`, `packages/elastix/NOTICE` |
| `packages/fastprep` | `Apache-2.0` | `packages/fastprep/LICENSE`, `packages/fastprep/NOTICE` |
| `packages/fireants` | `Apache-2.0` | `packages/fireants/LICENSE`, `packages/fireants/NOTICE` |
| `packages/gliomoda` | `Apache-2.0` | `packages/gliomoda/LICENSE`, `packages/gliomoda/NOTICE` |
| `packages/greedy` | `Apache-2.0` | `packages/greedy/LICENSE`, `packages/greedy/NOTICE` |
| `packages/hmc` | `Apache-2.0 AND BSD-3-Clause AND BSD-2-Clause AND MIT` | `packages/hmc/LICENSE`, `packages/hmc/NOTICE` |
| `packages/hmc-registration` | `Apache-2.0` | `packages/hmc-registration/LICENSE`, `packages/hmc-registration/NOTICE` |
| `packages/instanseg` | `Apache-2.0` | `packages/instanseg/LICENSE`, `packages/instanseg/NOTICE` |
| `packages/laynii` | `BSD-3-Clause` | `packages/laynii/LICENSE`, `packages/laynii/NOTICE` |
| `packages/lcmodel` | `BSD-3-Clause` | `packages/lcmodel/LICENSE`, `packages/lcmodel/NOTICE` |
| `packages/lightsheet-atlas` | `Apache-2.0` | `packages/lightsheet-atlas/LICENSE`, `packages/lightsheet-atlas/NOTICE` |
| `packages/lst-ai` | `Apache-2.0` | `packages/lst-ai/LICENSE`, `packages/lst-ai/NOTICE` |
| `packages/mri2vid` | `BSD-3-Clause` | `packages/mri2vid/LICENSE`, `packages/mri2vid/NOTICE` |
| `packages/n4` | `Apache-2.0 AND MPL-2.0` | `packages/n4/LICENSE`, `packages/n4/NOTICE` |
| `packages/neuromorph` | `Apache-2.0` | `packages/neuromorph/LICENSE`, `packages/neuromorph/NOTICE` |
| `packages/niftyreg` | `BSD-3-Clause` | `packages/niftyreg/LICENSE`, `packages/niftyreg/NOTICE` |
| `packages/nii2tvx` | `BSD-2-Clause` | `packages/nii2tvx/LICENSE`, `packages/nii2tvx/NOTICE` |
| `packages/niimath` | `BSD-2-Clause` | `packages/niimath/LICENSE`, `packages/niimath/NOTICE` |
| `packages/noddi` | `Apache-2.0 AND BSD-3-Clause AND MIT AND Artistic-2.0` | `packages/noddi/LICENSE`, `packages/noddi/NOTICE` |
| `packages/omezarr-convert` | `Apache-2.0` | `packages/omezarr-convert/LICENSE`, `packages/omezarr-convert/NOTICE` |
| `packages/openads` | `SEE LICENSE IN LICENSE` | `packages/openads/LICENSE`, `packages/openads/NOTICE` |
| `packages/pepolar` | `Apache-2.0 AND BSD-3-Clause` | `packages/pepolar/LICENSE`, `packages/pepolar/NOTICE` |
| `packages/petpvc` | `Apache-2.0` | `packages/petpvc/LICENSE`, `packages/petpvc/NOTICE` |
| `packages/phantomkit` | `Apache-2.0` | `packages/phantomkit/LICENSE` |
| `packages/pipeline-drivers` | `Apache-2.0` | `packages/pipeline-drivers/LICENSE` |
| `packages/qsmbly` | `GPL-3.0-only` | `packages/qsmbly/LICENSE`, `packages/qsmbly/NOTICE` |
| `packages/registration` | `Apache-2.0` | `packages/registration/LICENSE`, `packages/registration/NOTICE` |
| `packages/samsrf` | `SEE LICENSE IN LICENSE` | `packages/samsrf/LICENSE`, `packages/samsrf/NOTICE` |
| `packages/sdc` | `GPL-3.0-or-later AND Apache-2.0 AND BSD-3-Clause` | `packages/sdc/LICENSE`, `packages/sdc/NOTICE` |
| `packages/shim-toolbox` | `GPL-3.0-only` | `packages/shim-toolbox/LICENSE`, `packages/shim-toolbox/NOTICE` |
| `packages/shoreline` | `Apache-2.0 AND BSD-3-Clause` | `packages/shoreline/LICENSE`, `packages/shoreline/NOTICE` |
| `packages/spot-detection` | `BSD-3-Clause` | `packages/spot-detection/LICENSE`, `packages/spot-detection/NOTICE` |
| `packages/stardist` | `BSD-3-Clause` | `packages/stardist/LICENSE`, `packages/stardist/NOTICE` |
| `packages/structure-tensor` | `Apache-2.0` | `packages/structure-tensor/LICENSE`, `packages/structure-tensor/NOTICE` |
| `packages/syncro` | `Apache-2.0` | `packages/syncro/LICENSE`, `packages/syncro/NOTICE` |
| `packages/synthseg` | `Apache-2.0` | `packages/synthseg/LICENSE`, `packages/synthseg/NOTICE` |
| `packages/synthsr` | `Apache-2.0` | `packages/synthsr/LICENSE`, `packages/synthsr/NOTICE` |
| `packages/synthstrip` | `Apache-2.0` | `packages/synthstrip/LICENSE`, `packages/synthstrip/NOTICE` |
| `packages/topofit` | `GPL-3.0-only` | `packages/topofit/LICENSE`, `packages/topofit/NOTICE` |
| `packages/totalsegmentator` | `Apache-2.0` | `packages/totalsegmentator/LICENSE`, `packages/totalsegmentator/NOTICE` |
| `packages/tractseg` | `Apache-2.0` | `packages/tractseg/LICENSE`, `packages/tractseg/NOTICE` |
| `packages/fetalsegmentation` | `GPL-3.0-only` | `packages/fetalsegmentation/LICENSE`, `packages/fetalsegmentation/NOTICE` |
| `packages/tumour-report` | `Apache-2.0` | `packages/tumour-report/LICENSE`, `packages/tumour-report/NOTICE` |
| `packages/white-matter-lesions` | `Apache-2.0` | `packages/white-matter-lesions/LICENSE`, `packages/white-matter-lesions/NOTICE` |
