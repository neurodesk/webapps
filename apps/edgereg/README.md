# EdgeReg

EdgeReg registers a moving NIfTI or DICOM image to a stationary image entirely in the browser. It uses NiiVue for viewing, dcm2niix for DICOM conversion, and niimath `-allineate` for affine registration.

## Example data

Example images live in the `neurodeskorg/webapps` Hugging Face dataset under `reg/templates` and `reg/moving`. Authenticate and upload a prepared local tree with:

```bash
hf auth login
hf upload neurodeskorg/webapps ./reg reg --repo-type dataset
```

The pinned example pairs `reg/moving/t1_crop.nii.gz` (revision
`67c378c8f8ac5313e5dbeee4c8d95ebe2a2f79c9`) with the permissive whole-head
`fastprep/templates/tpl-MNI152NLin2009cAsym/tpl-MNI152NLin2009cAsym_res-01_T1w.nii.gz`
template (revision `3390ec024ac302bde8f365a4f6169b4a1580538f`). Additional
moving scans and templates live in the same dataset under `reg/`.

## Command line

`edgereg` from `packages/edgereg` runs the same registration with Node, on the
same niimath WebAssembly build:

```bash
edgereg moving.nii.gz fixed.nii.gz results [--robust-fov]
```

It writes the download under the web app's name. It has no DICOM import.
Portable archives for Linux x64, Windows x64 and macOS arm64 bundle their own
Node runtime. See [packages/edgereg/README.md](../../packages/edgereg/README.md).

## Agent automation

The published `automation.json` describes the typed browser operation. Desktop
MCP uses the same processing function as the Run button and returns the exact
output files with input and artifact checksums. See
[desktop automation](../../packages/desktop/AUTOMATION.md) for connection details.

`register` requires `moving` and `fixed` image roles. `robustFov` defaults to
false. The result is a registered NIfTI on the fixed grid. The three image
viewers expose their crosshairs and layout tabs to retained MCP sessions.
Both image roles accept NIfTI or DICOM. Ambiguous DICOM conversion requires an
explicit series selection; the operation never guesses roles from filenames.
