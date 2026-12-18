---
"@neurodesk/webapp-components": patch
"@neurodesk/runtime-support": patch
"@neurodesk/agent-server": patch
"@neurodesk/desktop": patch
"zarro": minor
---

Upgrade `@niivue/niivue` to `1.0.0-rc.300` across all NiiVue 1.0 apps and `@neurodesk/runtime-support` (and `@niivue/nv-mcp` to `1.0.0-rc.301`), and integrate NiiVue's new tiled-volume, electron microscopy, and multi-format slide capabilities into ZARRo:

- Add `slices-256` / `slices-384` / `slices-512` / `focus` / `uniform` / `interactive` budget plans (`BUDGET_PLANS`, `slicesFloorLevel`, `setBudgetPlan`) and 3D render modes (`volume`, `mip`, `slices`, `cinematic-faster`, `cinematic-better`), automatically upgrading eligible tiled scalar volumes to a `slices` 3D coarse floor for flicker-free path-traced cinematic rendering.
- Integrate `@niivue/nv-ext-em` (`registerEmLoaders`, `stackSlices`, `naturalOrder`) for MRC/CCP4/DM3/DM4 electron microscopy volumes and calibrated multi-slice EM stacks, with automatic nanometre-scale rulers and measurements (`nm`).
- Integrate `@niivue/nv-ext-tile` (`n5Store`, `precomputedStore`, `openSlide`) to stream N5 and Neuroglancer Precomputed (`precomputed://`) 3D volumes through ZARRo's multiscale pipeline and open OpenSlide/TIFF/SVS, DICOM-WSI, DICOMweb, IIIF, Deep Zoom, and FITS slides in a lazy-loaded `NVSlide` view.
