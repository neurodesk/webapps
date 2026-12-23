---
"@neurodesk/lightsheet-atlas": patch
"lightsheet-atlas": patch
"zarro": patch
"frap-kinetics": patch
"calcium-imaging": patch
"stitching": patch
"structure-tensor": patch
"microscope-qc": patch
"deconvolution": patch
"omezarr-convert": patch
"denoise": patch
"stardist": patch
"cryo-em": patch
"spot-detection": patch
"cellpose": patch
---

Fix microscopy webapp audit defects across 14 apps: render an immediate strided stack preview on load and use `*_display-grid.nii.gz` for non-registered crops in `lightsheet-atlas`; replace prior stain layers when switching examples and suppress absent Zarr v2 metadata 404 probes in `zarro`; auto-switch `frap-kinetics` movies to `Movie & ROIs` with active ROI placement, stack narrow-viewport movie headers, and preview CSV/TSV recovery tables immediately on load; disable radiological MRI orientation text and 3D orientation cubes across microscopy NiiVue viewers, hide 3D plane tabs for 2D stacks, hide image-only toolbar controls on report/table tabs (`calcium-imaging`, `microscope-qc`, `stitching`), keep the `microscope-qc` field report legend inside its `<figure>`, suppress ONNX Runtime opset-13 deprecation warning spam in `stardist`, and render an offline tutorial manifest preview in `cryo-em` when no compute server is connected.
