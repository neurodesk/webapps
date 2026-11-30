# MNI reference template

SYNcro normalizes to the open TemplateFlow `tpl-MNI152NLin2009cAsym` 1 mm brain-extracted T1w template (`tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz`, Fonov et al. 2011), distributed under the permissive McConnell Brain Imaging Centre (McGill University) notice in `MNI152-LICENSE.txt`.

The template NIfTI is not committed in this repository; it is downloaded and SHA-256 verified from the pinned `neurodeskorg/webapps` Hugging Face dataset (`models/syncro.manifest.json` and `registry/templates.json`).

- URL: `https://huggingface.co/datasets/neurodeskorg/webapps/resolve/3390ec024ac302bde8f365a4f6169b4a1580538f/fastprep/templates/tpl-MNI152NLin2009cAsym/tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz`
- Compressed bytes: 3,388,655. SHA-256: `0d3f168c8f9990197d6dad59a7bab8e4f144fcc8a4e3e5513053ebd533edc309`.
- Decompressed NIfTI bytes: 17,060,394. SHA-256: `252adebe8d17287d9d87ec7fe1f46ff2f4ae4d829558729595105d157d5b755a`.

Some static hosts send `.nii.gz` as HTTP `Content-Encoding: gzip`. Browser fetch then returns the second representation. The worker verifies the matching length and checksum for either representation; it does not skip integrity checks.
