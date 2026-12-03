---
"zarro": minor
---

Rehost all five NextBrain (BUNGEE-TOOLS) human brain hemispheres from OpenNeuro `ds007677` on Hugging Face (`neurodeskorg/nextbrain-omezarr`) as sharded OME-Zarr v3 (NGFF 0.5) volumes (H&E, LFB, histology-aligned and full-extent PD MRI, and registered `labels/aparc` segmentations), wire a curated NextBrain human hemisphere source and an offline RGB H&E overview example into ZARRo, add true-colour RGB and LUT-coloured `image-label` rendering in NVSlide with RGB24 and calibrated NIfTI export, and restore ZARRo to the `webapps.neurodesk.org` (`neuro`) catalogue alongside `microscopy` and `preclinical`.
