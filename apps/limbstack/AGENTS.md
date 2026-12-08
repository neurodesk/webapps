# LimbStack MRI (`apps/limbstack` & `packages/limbstack`)

- Keep all DOM-independent scientific logic (NIfTI I/O, world-space resampling, Z-stitching, UTE dES, WLS tensor fit, b-vector rotation, Stejskal-Tanner synthesis, MuscleMap label mapping, deterministic `Tensor_Det` tractography, and metrics) in `packages/limbstack`. `apps/limbstack` owns only the workspace UI, NiiVue display, and worker orchestration.
- Never pair stacks by directory listing or filename order. Group slabs by NIfTI world Z-extent (`sform` / `qform`) and resolve opposite X-handedness (UTE RAS vs FSE LAS) and negative-Z masks strictly through world-space affine resampling.
- Keep DWI at its native in-plane grid (never resample 4D DWI to high-res 512×512 FSE resolution); overlay in world RAS space in NiiVue.
- Preserve both AP and PA diffusion-weighted directions when invoking Shoreline (`@neurodesk/shoreline`) — pass two `acqp` rows and a combined per-volume `index` so PA directions are not discarded.
- Do not port MRtrix MP-PCA denoising (rejected repo-wide for patent reasons in `docs/architecture/dwi-microstructure-design.md`). Patch2Self (`@neurodesk/dwidenoise`) stays opt-in and auto-skips series with fewer than 10 DWIs.
- Do not publish raw workshop subject scans without explicit owner licensing and scrubbing scanner/site identifiers from JSON sidecars.
