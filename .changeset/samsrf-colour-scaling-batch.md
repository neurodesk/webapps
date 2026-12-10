---
"samsrf": minor
---

- Add customisable per-map lower and upper colour-scheme scale bounds in the **Colours** panel (with one-sided or two-sided overrides, clamping of passing values outside the bounds to the scheme ends, legend/location feedback, and persistence in `localStorage` and `SamSrf_defaults.json`).
- Add in-browser **Batch** analysis mode for multi-participant and multi-session study folders (supporting flat, BIDS-like, and mixed 1/2/3-session layouts, **One job per session** vs **Combine sessions per participant** with collision-safe bilateral pairing, run filtering, manual queue snapshots, per-job failure isolation, cancel/resume, in-viewer inspection, flat batch ZIP export, and optional direct folder saving via File System Access).
