# Cell microscopy stack example

The example is BioIO's `s1_t7_c4_z3_Image_0.zarr`, pinned to Git commit
`474c7afea51ca94fc21f575f64aad3629224e61e` in
[bioio-devs/bioio-ome-zarr](https://github.com/bioio-devs/bioio-ome-zarr).
The original Git LFS bytes are mirrored in `neurodeskorg/webapps` at Hugging
Face commit `560955bf9a1a669bbf2a89709b64f3e64eefe008`, under
`examples/zarro/microscopy-stack/`. The app streams this pinned mirror.
`examples.json` lists both group metadata files and the array metadata
and first-time/first-channel chunk at each of four resolution levels. These ten
files cover every resolution and slice accessible through ZARRo's current
first-time/first-channel loader; the remaining time points and channels are
not exposed by the app.

The highest resolution is 1800 × 1200 × 3 voxels, stored as uint16 OME-Zarr v2.
The full source has seven time points and four channels. A read through
Zarrita found first-plane intensities from 6687 to 20368, and browser review
confirmed visible cell bodies and processes. The stack has only three planes;
it demonstrates microscopy streaming and resolution changes rather than a
deep volumetric acquisition.

Selection opens the store through the ordinary custom-URL streaming path.
After loading, users can inspect the planes, change resolution, adjust contrast
and download a NIfTI field of view.

# NextBrain Hippocampus LFB (~8 µm)

Derived from high-resolution Luxol Fast Blue sections (`P57-16/histology_hr/33/slices_LFB/slice_17..19.webp`, 7.94 µm in-plane, 250 µm slice spacing) in [`UCL/NextBrain-Case-1`](https://github.com/UCL/NextBrain-Case-1) (commit `21b097d599fbeae883119c768ff7897dd438d4d2`, Casamitjana et al., *Nature* 2025, ERC Starting Grant 677697 "BUNGEE-TOOLS"). The example stores four unsharded 2D-in-plane OME-Zarr v3 (NGFF 0.5) RGB pyramid levels (`7.94, 15.88, 31.75, 63.5 µm`, `3 × 3 × 2048 × 2048` uint8) centered on the hippocampal CA1–CA3 and dentate gyrus formation, pinned at Hugging Face commit `02790bc8ae9fdef04d7f30777bf1f9835fdac6ef` in `neurodeskorg/webapps` under `examples/zarro/nextbrain-hippocampus-8um/`.

# NextBrain Case 1 H&E ROI (0.2 mm)

Derived from OpenNeuro [`ds007677` v1.0.0](https://doi.org/10.18112/openneuro.ds007677.v1.0.0) (`sub-01` `HEc.nii.gz`, CC0). The ROI stores three unsharded OME-Zarr v3 (NGFF 0.5) RGB pyramid levels (`0.2, 0.4, 0.8 mm` isotropic, `3 × 96 × 192 × 192` uint8) centered on the medial temporal lobe, pinned at Hugging Face commit `02790bc8ae9fdef04d7f30777bf1f9835fdac6ef` in `neurodeskorg/webapps` under `examples/zarro/nextbrain-he-roi-02mm/`.

The full 36-slice microscopic Case 1 Block 33 (`~7.94 µm` in-plane, `8576 × 7104`) and all five 0.2 mm whole-hemisphere NextBrain volumes (each with aligned H&E, LFB, ex vivo MRI, and NGFF 0.5 anatomical labels) are hosted in `neurodeskorg/nextbrain-omezarr` as sharded OME-Zarr v3 stores and selectable directly from ZARRo's **NextBrain human hemisphere** source.
