---
"zarro": patch
"cryo-em": patch
"histo2mri": patch
---

Fix edge-case bugs across Zarro, Cryo-EM, and Histology to MRI:

- **Zarro**: Reorder non-C-contiguous Zarr views (Zarr v2 F-order and Zarr v3 transpose codecs) into canonical `[z, y, x]` order for both display and NIfTI export; map dimensions and transforms by declared NGFF axes (including NGFF 0.3 string axes, RFC-5 `coordinateSystems`, and transposed spatial orders such as `c,x,y,z`), falling back to the last three dimensions for unrecognised axis names and refusing stores with fewer than three spatial axes (`y,x`, `c,y,x`, `t,y,x`) or duplicate spatial axes; derive pyramid level spacing from level shape ratios for NGFF 0.1–0.3 stores lacking per-level scale transforms; and replace the `'Loading the volume…'` overlay with an actionable URL/CORS error message when a load fails.
- **Cryo-EM**: Open dropped or picked local MRC/MRCS maps, micrographs, and stacks directly in the viewer with a status summary, even when no compute server is connected.
- **Histology to MRI**: Warn before running when a section paired with its own tissue mask (without `--cleanslide`) has dark tissue on a bright background and offer to turn on `--cleanslide`; record and surface low-confidence registration notices (inlier count, sheet correlation, and engine plane warnings) next to the result, in the status bar, and in the exported run log while staying silent on ordinary registrations.
